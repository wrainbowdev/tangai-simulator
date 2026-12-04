import {
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  DemonModeState,
  GameState,
  OBSTACLE_RADIUS,
  OBSTACLE_X,
  OBSTACLE_Y,
  PhysicsConfig,
  PlayerInfo,
  SIDE_WALL_LENGTH,
  ShotInput,
  ShotOutcomeSummary,
  TABLE_DEPTH,
  TABLE_WIDTH,
} from './types.js';
import { cloneCaps, FullShotSimulation, simulateFullShot } from './physics.js';
import type { AppliedShotResult } from './rules.js';

export const DEMON_SETUP_MIN_Y = SIDE_WALL_LENGTH + 0.5; // 40.5cm: lower open-side baseline band
export const DEMON_BOTTOM_ANCHOR_TOLERANCE = 2.2; // cm from bottom-most legal cap center (TABLE_DEPTH - r)
export const DEMON_TOUCH_TOLERANCE = 0.85; // cm gap tolerance for "紧挨" connectivity

export type DemonSetupPreset = 'line' | 'triangle' | 'diamond' | 'box';

export interface CapPlacement {
  playerId: string;
  x: number;
  y: number;
}

export interface DemonSetupValidation {
  valid: boolean;
  reason?: string;
  edges: Array<[string, string]>;
  connectedCount: number;
}

export interface DemonReviveSpotValidation {
  valid: boolean;
  reason?: string;
}

export function getDemonSetupPreset(
  preset: DemonSetupPreset,
  demonPlayerId: string,
  warriorOrder: [string, string, string],
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): CapState[] {
  const r = config.capRadius;
  const d = r * 2 + 0.08; // slight non-overlapping contact spacing
  const baseY = TABLE_DEPTH - r - 0.35; // ~56.45cm, snug on bottom line
  const cx = TABLE_WIDTH * 0.5;
  const ids = [demonPlayerId, warriorOrder[0], warriorOrder[1], warriorOrder[2]];

  let coords: Array<{ x: number; y: number }>;
  switch (preset) {
    case 'triangle': {
      coords = [
        { x: cx, y: baseY - d },
        { x: cx - d, y: baseY },
        { x: cx, y: baseY },
        { x: cx + d, y: baseY },
      ];
      break;
    }
    case 'diamond': {
      const rowH = d * (Math.sqrt(3) / 2);
      coords = [
        { x: cx, y: baseY - rowH * 2 },
        { x: cx - d * 0.5, y: baseY - rowH },
        { x: cx + d * 0.5, y: baseY - rowH },
        { x: cx, y: baseY },
      ];
      break;
    }
    case 'box': {
      coords = [
        { x: cx - d * 0.5, y: baseY - d },
        { x: cx + d * 0.5, y: baseY - d },
        { x: cx - d * 0.5, y: baseY },
        { x: cx + d * 0.5, y: baseY },
      ];
      break;
    }
    case 'line':
    default: {
      coords = [
        { x: cx - d * 1.5, y: baseY },
        { x: cx - d * 0.5, y: baseY },
        { x: cx + d * 0.5, y: baseY },
        { x: cx + d * 1.5, y: baseY },
      ];
      break;
    }
  }

  return ids.map((playerId, idx) => ({
    playerId,
    x: Number(coords[idx].x.toFixed(2)),
    y: Number(coords[idx].y.toFixed(2)),
    vx: 0,
    vy: 0,
    angle: (idx * 0.7) % (Math.PI * 2),
    omega: 0,
    alive: true,
  }));
}

export function getDefaultDemonSetupCaps(
  demonPlayerId: string,
  warriorOrder: [string, string, string],
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): CapState[] {
  return getDemonSetupPreset('line', demonPlayerId, warriorOrder, config);
}

/**
 * Clamp and magnetically snap a cap being dragged during `demon_setup` so arranging
 * tight connected formations along the bottom line feels effortless on mobile touchscreens.
 */
export function snapDemonSetupCapPosition(
  caps: CapState[],
  movingPlayerId: string,
  rawX: number,
  rawY: number,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): { x: number; y: number } {
  const r = config.capRadius;
  const minX = r;
  const maxX = TABLE_WIDTH - r;
  const minY = DEMON_SETUP_MIN_Y;
  const maxY = TABLE_DEPTH - r - 0.15;

  let x = Math.max(minX, Math.min(maxX, rawX));
  let y = Math.max(minY, Math.min(maxY, rawY));

  // Gentle snap to the bottom baseline when near the bottom edge
  if (Math.abs(y - (TABLE_DEPTH - r - 0.35)) < 1.5) {
    y = TABLE_DEPTH - r - 0.35;
  }

  const others = caps.filter((c) => c.playerId !== movingPlayerId);
  const targetDist = r * 2 + 0.08;

  // Magnetic snap to kiss nearest cap if within a short snap range
  let nearest: CapState | null = null;
  let nearestDist = Infinity;
  for (const o of others) {
    const dist = Math.hypot(x - o.x, y - o.y);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = o;
    }
  }
  if (nearest && nearestDist > 0.01 && nearestDist < targetDist + 2.0) {
    const nx = (x - nearest.x) / nearestDist;
    const ny = (y - nearest.y) / nearestDist;
    const candX = nearest.x + nx * targetDist;
    const candY = nearest.y + ny * targetDist;
    if (candX >= minX && candX <= maxX && candY >= minY && candY <= maxY) {
      x = candX;
      y = candY;
    }
  }

  // Iteratively push out of any overlap with other caps or center obstacle
  for (let iter = 0; iter < 6; iter++) {
    for (const o of others) {
      const dx = x - o.x;
      const dy = y - o.y;
      const dist = Math.hypot(dx, dy);
      if (dist < targetDist) {
        const safeDist = dist || 0.01;
        const nx = dist > 0.001 ? dx / safeDist : 1;
        const ny = dist > 0.001 ? dy / safeDist : 0;
        x = o.x + nx * targetDist;
        y = o.y + ny * targetDist;
      }
    }
    const odx = x - OBSTACLE_X;
    const ody = y - OBSTACLE_Y;
    const oDist = Math.hypot(odx, ody);
    const minObs = OBSTACLE_RADIUS + r + 0.15;
    if (oDist < minObs) {
      const safeO = oDist || 0.01;
      x = OBSTACLE_X + (odx / safeO) * minObs;
      y = OBSTACLE_Y + (ody / safeO) * minObs;
    }
    x = Math.max(minX, Math.min(maxX, x));
    y = Math.max(minY, Math.min(maxY, y));
  }

  return {
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
  };
}

/**
 * Validate Demon's opening bottom-line placement of all 4 caps:
 * 1. All 4 players present, finite coordinates inside the bottom baseline zone.
 * 2. No overlap between caps or with the center obstacle.
 * 3. At least one cap is anchored on/near the bottom edge (底线 = 桌沿最下方).
 * 4. All 4 caps form a single connected component (each cap touches at least one other, no isolated cap or 2+2 split).
 */
export function validateDemonSetup(
  placements: CapPlacement[],
  expectedPlayerIds: string[],
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): DemonSetupValidation {
  const r = config.capRadius;
  const edges: Array<[string, string]> = [];

  if (placements.length !== 4 || expectedPlayerIds.length !== 4) {
    return { valid: false, reason: '必须摆放全部 4 个棋子', edges, connectedCount: 0 };
  }

  const seen = new Set<string>();
  for (const p of placements) {
    if (!expectedPlayerIds.includes(p.playerId) || seen.has(p.playerId)) {
      return { valid: false, reason: '棋子列表与房间玩家不匹配', edges, connectedCount: 0 };
    }
    seen.add(p.playerId);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      return { valid: false, reason: '棋子坐标无效', edges, connectedCount: 0 };
    }
    if (p.x < r - 0.1 || p.x > TABLE_WIDTH - r + 0.1) {
      return { valid: false, reason: '棋子不能超出桌面左右边缘', edges, connectedCount: 0 };
    }
    if (p.y < DEMON_SETUP_MIN_Y - 0.15 || p.y > TABLE_DEPTH - r + 0.1) {
      return { valid: false, reason: '所有棋子必须摆放在底线区域内', edges, connectedCount: 0 };
    }
    if (Math.hypot(p.x - OBSTACLE_X, p.y - OBSTACLE_Y) < OBSTACLE_RADIUS + r - 0.1) {
      return { valid: false, reason: '棋子不能与中央圆柱重叠', edges, connectedCount: 0 };
    }
  }

  // Check pairwise overlap and build touch adjacency graph
  const minCenterDist = r * 2 - 0.18;
  const maxTouchDist = r * 2 + DEMON_TOUCH_TOLERANCE;
  const adj = new Map<string, string[]>();
  for (const p of placements) adj.set(p.playerId, []);

  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      const a = placements[i];
      const b = placements[j];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist < minCenterDist) {
        return { valid: false, reason: '棋子之间不能重叠', edges, connectedCount: 0 };
      }
      if (dist <= maxTouchDist) {
        edges.push([a.playerId, b.playerId]);
        adj.get(a.playerId)!.push(b.playerId);
        adj.get(b.playerId)!.push(a.playerId);
      }
    }
  }

  // Connectivity BFS
  const visited = new Set<string>();
  const queue: string[] = [placements[0].playerId];
  visited.add(placements[0].playerId);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const maxY = Math.max(...placements.map((p) => p.y));
  if (maxY < TABLE_DEPTH - r - DEMON_BOTTOM_ANCHOR_TOLERANCE) {
    return {
      valid: false,
      reason: '整体阵型必须贴近底线（最下方桌沿）',
      edges,
      connectedCount: visited.size,
    };
  }

  if (visited.size !== 4) {
    return {
      valid: false,
      reason: '4 个棋子必须紧挨连成一个整体，不能孤立或分组',
      edges,
      connectedCount: visited.size,
    };
  }

  return { valid: true, edges, connectedCount: 4 };
}

/**
 * Validate Demon's revive landing coordinates (anywhere on table, clear of solid center obstacle;
 * overlapping other caps is permitted during revive because reviving caps ignore cap-to-cap collision
 * and resolve any final resting overlap via shortest path).
 */
export function validateDemonReviveSpot(
  _caps: CapState[],
  _demonPlayerId: string,
  x: number,
  y: number,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): DemonReviveSpotValidation {
  const r = config.capRadius;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { valid: false, reason: '落点坐标无效' };
  }
  if (x < r || x > TABLE_WIDTH - r || y < r || y > TABLE_DEPTH - r) {
    return { valid: false, reason: '落点必须在桌面范围内' };
  }
  if (Math.hypot(x - OBSTACLE_X, y - OBSTACLE_Y) < OBSTACLE_RADIUS + r + 0.05) {
    return { valid: false, reason: '不能落在中央圆柱上' };
  }
  return { valid: true };
}

/**
 * Returns the playerId whose cap currently ignores cap-to-cap collisions (active Demon or Warrior revive turn).
 */
export function getDemonGhostCapId(state: GameState): string | null {
  if (state.mode !== 'demon' || !state.demon || state.phase !== 'playing') return null;
  if (state.demon.warriorRevivePlayerId) return state.demon.warriorRevivePlayerId;
  if (state.demon.isDemonReviveTurn) return state.demon.demonPlayerId;
  return null;
}

export function findDefaultDemonReviveSpot(
  caps: CapState[],
  demonPlayerId: string,
  config: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): { x: number; y: number } {
  const candidates: Array<{ x: number; y: number }> = [
    { x: 40, y: 48 },
    { x: 24, y: 44 },
    { x: 56, y: 44 },
    { x: 40, y: 14 },
    { x: 20, y: 20 },
    { x: 60, y: 20 },
  ];
  for (const pt of candidates) {
    if (validateDemonReviveSpot(caps, demonPlayerId, pt.x, pt.y, config).valid) {
      return pt;
    }
  }
  const r = config.capRadius;
  for (let y = TABLE_DEPTH - r - 2; y >= r + 2; y -= 4) {
    for (let x = r + 2; x <= TABLE_WIDTH - r - 2; x += 4) {
      if (validateDemonReviveSpot(caps, demonPlayerId, x, y, config).valid) {
        return { x, y };
      }
    }
  }
  return { x: 40, y: 48 };
}

/**
 * Create initial Demon Mode state (4 players: 1 Demon + 3 Warriors).
 * Starts in `demon_setup` so the Demon can arrange all 4 caps along the bottom line.
 */
export function createDemonMatchState(
  players: PlayerInfo[],
  demonPlayerId: string,
  warriorOrder: [string, string, string],
  physics: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): GameState {
  if (players.length !== 4) {
    throw new Error('Demon mode requires exactly 4 players');
  }
  const ids = new Set(players.map((p) => p.id));
  if (!ids.has(demonPlayerId)) {
    throw new Error('Invalid demonPlayerId');
  }
  if (
    warriorOrder.length !== 3 ||
    new Set(warriorOrder).size !== 3 ||
    warriorOrder.some((id) => !ids.has(id) || id === demonPlayerId)
  ) {
    throw new Error('Invalid warriorOrder');
  }

  const orderedPlayers: PlayerInfo[] = [
    players.find((p) => p.id === demonPlayerId)!,
    ...warriorOrder.map((id) => players.find((p) => p.id === id)!),
  ].map((p) => ({
    ...p,
    wins: 0,
    score: 0,
  }));

  const warriorReviveBigRound: Record<string, number | null> = {};
  for (const wId of warriorOrder) {
    warriorReviveBigRound[wId] = null;
  }

  const demon: DemonModeState = {
    demonPlayerId,
    warriorOrder: [...warriorOrder] as [string, string, string],
    demonLives: 2,
    demonMaxShots: 2,
    bigRound: 1,
    turnSlotIndex: 0,
    isDemonReviveTurn: false,
    reviveResume: null,
    warriorReviveBigRound,
    warriorRevivePlayerId: null,
    winnerFaction: null,
  };

  return {
    mode: 'demon',
    boX: 1,
    targetWins: 1,
    targetPoints: 0,
    roundNumber: 1,
    roundAttempt: 1,
    rackNumber: 1,
    phase: 'demon_setup',
    players: orderedPlayers,
    caps: getDefaultDemonSetupCaps(demonPlayerId, warriorOrder, physics),
    isOpeningShot: false,
    inResnooker: false,
    resnookerCaps: null,
    resnookerMissCount: 0,
    pendingFoul: null,
    demon,
    currentTurnPlayerId: demonPlayerId,
    shotsRemaining: 2,
    lastOutcome: null,
    physics: { ...physics },
  };
}

/**
 * Demon confirms bottom-line placement -> starts Big Round 1 with Demon shooting 2 times.
 */
export function confirmDemonSetup(
  state: GameState,
  actorId: string,
  placements: CapPlacement[],
): GameState {
  if (state.mode !== 'demon' || !state.demon) {
    throw new Error('Not a Demon mode game');
  }
  if (state.phase !== 'demon_setup') {
    throw new Error('Game is not in demon_setup phase');
  }
  if (actorId !== state.demon.demonPlayerId) {
    throw new Error('Only the Demon can confirm opening placement');
  }

  const expectedIds = state.players.map((p) => p.id);
  const check = validateDemonSetup(placements, expectedIds, state.physics);
  if (!check.valid) {
    throw new Error(check.reason || '摆位不符合规则');
  }

  const placedMap = new Map(placements.map((p) => [p.playerId, p]));
  const nextCaps: CapState[] = state.caps.map((c) => {
    const pos = placedMap.get(c.playerId)!;
    return {
      ...c,
      x: Number(pos.x.toFixed(2)),
      y: Number(pos.y.toFixed(2)),
      vx: 0,
      vy: 0,
      omega: 0,
      alive: true,
      breachedSideGap: undefined,
      falling: undefined,
    };
  });

  const demonPlayer = state.players.find((p) => p.id === state.demon!.demonPlayerId)!;

  return {
    ...state,
    phase: 'playing',
    caps: nextCaps,
    currentTurnPlayerId: state.demon.demonPlayerId,
    shotsRemaining: state.demon.demonMaxShots,
    demon: {
      ...state.demon,
      bigRound: 1,
      turnSlotIndex: 0,
      isDemonReviveTurn: false,
      reviveResume: null,
      warriorRevivePlayerId: null,
    },
    lastOutcome: {
      shooterId: state.demon.demonPlayerId,
      isOpeningShot: false,
      hitOpponentCap: false,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: state.demon.demonPlayerId,
      nextShotsRemaining: state.demon.demonMaxShots,
      message: `摆棋完成！第 1 大回合开始（本大回合全员禁杀），${demonPlayer.name} 先手 2 弹`,
    },
  };
}

/**
 * Demon chooses landing spot during inserted revive turn -> places cap & enters immediate 1-shot playing phase.
 */
export function confirmDemonReviveSpot(
  state: GameState,
  actorId: string,
  x: number,
  y: number,
): GameState {
  if (state.mode !== 'demon' || !state.demon) {
    throw new Error('Not a Demon mode game');
  }
  if (state.phase !== 'demon_revive_place') {
    throw new Error('Game is not awaiting Demon revive placement');
  }
  if (actorId !== state.demon.demonPlayerId) {
    throw new Error('Only the Demon can pick the revive landing spot');
  }

  const check = validateDemonReviveSpot(state.caps, actorId, x, y, state.physics);
  if (!check.valid) {
    throw new Error(check.reason || '落点位置无效');
  }

  const nextCaps = cloneCaps(state.caps).map((c) =>
    c.playerId === actorId
      ? {
          ...c,
          x: Number(x.toFixed(2)),
          y: Number(y.toFixed(2)),
          vx: 0,
          vy: 0,
          omega: 0,
          alive: true,
          breachedSideGap: undefined,
          falling: undefined,
        }
      : c,
  );

  const demonPlayer = state.players.find((p) => p.id === actorId)!;

  return {
    ...state,
    phase: 'playing',
    caps: nextCaps,
    currentTurnPlayerId: actorId,
    shotsRemaining: 1,
    lastOutcome: {
      shooterId: actorId,
      isOpeningShot: false,
      hitOpponentCap: false,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: actorId,
      nextShotsRemaining: 1,
      message: `${demonPlayer.name} 复活落地！立即进行 1 次弹射（此后每回合限弹 1 次）`,
    },
  };
}

interface NextTurnResolution {
  bigRound: number;
  slotIndex: number;
  playerId: string;
  shotsRemaining: number;
  warriorRevivePlayerId: string | null;
}

function advanceDemonTurnCursor(
  demon: DemonModeState,
  caps: CapState[],
  startBigRound: number,
  startSlotIndex: number,
): NextTurnResolution {
  let bigRound = startBigRound;
  let slotIndex = startSlotIndex;

  for (let guard = 0; guard < 16; guard++) {
    if (slotIndex === 0) {
      return {
        bigRound,
        slotIndex: 0,
        playerId: demon.demonPlayerId,
        shotsRemaining: demon.demonMaxShots,
        warriorRevivePlayerId: null,
      };
    }

    const wId = demon.warriorOrder[slotIndex - 1];
    const wCap = caps.find((c) => c.playerId === wId);
    if (wCap && wCap.alive) {
      return {
        bigRound,
        slotIndex,
        playerId: wId,
        shotsRemaining: 1,
        warriorRevivePlayerId: null,
      };
    }

    const revRound = demon.warriorReviveBigRound[wId];
    if (revRound !== null && revRound !== undefined && bigRound >= revRound) {
      return {
        bigRound,
        slotIndex,
        playerId: wId,
        shotsRemaining: 1,
        warriorRevivePlayerId: wId,
      };
    }

    slotIndex += 1;
    if (slotIndex >= 4) {
      slotIndex = 0;
      bigRound += 1;
    }
  }

  // Fallback (unreachable when at least 1 warrior or demon is active)
  return {
    bigRound,
    slotIndex: 0,
    playerId: demon.demonPlayerId,
    shotsRemaining: demon.demonMaxShots,
    warriorRevivePlayerId: null,
  };
}

/**
 * Resolve a shot in Demon Mode (魔王模式):
 * - No mandatory cap-touch requirement.
 * - Big Round 1: NO kills allowed across all 4 turns (any cap falling off restores pre-shot state and retries).
 * - Warrior Revive turn: center obstacle starts hollow and solidifies the instant the warrior exits its range;
 *   if the warrior fails to exit the cylinder range, restore & retry (doesn't count).
 * - Demon 1st life loss: permanent degradation to 1 shot/turn + immediately inserts a Demon Revive turn
 *   before the next scheduled player (after Warrior 3 -> Demon Revive then directly Warrior 1 of next big round;
 *   on Demon's own mistake -> Demon Revive then Warrior 1 of current big round).
 * - Demon 2nd life loss -> Warriors win!
 * - All 3 Warriors simultaneously dead (while Demon still has >= 1 life) -> Demon wins!
 */
export function resolveDemonShot(
  state: GameState,
  shooterId: string,
  shot: ShotInput,
): AppliedShotResult {
  if (state.mode !== 'demon' || !state.demon) {
    throw new Error('Not a Demon mode game');
  }
  if (state.phase !== 'playing') {
    throw new Error('Cannot shoot when game phase is not playing');
  }
  if (state.currentTurnPlayerId !== shooterId) {
    throw new Error('Not this player turn');
  }

  const demon = state.demon;
  const shooter = state.players.find((p) => p.id === shooterId);
  if (!shooter) {
    throw new Error('Invalid shooter');
  }

  const preShotCaps = cloneCaps(state.caps).map((c) => ({
    ...c,
    vx: 0,
    vy: 0,
    omega: 0,
    breachedSideGap: undefined,
    falling: undefined,
  }));

  const hollowCapId = demon.warriorRevivePlayerId;
  const ghostCapId = getDemonGhostCapId(state);
  const simulation: FullShotSimulation = simulateFullShot(
    state.caps,
    shooterId,
    shot,
    state.physics,
    { hollowObstacleForCapId: hollowCapId, ghostCapId },
  );

  // 1. Warrior Revive special rule: must exit the center cylinder range; otherwise retry!
  if (hollowCapId === shooterId && simulation.obstacleRemainedHollow) {
    const message = `未弹出中央圆柱，本次不算！请 ${shooter.name} 重新弹击`;
    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: true,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: true,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: shooterId,
      nextShotsRemaining: 1,
      message,
    };
    return {
      nextState: {
        ...state,
        caps: preShotCaps,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 2. Big Round 1 No-Kill rule across ALL 4 small turns (Demon + Warrior 1/2/3)
  if (demon.bigRound === 1 && simulation.eliminatedIds.length > 0) {
    const killedOther = simulation.eliminatedIds.some((id) => id !== shooterId);
    const message = killedOther
      ? `第 1 大回合全员禁杀！已复位，请 ${shooter.name} 重新弹击`
      : `第 1 大回合落桌失误！已复位，请 ${shooter.name} 重新弹击`;
    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: true,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: true,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: shooterId,
      nextShotsRemaining: state.shotsRemaining,
      message,
    };
    return {
      nextState: {
        ...state,
        caps: preShotCaps,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 3. Normal resolution (Big Round 1 clean shot, or Big Round >= 2)
  const postCaps = cloneCaps(simulation.finalCaps);
  const nextDemon: DemonModeState = {
    ...demon,
    warriorOrder: [...demon.warriorOrder] as [string, string, string],
    warriorReviveBigRound: { ...demon.warriorReviveBigRound },
    reviveResume: demon.reviveResume ? { ...demon.reviveResume } : null,
    warriorRevivePlayerId: null,
  };

  const demonFell = simulation.eliminatedIds.includes(nextDemon.demonPlayerId);
  const fallenWarriorIds = simulation.eliminatedIds.filter(
    (id) => id !== nextDemon.demonPlayerId,
  );

  for (const wId of fallenWarriorIds) {
    nextDemon.warriorReviveBigRound[wId] = nextDemon.bigRound + 2;
  }

  if (demonFell) {
    nextDemon.demonLives = Math.max(0, nextDemon.demonLives - 1);
  }

  const nameOf = (id: string) => state.players.find((p) => p.id === id)?.name ?? '玩家';
  const fallenWarriorNames = fallenWarriorIds.map(nameOf).join('、');

  // 3a. Victory check: Demon loses all 2 lives -> Warriors win!
  if (nextDemon.demonLives <= 0) {
    nextDemon.winnerFaction = 'warriors';
    const message = `魔王两条命全部耗尽！勇士阵营获胜！`;
    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: simulation.eliminatedIds,
      roundWinnerId: shooterId,
      roundDraw: false,
      matchWinnerId: shooterId,
      winnerFaction: 'warriors',
      nextTurnPlayerId: null,
      nextShotsRemaining: 0,
      message,
    };
    return {
      nextState: {
        ...state,
        phase: 'match_over',
        caps: postCaps,
        demon: nextDemon,
        shotsRemaining: 0,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 3b. Victory check: All 3 warriors simultaneously out -> Demon wins!
  const allWarriorsOut = nextDemon.warriorOrder.every(
    (wId) => !(postCaps.find((c) => c.playerId === wId)?.alive ?? false),
  );
  if (allWarriorsOut) {
    nextDemon.winnerFaction = 'demon';
    const message = `所有勇士同时出局！魔王 ${nameOf(nextDemon.demonPlayerId)} 获胜！`;
    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: simulation.eliminatedIds,
      roundWinnerId: nextDemon.demonPlayerId,
      roundDraw: false,
      matchWinnerId: nextDemon.demonPlayerId,
      winnerFaction: 'demon',
      nextTurnPlayerId: null,
      nextShotsRemaining: 0,
      message,
    };
    return {
      nextState: {
        ...state,
        phase: 'match_over',
        caps: postCaps,
        demon: nextDemon,
        shotsRemaining: 0,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 3c. Demon lost 1st life (demonLives === 1) -> Insert Demon Revive Turn!
  if (demonFell) {
    nextDemon.demonMaxShots = 1; // permanent degradation to 1 shot per turn
    nextDemon.isDemonReviveTurn = true;

    if (nextDemon.turnSlotIndex === 3) {
      // Died at end of Warrior 3's turn -> Demon Revive turn runs, then directly Warrior 1 of next big round
      nextDemon.bigRound += 1;
      nextDemon.turnSlotIndex = 0;
      nextDemon.reviveResume = { bigRound: nextDemon.bigRound, slotIndex: 1 };
    } else if (nextDemon.turnSlotIndex === 0) {
      // Demon self-fall -> inserted before Warrior 1 of current big round
      nextDemon.reviveResume = { bigRound: nextDemon.bigRound, slotIndex: 1 };
    } else {
      // Warrior 1 (slot 1) -> before Warrior 2 (slot 2); Warrior 2 (slot 2) -> before Warrior 3 (slot 3)
      nextDemon.reviveResume = {
        bigRound: nextDemon.bigRound,
        slotIndex: nextDemon.turnSlotIndex + 1,
      };
    }

    const message =
      shooterId === nextDemon.demonPlayerId
        ? `魔王失误掉命！请任选落点复活并立即弹射（此后每回合限 1 弹）`
        : `击杀魔王第 1 条命！请魔王任选落点复活弹射（此后每回合限 1 弹）`;

    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: simulation.eliminatedIds,
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: nextDemon.demonPlayerId,
      nextShotsRemaining: 1,
      message,
    };

    return {
      nextState: {
        ...state,
        phase: 'demon_revive_place',
        caps: postCaps,
        demon: nextDemon,
        currentTurnPlayerId: nextDemon.demonPlayerId,
        shotsRemaining: 1,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 3d. Demon still has a 2nd shot remaining in this small turn
  if (
    !nextDemon.isDemonReviveTurn &&
    shooterId === nextDemon.demonPlayerId &&
    state.shotsRemaining > 1
  ) {
    const remaining = state.shotsRemaining - 1;
    const message =
      fallenWarriorIds.length > 0
        ? `击杀 ${fallenWarriorNames}（第 ${nextDemon.bigRound + 2} 大回合复活）！魔王还可再弹 ${remaining} 次`
        : `${shooter.name} 第 1 弹完成，请进行第 2 弹`;

    const outcome: ShotOutcomeSummary = {
      shooterId,
      isOpeningShot: false,
      hitOpponentCap: simulation.hitOpponentCap,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: false,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: simulation.eliminatedIds,
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      winnerFaction: null,
      nextTurnPlayerId: nextDemon.demonPlayerId,
      nextShotsRemaining: remaining,
      message,
    };

    return {
      nextState: {
        ...state,
        phase: 'playing',
        caps: postCaps,
        demon: nextDemon,
        currentTurnPlayerId: nextDemon.demonPlayerId,
        shotsRemaining: remaining,
        lastOutcome: outcome,
      },
      simulation,
      outcome,
    };
  }

  // 3e. Small turn ended -> advance to next scheduled slot (or resume after Demon Revive turn)
  let startBigRound = nextDemon.bigRound;
  let startSlotIndex: number;

  if (nextDemon.isDemonReviveTurn && nextDemon.reviveResume) {
    startBigRound = nextDemon.reviveResume.bigRound;
    startSlotIndex = nextDemon.reviveResume.slotIndex;
    nextDemon.isDemonReviveTurn = false;
    nextDemon.reviveResume = null;
  } else if (nextDemon.turnSlotIndex + 1 < 4) {
    startSlotIndex = nextDemon.turnSlotIndex + 1;
  } else {
    startBigRound = nextDemon.bigRound + 1;
    startSlotIndex = 0;
  }

  const prevBigRound = nextDemon.bigRound;
  const nextTurn = advanceDemonTurnCursor(nextDemon, postCaps, startBigRound, startSlotIndex);
  nextDemon.bigRound = nextTurn.bigRound;
  nextDemon.turnSlotIndex = nextTurn.slotIndex;
  nextDemon.warriorRevivePlayerId = nextTurn.warriorRevivePlayerId;

  // If next player is a reviving warrior, place their cap at the center obstacle (now hollow!)
  if (nextTurn.warriorRevivePlayerId) {
    const revId = nextTurn.warriorRevivePlayerId;
    nextDemon.warriorReviveBigRound[revId] = null;
    for (const c of postCaps) {
      if (c.playerId === revId) {
        c.x = OBSTACLE_X;
        c.y = OBSTACLE_Y;
        c.vx = 0;
        c.vy = 0;
        c.omega = 0;
        c.alive = true;
        c.breachedSideGap = undefined;
        c.falling = undefined;
      }
    }
  }

  const nextPlayerName = nameOf(nextTurn.playerId);
  let message: string;
  if (nextTurn.warriorRevivePlayerId) {
    const killPrefix =
      fallenWarriorIds.length > 0 ? `击杀 ${fallenWarriorNames}！` : '';
    message = `${killPrefix}第 ${nextDemon.bigRound} 大回合 · ${nextPlayerName} 从空心圆柱复活弹出！`;
  } else if (prevBigRound === 1 && nextDemon.bigRound >= 2) {
    message = `第 2 大回合开始！正式解锁击杀，轮到 ${nextPlayerName}`;
  } else if (fallenWarriorIds.length > 0) {
    message = `击杀 ${fallenWarriorNames}（第 ${prevBigRound + 2} 大回合复活）！轮到 ${nextPlayerName}`;
  } else {
    message = `轮到 ${nextPlayerName}${
      nextTurn.shotsRemaining > 1 ? `（可弹 ${nextTurn.shotsRemaining} 次）` : ''
    }`;
  }

  const outcome: ShotOutcomeSummary = {
    shooterId,
    isOpeningShot: false,
    hitOpponentCap: simulation.hitOpponentCap,
    foul: false,
    pointsAwardedToId: null,
    pointsAwarded: 0,
    restoredToPreShot: false,
    tableResetToDefault: false,
    awaitingFoulDecision: false,
    eliminatedIds: simulation.eliminatedIds,
    roundWinnerId: null,
    roundDraw: false,
    matchWinnerId: null,
    winnerFaction: null,
    nextTurnPlayerId: nextTurn.playerId,
    nextShotsRemaining: nextTurn.shotsRemaining,
    message,
  };

  return {
    nextState: {
      ...state,
      phase: 'playing',
      caps: postCaps,
      demon: nextDemon,
      currentTurnPlayerId: nextTurn.playerId,
      shotsRemaining: nextTurn.shotsRemaining,
      lastOutcome: outcome,
    },
    simulation,
    outcome,
  };
}
