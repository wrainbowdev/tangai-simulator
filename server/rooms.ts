import {
  BO_OPTIONS,
  BoOption,
  CAP_STYLES,
  DEFAULT_PHYSICS_CONFIG,
  EMOJI_REACTIONS,
  EmojiId,
  GameMode,
  GameState,
  PlayerInfo,
  ShotInput,
} from '../shared/types.js';
import { cloneCaps, normalizeShotInput } from '../shared/physics.js';
import {
  createMatchState,
  isValidRpsChoice,
  resolveFoulDecision,
  resolveResnookerForfeit,
  resolveRpsChoice,
  resolveSnookerShot,
  sanitizeGameStateForViewer,
  startNextRound,
} from '../shared/rules.js';
import {
  confirmDemonReviveSpot,
  confirmDemonSetup,
  createDemonMatchState,
  getDemonGhostCapId,
  resolveDemonShot,
} from '../shared/demon.js';
import { MATCHMAKING_BO } from '../shared/protocol.js';
import type {
  ClientMessage,
  RoomSnapshot,
  ServerMessage,
} from '../shared/protocol.js';

export interface RoomSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface RoomManagerOptions {
  autoCleanup?: boolean;
}

const SOCKET_OPEN = 1;

function randomInt(min: number, max: number): number {
  const range = max - min;
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return min + (buf[0] % range);
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface RoomMember {
  id: string;
  sessionToken: string;
  name: string;
  styleId: string;
  ready: boolean;
  connected: boolean;
  socket: RoomSocket | null;
  disconnectedAt: number | null;
  lastSeenAt: number;
  lastEmojiAt: number;
}

interface Room {
  code: string;
  hostId: string;
  mode: GameMode;
  boX: BoOption;
  status: 'lobby' | 'playing';
  members: RoomMember[];
  demonPlayerId: string | null;
  warriorOrder: string[];
  game: GameState | null;
  lastActivity: number;
}

interface SocketBinding {
  roomCode: string;
  playerId: string;
}

interface MatchmakingEntry {
  playerName: string;
  styleId: string;
  lastSeenAt: number;
}

const MATCHMAKING_MODES = ['snooker', 'demon'] as const;
const ROOM_IDLE_TTL_MS = 30 * 60 * 1000;
const DISCONNECT_LOBBY_HOST_GRACE_MS = 90 * 1000;
const DISCONNECT_LOBBY_GUEST_GRACE_MS = 20 * 1000;
const SOCKET_STALE_TIMEOUT_MS = 50 * 1000;
const CLEANUP_INTERVAL_MS = 10_000;
const EMOJI_COOLDOWN_MS = 700;

function maxPlayersForMode(mode: GameMode): number {
  return mode === 'demon' ? 4 : 2;
}

function isValidMode(value: unknown): value is GameMode {
  return value === 'snooker' || value === 'demon';
}

function isValidEmoji(value: unknown): value is EmojiId {
  return typeof value === 'string' && EMOJI_REACTIONS.some((e) => e.id === value);
}

function isValidBo(value: unknown): value is BoOption {
  return typeof value === 'number' && (BO_OPTIONS as readonly number[]).includes(value);
}

function sanitizeName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().slice(0, 12);
  return trimmed || fallback;
}

function sanitizeStyle(raw: unknown, usedStyles: Set<string>): string {
  if (typeof raw === 'string' && CAP_STYLES.some((s) => s.id === raw)) {
    return raw;
  }
  const free = CAP_STYLES.find((s) => !usedStyles.has(s.id));
  return free ? free.id : CAP_STYLES[0].id;
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  private bindings = new Map<RoomSocket, SocketBinding>();
  private readonly matchmakingQueues: Record<GameMode, Map<RoomSocket, MatchmakingEntry>> = {
    snooker: new Map(),
    demon: new Map(),
  };

  constructor(options: RoomManagerOptions = {}) {
    if (options.autoCleanup !== false) {
      const timer = setInterval(() => this.cleanupStale(), CLEANUP_INTERVAL_MS);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
    }
  }

  public getRoomSummary(code: string): {
    exists: boolean;
    playerCount: number;
    maxPlayers: number;
    mode?: GameMode;
    status?: 'lobby' | 'playing';
    boX?: BoOption;
  } {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room) {
      return { exists: false, playerCount: 0, maxPlayers: maxPlayersForMode('snooker') };
    }
    return {
      exists: true,
      playerCount: room.members.length,
      maxPlayers: maxPlayersForMode(room.mode),
      mode: room.mode,
      status: room.status,
      boX: room.boX,
    };
  }

  private syncDemonRoles(room: Room): void {
    const memberIds = room.members.map((m) => m.id);
    const idSet = new Set(memberIds);
    if (!room.demonPlayerId || !idSet.has(room.demonPlayerId)) {
      room.demonPlayerId = memberIds[0] ?? null;
    }
    const keptWarriors = room.warriorOrder.filter(
      (id) => idSet.has(id) && id !== room.demonPlayerId,
    );
    for (const id of memberIds) {
      if (id !== room.demonPlayerId && !keptWarriors.includes(id)) {
        keptWarriors.push(id);
      }
    }
    room.warriorOrder = keptWarriors;
  }

  private randomizeDemonRoles(room: Room): void {
    const ids = room.members.map((m) => m.id);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    room.demonPlayerId = ids[0] ?? null;
    room.warriorOrder = ids.slice(1);
    this.syncDemonRoles(room);
  }

  public getStats() {
    let connectedPlayers = 0;
    for (const room of this.rooms.values()) {
      connectedPlayers += room.members.filter((m) => m.connected).length;
    }
    return {
      rooms: this.rooms.size,
      connectedPlayers,
      matchmakingPlayers: this.matchmakingQueues.snooker.size + this.matchmakingQueues.demon.size,
    };
  }

  private generateRoomCode(): string {
    for (let attempt = 0; attempt < 200; attempt++) {
      const code = String(randomInt(1000, 10000));
      if (!this.rooms.has(code)) return code;
    }
    return String(randomInt(10000, 99999));
  }

  private generateToken(): string {
    return randomHex(12);
  }

  private send(ws: RoomSocket | null, msg: ServerMessage): void {
    if (!ws || ws.readyState !== SOCKET_OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore send errors on closing sockets
    }
  }

  private broadcast(room: Room, msg: ServerMessage, excludePlayerId?: string): void {
    const payload = JSON.stringify(msg);
    for (const m of room.members) {
      if (excludePlayerId && m.id === excludePlayerId) continue;
      if (m.socket && m.socket.readyState === SOCKET_OPEN) {
        try {
          m.socket.send(payload);
        } catch {
          // ignore send errors on closing sockets
        }
      }
    }
  }

  private buildSnapshot(room: Room, viewerPlayerId?: string): RoomSnapshot {
    const players: PlayerInfo[] = room.members.map((m) => {
      const existing = room.game?.players.find((p) => p.id === m.id);
      return {
        id: m.id,
        name: m.name,
        styleId: m.styleId,
        wins: existing?.wins ?? 0,
        score: existing?.score ?? 0,
        connected: m.connected,
        ready: m.ready,
        isHost: m.id === room.hostId,
      };
    });

    // Keep room.game player metadata (connected, name, styleId) fresh
    let syncedGame = room.game;
    if (syncedGame) {
      syncedGame = sanitizeGameStateForViewer(
        {
          ...syncedGame,
          players: syncedGame.players.map((gp) => {
            const member = room.members.find((m) => m.id === gp.id);
            return member
              ? {
                  ...gp,
                  name: member.name,
                  styleId: member.styleId,
                  connected: member.connected,
                  isHost: member.id === room.hostId,
                }
              : gp;
          }),
        },
        viewerPlayerId,
      );
    }

    return {
      roomCode: room.code,
      hostId: room.hostId,
      mode: room.mode,
      maxPlayers: maxPlayersForMode(room.mode),
      boX: room.boX,
      status: room.status,
      players,
      demonConfig:
        room.mode === 'demon'
          ? {
              demonPlayerId: room.demonPlayerId,
              warriorOrder: [...room.warriorOrder],
            }
          : undefined,
      game: syncedGame,
    };
  }

  private broadcastRoom(room: Room): void {
    const needsPerViewerRpsMask =
      room.game?.phase === 'rps' &&
      Boolean(room.game.rps) &&
      !room.game.rps!.winnerId &&
      room.game.rps!.submittedPlayerIds.length > 0;

    if (needsPerViewerRpsMask) {
      for (const m of room.members) {
        this.send(m.socket, {
          type: 'room_updated',
          room: this.buildSnapshot(room, m.id),
        });
      }
      return;
    }

    this.broadcast(room, {
      type: 'room_updated',
      room: this.buildSnapshot(room),
    });
  }

  public handleMessage(ws: RoomSocket, raw: string): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(ws, { type: 'error', code: 'BAD_JSON', message: '消息格式错误' });
      return;
    }

    switch (msg.type) {
      case 'ping':
        this.touchSocket(ws);
        this.send(ws, { type: 'pong' });
        return;

      case 'create_room':
        this.removeFromMatchmaking(ws);
        this.handleCreateRoom(ws, msg);
        return;

      case 'join_room':
        this.removeFromMatchmaking(ws);
        this.handleJoinRoom(ws, msg);
        return;

      case 'join_matchmaking':
      case 'join_demon_matchmaking':
        this.handleJoinMatchmaking(ws, msg);
        return;

      case 'cancel_matchmaking':
        // Room assignment already sent through this socket takes precedence.
        if (!this.bindings.has(ws)) {
          this.removeFromMatchmaking(ws);
          this.send(ws, { type: 'matchmaking_cancelled' });
        }
        return;

      case 'reconnect_room':
        this.removeFromMatchmaking(ws);
        this.handleReconnect(ws, msg.roomCode, msg.sessionToken);
        return;

      case 'leave_room':
        this.removeFromMatchmaking(ws);
        this.handleLeaveRoom(ws);
        return;

      default:
        break;
    }

    const binding = this.bindings.get(ws);
    if (!binding) {
      this.send(ws, { type: 'error', code: 'NOT_IN_ROOM', message: '尚未加入房间' });
      return;
    }

    const room = this.rooms.get(binding.roomCode);
    if (!room) {
      this.bindings.delete(ws);
      this.send(ws, { type: 'error', code: 'ROOM_GONE', message: '房间已解散' });
      return;
    }

    const member = room.members.find((m) => m.id === binding.playerId);
    if (!member) {
      this.send(ws, { type: 'error', code: 'PLAYER_GONE', message: '你已不在该房间内' });
      return;
    }

    const now = Date.now();
    member.lastSeenAt = now;
    room.lastActivity = now;

    switch (msg.type) {
      case 'update_profile': {
        if (msg.playerName !== undefined) {
          member.name = sanitizeName(msg.playerName, member.name);
        }
        if (msg.styleId !== undefined) {
          const used = new Set(room.members.filter((m) => m.id !== member.id).map((m) => m.styleId));
          member.styleId = sanitizeStyle(msg.styleId, used);
        }
        this.broadcastRoom(room);
        break;
      }

      case 'set_bo': {
        if (room.hostId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_HOST', message: '只有房主可以修改局数' });
          return;
        }
        if (room.status !== 'lobby') return;
        if (!isValidBo(msg.boX)) {
          this.send(ws, { type: 'error', code: 'INVALID_BO', message: '局数必须为 1-15 的奇数' });
          return;
        }
        room.boX = msg.boX;
        this.broadcastRoom(room);
        break;
      }

      case 'set_mode': {
        if (room.hostId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_HOST', message: '只有房主可以切换模式' });
          return;
        }
        if (room.status !== 'lobby') return;
        if (!isValidMode(msg.mode)) return;
        if (msg.mode === 'snooker' && room.members.length > 2) {
          this.send(ws, {
            type: 'error',
            code: 'TOO_MANY_PLAYERS',
            message: '当前房间超过 2 人，无法切换为 1v1 斯诺克模式',
          });
          return;
        }
        room.mode = msg.mode;
        this.syncDemonRoles(room);
        this.broadcastRoom(room);
        break;
      }

      case 'set_demon_roles': {
        if (room.status !== 'lobby' || room.mode !== 'demon') return;
        const isHost = room.hostId === member.id;
        // Host can randomize, change Demon, or reorder warriors; warriors may also reorder warriorOrder
        if ((msg.randomize || msg.demonPlayerId !== undefined) && !isHost) {
          this.send(ws, {
            type: 'error',
            code: 'NOT_HOST',
            message: '只有房主可以指定或随机魔王角色',
          });
          return;
        }

        if (msg.randomize) {
          this.randomizeDemonRoles(room);
          this.broadcastRoom(room);
          break;
        }

        if (typeof msg.demonPlayerId === 'string') {
          if (room.members.some((m) => m.id === msg.demonPlayerId)) {
            const prevDemon = room.demonPlayerId;
            room.demonPlayerId = msg.demonPlayerId;
            room.warriorOrder = room.warriorOrder.filter((id) => id !== msg.demonPlayerId);
            if (prevDemon && prevDemon !== msg.demonPlayerId) {
              room.warriorOrder.unshift(prevDemon);
            }
          }
        }

        if (Array.isArray(msg.warriorOrder)) {
          const validWarriors = room.members
            .map((m) => m.id)
            .filter((id) => id !== room.demonPlayerId);
          const validSet = new Set(validWarriors);
          const filtered = msg.warriorOrder.filter(
            (id, idx, arr) =>
              typeof id === 'string' && validSet.has(id) && arr.indexOf(id) === idx,
          );
          if (filtered.length === validWarriors.length) {
            room.warriorOrder = filtered;
          }
        }

        this.syncDemonRoles(room);
        this.broadcastRoom(room);
        break;
      }

      case 'toggle_ready': {
        if (room.status !== 'lobby') return;
        member.ready = !member.ready;
        this.broadcastRoom(room);
        break;
      }

      case 'kick_player': {
        if (room.hostId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_HOST', message: '只有房主可以移出玩家' });
          return;
        }
        if (room.status !== 'lobby') return;
        if (!msg.playerId || msg.playerId === member.id) return;

        const targetIndex = room.members.findIndex((m) => m.id === msg.playerId);
        if (targetIndex === -1) return;

        const [target] = room.members.splice(targetIndex, 1);
        if (target.socket) {
          this.bindings.delete(target.socket);
          this.send(target.socket, {
            type: 'error',
            code: 'KICKED',
            message: '你已被房主移出房间',
          });
          try {
            target.socket.close();
          } catch {
            // ignore
          }
          target.socket = null;
        }
        this.syncDemonRoles(room);
        this.broadcastRoom(room);
        break;
      }

      case 'start_game': {
        if (room.hostId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_HOST', message: '只有房主可以开始游戏' });
          return;
        }
        if (this.pruneExpiredLobbyMembers(room, now)) {
          if (!this.rooms.has(room.code)) return;
          this.broadcastRoom(room);
        }
        const requiredPlayers = maxPlayersForMode(room.mode);
        if (room.members.length < requiredPlayers) {
          this.send(ws, {
            type: 'error',
            code: 'NEED_PLAYERS',
            message:
              room.mode === 'demon'
                ? '魔王模式需要 4 位玩家才能开局'
                : '至少需要 2 位玩家才能开局',
          });
          return;
        }
        const nonHostOffline = room.members.some(
          (m) => m.id !== room.hostId && !m.connected,
        );
        if (nonHostOffline) {
          this.send(ws, {
            type: 'error',
            code: 'PLAYER_OFFLINE',
            message: '有玩家正在重连中，请等待恢复或点击移出',
          });
          return;
        }
        const nonHostUnready = room.members.some(
          (m) => m.id !== room.hostId && !m.ready,
        );
        if (nonHostUnready) {
          this.send(ws, { type: 'error', code: 'NOT_READY', message: '请等待所有玩家点击准备' });
          return;
        }

        this.startRoomGame(room);
        this.broadcastRoom(room);
        break;
      }

      case 'demon_setup_preview': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.mode !== 'demon' ||
          room.game.phase !== 'demon_setup' ||
          room.game.demon?.demonPlayerId !== member.id
        ) {
          return;
        }
        if (!Array.isArray(msg.positions)) return;
        this.broadcast(
          room,
          {
            type: 'demon_setup_broadcast',
            positions: msg.positions,
          },
          member.id,
        );
        break;
      }

      case 'confirm_demon_setup': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.mode !== 'demon' ||
          room.game.phase !== 'demon_setup'
        ) {
          return;
        }
        if (room.game.demon?.demonPlayerId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_DEMON', message: '只有魔王可以确认开局摆位' });
          return;
        }
        try {
          room.game = confirmDemonSetup(room.game, member.id, msg.positions || []);
          this.broadcastRoom(room);
        } catch (err) {
          this.send(ws, {
            type: 'error',
            code: 'INVALID_SETUP',
            message: err instanceof Error ? err.message : '摆位不符合规则',
          });
        }
        break;
      }

      case 'confirm_demon_revive': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.mode !== 'demon' ||
          room.game.phase !== 'demon_revive_place'
        ) {
          return;
        }
        if (room.game.demon?.demonPlayerId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_DEMON', message: '请等待魔王选择复活落点' });
          return;
        }
        try {
          room.game = confirmDemonReviveSpot(room.game, member.id, msg.x, msg.y);
          this.broadcastRoom(room);
        } catch (err) {
          this.send(ws, {
            type: 'error',
            code: 'INVALID_REVIVE_SPOT',
            message: err instanceof Error ? err.message : '复活落点无效',
          });
        }
        break;
      }

      case 'rps_choice': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.mode !== 'snooker' ||
          room.game.phase !== 'rps'
        ) {
          return;
        }
        if (!isValidRpsChoice(msg.choice)) {
          this.send(ws, { type: 'error', code: 'INVALID_RPS', message: '无效的猜拳手势' });
          return;
        }
        room.game = resolveRpsChoice(room.game, member.id, msg.choice);
        this.broadcastRoom(room);
        break;
      }

      case 'aim_update': {
        if (room.status !== 'playing' || !room.game || room.game.phase !== 'playing') {
          return;
        }
        if (room.game.currentTurnPlayerId !== member.id) return;
        const angle = Number.isFinite(msg.angle) ? msg.angle : 0;
        const power = Number.isFinite(msg.power)
          ? Math.max(0, Math.min(1, msg.power))
          : 0;
        this.broadcast(
          room,
          {
            type: 'aim_broadcast',
            aim: {
              playerId: member.id,
              angle,
              charging: Boolean(msg.charging),
              power,
            },
          },
          member.id,
        );
        break;
      }

      case 'shoot': {
        if (room.status !== 'playing' || !room.game || room.game.phase !== 'playing') {
          return;
        }
        if (room.game.currentTurnPlayerId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_YOUR_TURN', message: '还没轮到你弹盖' });
          return;
        }

        const shot: ShotInput = normalizeShotInput(msg.shot);

        const initialCaps = cloneCaps(room.game.caps);
        const hollowObstacleForCapId =
          room.game.mode === 'demon'
            ? (room.game.demon?.warriorRevivePlayerId ?? null)
            : null;
        const ghostCapId = getDemonGhostCapId(room.game);
        const applied =
          room.game.mode === 'demon'
            ? resolveDemonShot(room.game, member.id, shot)
            : resolveSnookerShot(room.game, member.id, shot);
        room.game = applied.nextState;

        this.broadcast(room, {
          type: 'shot_executed',
          shooterId: member.id,
          shot,
          initialCaps,
          hollowObstacleForCapId,
          ghostCapId,
          outcome: applied.outcome,
          nextState: this.buildSnapshot(room).game!,
        });
        break;
      }

      case 'foul_decision': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.phase !== 'foul_decision' ||
          !room.game.pendingFoul
        ) {
          return;
        }
        if (room.game.pendingFoul.deciderPlayerId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_DECIDER', message: '请等待对方选择是否复位' });
          return;
        }
        const decision = msg.decision === 'reset' ? 'reset' : 'keep';
        room.game = resolveFoulDecision(room.game, member.id, decision);
        this.broadcastRoom(room);
        break;
      }

      case 'forfeit_resnooker': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.phase !== 'playing' ||
          !room.game.inResnooker
        ) {
          return;
        }
        if (room.game.currentTurnPlayerId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_YOUR_TURN', message: '当前不能放弃重解' });
          return;
        }
        room.game = resolveResnookerForfeit(room.game, member.id);
        this.broadcastRoom(room);
        break;
      }

      case 'send_emoji': {
        if (!isValidEmoji(msg.emojiId)) return;
        if (now - member.lastEmojiAt < EMOJI_COOLDOWN_MS) return;
        member.lastEmojiAt = now;
        this.broadcast(room, {
          type: 'emoji_broadcast',
          reaction: {
            playerId: member.id,
            emojiId: msg.emojiId,
            sentAt: now,
          },
        });
        break;
      }

      case 'next_round': {
        if (room.status !== 'playing' || !room.game || room.game.phase !== 'round_over') {
          return;
        }
        room.game = startNextRound(room.game);
        this.broadcastRoom(room);
        break;
      }

      case 'rematch': {
        if (room.status !== 'playing' || !room.game || room.game.phase !== 'match_over') {
          return;
        }
        if (room.hostId !== member.id) {
          this.send(ws, { type: 'error', code: 'NOT_HOST', message: '请等待房主开启再来一局' });
          return;
        }
        const rematchStarterId = room.game.mode === 'snooker'
          ? room.game.lastOutcome?.matchWinnerId ?? undefined
          : undefined;
        this.startRoomGame(room, rematchStarterId);
        this.broadcastRoom(room);
        break;
      }

      case 'return_to_lobby': {
        if (
          room.status !== 'playing' ||
          !room.game ||
          room.game.mode !== 'demon' ||
          room.game.phase !== 'match_over'
        ) {
          return;
        }
        room.status = 'lobby';
        room.game = null;
        for (const m of room.members) {
          m.ready = m.id === room.hostId;
        }
        this.syncDemonRoles(room);
        this.broadcastRoom(room);
        break;
      }
    }
  }

  private startRoomGame(room: Room, rematchStarterId?: string): void {
    const players: PlayerInfo[] = room.members.map((member) => ({
      id: member.id,
      name: member.name,
      styleId: member.styleId,
      wins: 0,
      score: 0,
      connected: member.connected,
      ready: true,
      isHost: member.id === room.hostId,
    }));
    if (room.mode === 'demon') {
      this.syncDemonRoles(room);
      room.game = createDemonMatchState(
        players,
        room.demonPlayerId!,
        room.warriorOrder as [string, string, string],
        DEFAULT_PHYSICS_CONFIG,
      );
    } else {
      room.game = createMatchState(players, room.boX, DEFAULT_PHYSICS_CONFIG, rematchStarterId);
    }
    room.status = 'playing';
  }

  private handleJoinMatchmaking(
    ws: RoomSocket,
    msg: Extract<ClientMessage, { type: 'join_matchmaking' | 'join_demon_matchmaking' }>,
  ): void {
    if (ws.readyState !== SOCKET_OPEN) return;
    if (this.bindings.has(ws)) {
      this.send(ws, { type: 'error', code: 'ALREADY_IN_ROOM', message: '请先退出当前房间' });
      return;
    }

    const mode = msg.type === 'join_demon_matchmaking' ? 'demon' : 'snooker';
    const otherMode = mode === 'demon' ? 'snooker' : 'demon';
    if (this.matchmakingQueues[otherMode].delete(ws)) this.broadcastMatchmaking(otherMode);

    const queue = this.matchmakingQueues[mode];
    const maxPlayers = maxPlayersForMode(mode);
    const now = Date.now();
    queue.set(ws, {
      playerName: msg.playerName,
      styleId: msg.styleId,
      lastSeenAt: now,
    });
    this.pruneMatchmakingQueue(mode, now);
    if (queue.size < maxPlayers) {
      this.broadcastMatchmaking(mode);
      return;
    }

    const usedStyles = new Set<string>();
    const entries = Array.from(queue).slice(0, maxPlayers);
    const members = entries.map(([socket, entry], index) => {
      const playerNumber = index + 1;
      const styleId = sanitizeStyle(usedStyles.has(entry.styleId) ? undefined : entry.styleId, usedStyles);
      usedStyles.add(styleId);
      return {
        id: `p${playerNumber}_${randomHex(3)}`,
        sessionToken: this.generateToken(),
        name: sanitizeName(entry.playerName, `玩家${playerNumber}`),
        styleId,
        ready: true,
        connected: true,
        socket,
        disconnectedAt: null,
        lastSeenAt: now,
        lastEmojiAt: 0,
      };
    });
    const room: Room = {
      code: this.generateRoomCode(),
      hostId: members[0].id,
      mode,
      boX: mode === 'demon' ? 1 : MATCHMAKING_BO,
      status: 'lobby',
      members,
      demonPlayerId: null,
      warriorOrder: [],
      game: null,
      lastActivity: now,
    };
    if (mode === 'demon') this.randomizeDemonRoles(room);
    this.startRoomGame(room);
    this.rooms.set(room.code, room);

    for (const member of members) {
      queue.delete(member.socket);
      this.bindings.set(member.socket, { roomCode: room.code, playerId: member.id });
    }
    const snapshot = this.buildSnapshot(room);
    for (const member of members) {
      this.send(member.socket, {
        type: 'room_joined',
        playerId: member.id,
        sessionToken: member.sessionToken,
        room: snapshot,
      });
    }
    this.broadcastMatchmaking(mode);
  }

  private broadcastMatchmaking(mode: GameMode): void {
    const queue = this.matchmakingQueues[mode];
    const playerCount = queue.size;
    for (const socket of queue.keys()) {
      this.send(socket, {
        type: 'matchmaking_status',
        playerCount,
        maxPlayers: maxPlayersForMode(mode),
      });
    }
  }

  private removeFromMatchmaking(ws: RoomSocket): void {
    for (const mode of MATCHMAKING_MODES) {
      if (this.matchmakingQueues[mode].delete(ws)) this.broadcastMatchmaking(mode);
    }
  }

  private pruneMatchmakingQueue(mode: GameMode, now: number): boolean {
    const queue = this.matchmakingQueues[mode];
    const previousCount = queue.size;
    for (const [socket, entry] of queue) {
      if (socket.readyState !== SOCKET_OPEN || now - entry.lastSeenAt >= SOCKET_STALE_TIMEOUT_MS) {
        queue.delete(socket);
        this.send(socket, {
          type: 'error',
          code: 'MATCHMAKING_TIMEOUT',
          message: '匹配连接已超时，请重新匹配',
        });
      }
    }
    return queue.size !== previousCount;
  }

  private touchSocket(ws: RoomSocket): void {
    const queueEntry = this.matchmakingQueues.snooker.get(ws) ?? this.matchmakingQueues.demon.get(ws);
    if (queueEntry) {
      queueEntry.lastSeenAt = Date.now();
      return;
    }
    const binding = this.bindings.get(ws);
    if (!binding) return;
    const room = this.rooms.get(binding.roomCode);
    if (!room) return;
    const member = room.members.find((m) => m.id === binding.playerId);
    if (!member) return;
    const now = Date.now();
    member.lastSeenAt = now;
    room.lastActivity = now;
  }

  private applyLobbyProfileUpdate(
    room: Room,
    member: RoomMember,
    playerName?: unknown,
    styleId?: unknown,
  ): void {
    if (room.status !== 'lobby') return;
    if (typeof playerName === 'string' && playerName.trim()) {
      member.name = sanitizeName(playerName, member.name);
    }
    if (
      typeof styleId === 'string' &&
      CAP_STYLES.some((s) => s.id === styleId)
    ) {
      const usedByOthers = new Set(
        room.members.filter((m) => m.id !== member.id).map((m) => m.styleId),
      );
      if (!usedByOthers.has(styleId)) {
        member.styleId = styleId;
      }
    }
  }

  private handleCreateRoom(
    ws: RoomSocket,
    msg: Extract<ClientMessage, { type: 'create_room' }>,
  ): void {
    const currentBinding = this.bindings.get(ws);
    if (currentBinding) {
      const currentRoom = this.rooms.get(currentBinding.roomCode);
      const currentHost = currentRoom?.members.find(
        (m) => m.id === currentBinding.playerId,
      );
      // Duplicate create_room from the same socket & session -> idempotently return existing lobby
      if (
        currentRoom &&
        currentRoom.status === 'lobby' &&
        currentRoom.hostId === currentBinding.playerId &&
        currentHost &&
        (!msg.sessionToken || currentHost.sessionToken === msg.sessionToken)
      ) {
        if (isValidBo(msg.boX)) currentRoom.boX = msg.boX;
        if (isValidMode(msg.mode) && (msg.mode === 'demon' || currentRoom.members.length <= 2)) {
          currentRoom.mode = msg.mode;
          this.syncDemonRoles(currentRoom);
        }
        this.applyLobbyProfileUpdate(currentRoom, currentHost, msg.playerName, msg.styleId);
        currentHost.lastSeenAt = Date.now();
        currentRoom.lastActivity = currentHost.lastSeenAt;
        this.send(ws, {
          type: 'room_joined',
          playerId: currentHost.id,
          sessionToken: currentHost.sessionToken,
          room: this.buildSnapshot(currentRoom),
        });
        this.broadcastRoom(currentRoom);
        return;
      }
      this.handleLeaveRoom(ws);
    }

    const now = Date.now();
    const code = this.generateRoomCode();
    const mode: GameMode = isValidMode(msg.mode) ? msg.mode : 'snooker';
    const boX: BoOption = isValidBo(msg.boX) ? msg.boX : 3;
    const playerId = `p1_${randomHex(3)}`;
    const sessionToken = msg.sessionToken || this.generateToken();
    const styleId = sanitizeStyle(msg.styleId, new Set());

    const host: RoomMember = {
      id: playerId,
      sessionToken,
      name: sanitizeName(msg.playerName, '房主'),
      styleId,
      ready: true,
      connected: true,
      socket: ws,
      disconnectedAt: null,
      lastSeenAt: now,
      lastEmojiAt: 0,
    };

    const room: Room = {
      code,
      hostId: playerId,
      mode,
      boX,
      status: 'lobby',
      members: [host],
      demonPlayerId: mode === 'demon' ? playerId : null,
      warriorOrder: [],
      game: null,
      lastActivity: now,
    };

    this.rooms.set(code, room);
    this.bindings.set(ws, { roomCode: code, playerId });

    this.send(ws, {
      type: 'room_joined',
      playerId,
      sessionToken,
      room: this.buildSnapshot(room),
    });
  }

  private handleJoinRoom(
    ws: RoomSocket,
    msg: Extract<ClientMessage, { type: 'join_room' }>,
  ): void {
    const code = (msg.roomCode || '').trim().toUpperCase();
    const currentBinding = this.bindings.get(ws);

    // Same socket already in this room -> idempotent re-sync (never spawn a ghost player!)
    if (currentBinding && currentBinding.roomCode === code) {
      const currentRoom = this.rooms.get(code);
      const currentMember = currentRoom?.members.find(
        (m) => m.id === currentBinding.playerId,
      );
      if (currentRoom && currentMember) {
        this.applyLobbyProfileUpdate(currentRoom, currentMember, msg.playerName, msg.styleId);
        this.rebindMember(ws, currentRoom, currentMember);
        return;
      }
    }

    // Switching from another room -> cleanly leave the old lobby instead of leaving a ghost
    if (currentBinding) {
      this.handleLeaveRoom(ws);
    }

    const room = this.rooms.get(code);
    if (!room) {
      this.send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: `房间 ${code || '----'} 不存在` });
      return;
    }

    const now = Date.now();
    if (this.pruneExpiredLobbyMembers(room, now)) {
      if (!this.rooms.has(code)) {
        this.send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: `房间 ${code || '----'} 不存在` });
        return;
      }
      this.broadcastRoom(room);
    }

    // 1. Exact sessionToken match (same tab retry / reload / reconnect)
    if (msg.sessionToken) {
      const existing = room.members.find((m) => m.sessionToken === msg.sessionToken);
      if (existing) {
        this.applyLobbyProfileUpdate(room, existing, msg.playerName, msg.styleId);
        this.rebindMember(ws, room, existing);
        return;
      }
    }

    // 2. Resume a disconnected seat from the same device (e.g. WeChat closed & reopened link)
    // Only reclaims seats that are currently offline so multi-tab testing on one browser still works.
    if (msg.resumeToken) {
      const resumable = room.members.find(
        (m) => m.sessionToken === msg.resumeToken && !m.connected,
      );
      if (resumable) {
        if (msg.sessionToken) {
          resumable.sessionToken = msg.sessionToken;
        }
        this.applyLobbyProfileUpdate(room, resumable, msg.playerName, msg.styleId);
        this.rebindMember(ws, room, resumable);
        return;
      }
    }

    if (room.status !== 'lobby') {
      this.send(ws, { type: 'error', code: 'ALREADY_STARTED', message: '该房间已经开局，无法中途加入' });
      return;
    }

    const maxPlayers = maxPlayersForMode(room.mode);
    if (room.members.length >= maxPlayers) {
      this.send(ws, {
        type: 'error',
        code: 'ROOM_FULL',
        message:
          room.mode === 'demon'
            ? '房间人数已满（魔王模式最多 4 人）'
            : '房间人数已满（1v1 最多 2 人）',
      });
      return;
    }

    const usedStyles = new Set(room.members.map((m) => m.styleId));
    const playerIndex = room.members.length + 1;
    const playerId = `p${playerIndex}_${randomHex(3)}`;
    const sessionToken = msg.sessionToken || this.generateToken();

    // Auto-pick unused style if requested style is already taken
    let styleId = sanitizeStyle(msg.styleId, usedStyles);
    if (usedStyles.has(styleId)) {
      const free = CAP_STYLES.find((s) => !usedStyles.has(s.id));
      if (free) styleId = free.id;
    }

    const member: RoomMember = {
      id: playerId,
      sessionToken,
      name: sanitizeName(msg.playerName, `玩家${playerIndex}`),
      styleId,
      ready: false,
      connected: true,
      socket: ws,
      disconnectedAt: null,
      lastSeenAt: now,
      lastEmojiAt: 0,
    };

    room.members.push(member);
    if (room.mode === 'demon') {
      this.syncDemonRoles(room);
    }
    room.lastActivity = now;
    this.bindings.set(ws, { roomCode: code, playerId });

    this.send(ws, {
      type: 'room_joined',
      playerId,
      sessionToken,
      room: this.buildSnapshot(room),
    });
    this.broadcastRoom(room);
  }

  private handleReconnect(ws: RoomSocket, rawCode: string, sessionToken: string): void {
    const code = (rawCode || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      this.send(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: '原房间已结束或不存在' });
      return;
    }
    const existing = room.members.find((m) => m.sessionToken === sessionToken);
    if (!existing) {
      this.send(ws, { type: 'error', code: 'SESSION_EXPIRED', message: '重连凭证已失效，请重新加入' });
      return;
    }
    const currentBinding = this.bindings.get(ws);
    if (
      currentBinding &&
      (currentBinding.roomCode !== code || currentBinding.playerId !== existing.id)
    ) {
      this.handleLeaveRoom(ws);
    }
    this.rebindMember(ws, room, existing);
  }

  private rebindMember(ws: RoomSocket, room: Room, member: RoomMember): void {
    if (member.socket && member.socket !== ws) {
      this.bindings.delete(member.socket);
      try {
        member.socket.close();
      } catch {
        // ignore
      }
    }
    const now = Date.now();
    member.socket = ws;
    member.connected = true;
    member.disconnectedAt = null;
    member.lastSeenAt = now;
    room.lastActivity = now;
    this.bindings.set(ws, { roomCode: room.code, playerId: member.id });

    this.send(ws, {
      type: 'room_joined',
      playerId: member.id,
      sessionToken: member.sessionToken,
      room: this.buildSnapshot(room, member.id),
    });
    this.broadcastRoom(room);
  }

  private handleLeaveRoom(ws: RoomSocket): void {
    const binding = this.bindings.get(ws);
    if (!binding) return;
    this.bindings.delete(ws);

    const room = this.rooms.get(binding.roomCode);
    if (!room) return;

    if (room.status === 'lobby') {
      room.members = room.members.filter((m) => m.id !== binding.playerId);
      if (room.members.length === 0) {
        this.rooms.delete(room.code);
        return;
      }
      if (room.hostId === binding.playerId) {
        room.hostId = room.members[0].id;
        room.members[0].ready = true;
      }
      if (room.mode === 'demon') {
        this.syncDemonRoles(room);
      }
      this.broadcastRoom(room);
    } else {
      // Mid-game leave marks player disconnected so others aren't abruptly crashed
      const member = room.members.find((m) => m.id === binding.playerId);
      if (member) {
        member.connected = false;
        member.socket = null;
        member.disconnectedAt = Date.now();
      }
      if (room.members.every((m) => !m.connected)) {
        this.rooms.delete(room.code);
        return;
      }
      this.broadcastRoom(room);
    }
  }

  public handleDisconnect(ws: RoomSocket): void {
    this.removeFromMatchmaking(ws);
    this.detachSocket(ws);
  }

  private detachSocket(ws: RoomSocket): void {
    const binding = this.bindings.get(ws);
    if (!binding) return;
    this.bindings.delete(ws);

    const room = this.rooms.get(binding.roomCode);
    if (!room) return;

    const member = room.members.find((m) => m.id === binding.playerId);
    if (!member || member.socket !== ws) return;

    member.connected = false;
    member.socket = null;
    member.disconnectedAt = Date.now();
    this.broadcastRoom(room);
  }

  private pruneExpiredLobbyMembers(room: Room, now: number): boolean {
    if (room.status !== 'lobby') return false;

    let changed = false;

    // Detect silent/half-open mobile sockets that stopped sending pings
    for (const m of room.members) {
      if (
        m.connected &&
        (!m.socket ||
          m.socket.readyState !== SOCKET_OPEN ||
          now - m.lastSeenAt >= SOCKET_STALE_TIMEOUT_MS)
      ) {
        if (m.socket) {
          this.bindings.delete(m.socket);
          try {
            m.socket.close();
          } catch {
            // ignore
          }
          m.socket = null;
        }
        m.connected = false;
        m.disconnectedAt = now;
        changed = true;
      }
    }

    const before = room.members.length;
    room.members = room.members.filter((m) => {
      if (m.connected || !m.disconnectedAt) return true;
      const graceMs =
        m.id === room.hostId
          ? DISCONNECT_LOBBY_HOST_GRACE_MS
          : DISCONNECT_LOBBY_GUEST_GRACE_MS;
      return now - m.disconnectedAt < graceMs;
    });

    if (room.members.length === 0) {
      this.rooms.delete(room.code);
      return true;
    }

    if (room.members.length !== before) {
      if (room.mode === 'demon') {
        this.syncDemonRoles(room);
      }
      changed = true;
    }

    if (!room.members.some((m) => m.id === room.hostId)) {
      const nextHost = room.members.find((m) => m.connected) ?? room.members[0];
      room.hostId = nextHost.id;
      nextHost.ready = true;
      changed = true;
    }

    return changed;
  }

  public cleanupStale(now = Date.now()): void {
    for (const mode of MATCHMAKING_MODES) {
      if (this.pruneMatchmakingQueue(mode, now)) this.broadcastMatchmaking(mode);
    }
    for (const [code, room] of this.rooms.entries()) {
      if (room.status === 'lobby') {
        const changed = this.pruneExpiredLobbyMembers(room, now);
        if (!this.rooms.has(code)) {
          continue;
        }
        if (changed) {
          this.broadcastRoom(room);
        }
      } else {
        // Also detect dead sockets during active matches
        let changed = false;
        for (const m of room.members) {
          if (
            m.connected &&
            (!m.socket ||
              m.socket.readyState !== SOCKET_OPEN ||
              now - m.lastSeenAt >= SOCKET_STALE_TIMEOUT_MS)
          ) {
            if (m.socket) {
              this.bindings.delete(m.socket);
              try {
                m.socket.close();
              } catch {
                // ignore
              }
              m.socket = null;
            }
            m.connected = false;
            m.disconnectedAt = now;
            changed = true;
          }
        }
        if (changed) {
          this.broadcastRoom(room);
        }
      }

      const allDisconnected = room.members.every((m) => !m.connected);
      if (
        (allDisconnected && now - room.lastActivity > 5 * 60 * 1000) ||
        now - room.lastActivity > ROOM_IDLE_TTL_MS
      ) {
        this.rooms.delete(code);
      }
    }
  }
}
