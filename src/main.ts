import './style.css';
import {
  BO_OPTIONS,
  BoOption,
  CAP_STYLES,
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  EMOJI_REACTIONS,
  EmojiId,
  FOUL_POINTS,
  FoulDecision,
  GameMode,
  GameState,
  KNOCKOFF_POINTS,
  PhysicsConfig,
  PlayerInfo,
  RpsChoice,
  RpsRoundResult,
  ShotInput,
  ShotOutcomeSummary,
  TARGET_POINTS,
} from '../shared/types.js';
import {
  FIXED_DT,
  MAX_SIM_TIME,
  PhysicsStepState,
  applyLaunchImpulse,
  areAllCapsStopped,
  cloneCaps,
  computeOscillatingChargePower,
  normalizeShotInput,
  stepPhysics,
} from '../shared/physics.js';
import {
  createMatchState,
  isPlayerOpeningShot,
  isPlayerSecondNoKillShot,
  resolveFoulDecision,
  resolveResnookerForfeit,
  resolveRpsChoice,
  resolveSnookerShot,
  startNextRound,
} from '../shared/rules.js';
import {
  CapPlacement,
  DemonSetupPreset,
  confirmDemonReviveSpot,
  confirmDemonSetup,
  createDemonMatchState,
  findDefaultDemonReviveSpot,
  getDemonGhostCapId,
  getDemonSetupPreset,
  resolveDemonShot,
  snapDemonSetupCapPosition,
  validateDemonReviveSpot,
  validateDemonSetup,
} from '../shared/demon.js';
import {
  MATCHMAKING_BO,
  type AimBroadcast,
  type RoomSnapshot,
  type ServerMessage,
} from '../shared/protocol.js';
import { AIM_HANDLE_DIST_CM, TableRenderer } from './renderer.js';
import { sound } from './audio.js';
import { icons, renderTableIllustration } from './icons.js';
import { ConnectionStatus, NetworkClient } from './network.js';
import {
  buildInviteText,
  copyTextWithFallback,
  generateInvitePosterDataUrl,
  getRoomCodeFromUrl,
  isWeChatBrowser,
  setRoomCodeInUrl,
  setupMobileViewport,
} from './wechat.js';

type ScreenName =
  | 'home'
  | 'local_setup'
  | 'online_entry'
  | 'online_lobby'
  | 'game';

const RPS_ITEMS: Array<{ id: RpsChoice; emoji: string; label: string }> = [
  { id: 'rock', emoji: '✊', label: '石头' },
  { id: 'scissors', emoji: '✌️', label: '剪刀' },
  { id: 'paper', emoji: '🖐️', label: '布' },
];

function getRpsItem(choice: RpsChoice): { id: RpsChoice; emoji: string; label: string } {
  return RPS_ITEMS.find((item) => item.id === choice) ?? RPS_ITEMS[0];
}

const FAN_CX = 113;
const FAN_CY = 113;
const FAN_START_DEG = 178;
const FAN_END_DEG = 278;
const FAN_R_IN = 44;
const FAN_R_OUT_START = 56;
const FAN_R_OUT_END = 72;

function fanAngleRad(ratio: number): number {
  const clamped = Math.max(0, Math.min(1, ratio));
  return ((FAN_START_DEG + (FAN_END_DEG - FAN_START_DEG) * clamped) * Math.PI) / 180;
}

function fanOuterRadius(ratio: number): number {
  const clamped = Math.max(0, Math.min(1, ratio));
  return FAN_R_OUT_START + (FAN_R_OUT_END - FAN_R_OUT_START) * clamped;
}

function buildFanSectorPath(ratioStart: number, ratioEnd: number): string {
  const r0 = Math.max(0, Math.min(1, ratioStart));
  const r1 = Math.max(0, Math.min(1, ratioEnd));
  if (r1 <= r0 + 0.001) return '';

  const steps = Math.max(4, Math.ceil((r1 - r0) * 24));
  const parts: string[] = [];

  for (let i = 0; i <= steps; i++) {
    const t = r0 + ((r1 - r0) * i) / steps;
    const rad = fanAngleRad(t);
    const rOut = fanOuterRadius(t);
    const x = FAN_CX + Math.cos(rad) * rOut;
    const y = FAN_CY + Math.sin(rad) * rOut;
    parts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`);
  }

  const endRad = fanAngleRad(r1);
  const startRad = fanAngleRad(r0);
  const ix1 = FAN_CX + Math.cos(endRad) * FAN_R_IN;
  const iy1 = FAN_CY + Math.sin(endRad) * FAN_R_IN;
  const ix0 = FAN_CX + Math.cos(startRad) * FAN_R_IN;
  const iy0 = FAN_CY + Math.sin(startRad) * FAN_R_IN;

  parts.push(`L${ix1.toFixed(2)},${iy1.toFixed(2)}`);
  parts.push(`A${FAN_R_IN},${FAN_R_IN} 0 0 0 ${ix0.toFixed(2)},${iy0.toFixed(2)}`);
  parts.push('Z');
  return parts.join(' ');
}

function buildFanTickLine(ratio: number): { x1: number; y1: number; x2: number; y2: number } {
  const rad = fanAngleRad(ratio);
  const rOut = fanOuterRadius(ratio);
  return {
    x1: FAN_CX + Math.cos(rad) * (FAN_R_IN + 1.2),
    y1: FAN_CY + Math.sin(rad) * (FAN_R_IN + 1.2),
    x2: FAN_CX + Math.cos(rad) * (rOut - 1.2),
    y2: FAN_CY + Math.sin(rad) * (rOut - 1.2),
  };
}

function buildFanNeedleLine(ratio: number): { x1: number; y1: number; x2: number; y2: number } {
  const rad = fanAngleRad(ratio);
  const rOut = fanOuterRadius(ratio);
  return {
    x1: FAN_CX + Math.cos(rad) * (FAN_R_IN - 2),
    y1: FAN_CY + Math.sin(rad) * (FAN_R_IN - 2),
    x2: FAN_CX + Math.cos(rad) * (rOut + 2.5),
    y2: FAN_CY + Math.sin(rad) * (rOut + 2.5),
  };
}

const FAN_TRACK_PATH = buildFanSectorPath(0, 1);
const FAN_DANGER_PATH = buildFanSectorPath(0.75, 1);
const FAN_TICK_LINES = [0.25, 0.5, 0.75].map((r) => buildFanTickLine(r));

function capsPositionsMatch(a: CapState[], b: CapState[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i];
    const cb = b[i];
    if (
      ca.playerId !== cb.playerId ||
      ca.alive !== cb.alive ||
      Math.abs(ca.x - cb.x) > 1e-3 ||
      Math.abs(ca.y - cb.y) > 1e-3
    ) {
      return false;
    }
  }
  return true;
}

interface ActiveSimulation {
  caps: CapState[];
  initialCaps: CapState[];
  shooterId: string;
  shot: ShotInput;
  elapsed: number;
  accumulator: number;
  stepState?: PhysicsStepState;
  isPredicted?: boolean;
  waitingForAuthoritative?: boolean;
  authoritativeOutcome?: ShotOutcomeSummary;
  authoritativeNextState?: GameState;
}

class TangaiApp {
  private root: HTMLElement;
  private screen: ScreenName = 'home';

  // Local setup preferences (1v1 Snooker or 4-player Demon Mode)
  private localMode: GameMode = 'snooker';
  private localBoX: BoOption = 3;
  private localPlayersConfig: Array<{ name: string; styleId: string }> = [
    { name: '红盖玩家', styleId: CAP_STYLES[0].id },
    { name: '蓝盖玩家', styleId: CAP_STYLES[1].id },
    { name: '绿盖玩家', styleId: CAP_STYLES[2].id },
    { name: '橘盖玩家', styleId: CAP_STYLES[3].id },
  ];
  private localDemonIndex = 0;
  private localWarriorOrderIndices: [number, number, number] = [1, 2, 3];
  private physicsConfig: PhysicsConfig = { ...DEFAULT_PHYSICS_CONFIG };

  // Online state
  private network: NetworkClient;
  private netStatus: ConnectionStatus = 'disconnected';
  private myName = '弹盖玩家';
  private myStyleId = CAP_STYLES[0].id;
  private onlineCreateMode: GameMode = 'snooker';
  private matchmakingMode: GameMode = 'snooker';
  private onlineBoX: BoOption = 3;
  private joinCodeInput = '';
  private room: RoomSnapshot | null = null;
  private myPlayerId: string | null = null;
  private isOnlineGame = false;
  private remoteAim: AimBroadcast | null = null;
  private lastAimSendAt = 0;
  private lastSentAimKey = '';
  private shotAckTimer: number | null = null;
  private pendingRoomAction: 'none' | 'creating' | 'joining' | 'matching' | 'reconnecting' = 'none';
  private pendingRoomTimer: number | null = null;
  private matchmakingStatus: Extract<ServerMessage, { type: 'matchmaking_status' }> | null = null;
  private matchmakingCancelTarget: 'home' | 'online_entry' | null = null;

  // Game runtime state
  private game: GameState | null = null;
  private renderer: TableRenderer | null = null;
  private sim: ActiveSimulation | null = null;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private resizeObserver: ResizeObserver | null = null;

  // Demon Mode interactive setup / revive / auto-return state
  private demonSetupCaps: CapState[] = [];
  private demonSetupDraggingCapId: string | null = null;
  private demonSetupPointerId: number | null = null;
  private lastSetupPreviewSendAt = 0;
  private demonReviveSpot: { x: number; y: number } = { x: 40, y: 48 };
  private demonRevivePointerId: number | null = null;
  private demonReturnTimer: number | null = null;
  private demonReturnSeconds = 0;

  // Snooker opening Rock-Paper-Scissors reveal timers
  private rpsRevealResult: RpsRoundResult | null = null;
  private rpsRevealTimer: number | null = null;
  private rpsDrawRevealRound = 0;
  private rpsDrawTimer: number | null = null;

  // Aim & Charge controls
  private aimAngle = 0;
  private canvasAimMode: 'none' | 'handle' | 'direct' = 'none';
  private canvasAimPointerId: number | null = null;
  private isCharging = false;
  private chargeStartMs = 0;
  private chargePower = 0;
  private chargePointerId: number | null = null;
  private cancelHover = false;
  private sliderLastX = 0;
  private sliderPointerId: number | null = null;

  // Overlays, Emojis & Toasts
  private activeModal: 'none' | 'rules' | 'tuning' | 'poster' | 'round_result' =
    'none';
  private rulesModalTab: GameMode = 'snooker';
  private posterDataUrl: string | null = null;
  private arenaToastText = '';
  private arenaToastFoul = false;
  private arenaToastUntil = 0;
  private globalToastText = '';
  private globalToastTimer: number | null = null;
  private emojiPickerOpen = false;
  private emojiSeq = 0;
  private lastEmojiSentAt = 0;
  private activeEmojis: Array<{
    key: number;
    playerId: string;
    playerName: string;
    emoji: string;
    label: string;
    side: 'left' | 'right';
    expiresAt: number;
  }> = [];

  // Cached DOM references in game screen
  private domDialCluster: HTMLElement | null = null;
  private domFanFill: SVGPathElement | null = null;
  private domFanNeedle: SVGLineElement | null = null;
  private domFanNeedleShadow: SVGLineElement | null = null;
  private domFanBadge: HTMLElement | null = null;
  private domCancelPill: HTMLElement | null = null;
  private domAngleReadout: HTMLElement | null = null;
  private domFireBtn: HTMLButtonElement | null = null;
  private domFireMain: HTMLElement | null = null;
  private domFireSub: HTMLElement | null = null;
  private domTurnHint: HTMLElement | null = null;
  private domArenaToast: HTMLElement | null = null;
  private domEmojiBubbles: HTMLElement | null = null;
  private domEmojiTray: HTMLElement | null = null;
  private domGlobalToast: HTMLElement | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    setupMobileViewport();
    // Embedded mobile browsers can dispatch a context menu/selection on long press even
    // with touch-action disabled. Keep normal form selection and the WeChat poster menu.
    const preventControlSelection = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest('button, #aim-pad-track, #arena-canvas')
      ) {
        event.preventDefault();
      }
    };
    root.addEventListener('selectstart', preventControlSelection);
    root.addEventListener('contextmenu', preventControlSelection);

    try {
      const savedName = localStorage.getItem('tgs_player_name');
      const savedStyle = localStorage.getItem('tgs_player_style');
      if (savedName) this.myName = savedName;
      if (savedStyle && CAP_STYLES.some((s) => s.id === savedStyle)) {
        this.myStyleId = savedStyle;
      }
    } catch {
      // ignore
    }

    const urlRoom = getRoomCodeFromUrl();
    if (urlRoom) {
      this.joinCodeInput = urlRoom;
      this.screen = 'online_entry';
    }

    this.network = new NetworkClient({
      onStatusChange: (status) => {
        this.netStatus = status;
        if (
          status === 'disconnected' &&
          this.pendingRoomAction !== 'none' &&
          !this.room
        ) {
          const failedAction = this.pendingRoomAction;
          const wasCancellingMatchmaking = this.matchmakingCancelTarget !== null;
          if (wasCancellingMatchmaking) {
            this.stopMatchmaking();
          } else {
            this.clearPendingRoomAction(false);
          }
          if (!wasCancellingMatchmaking && failedAction !== 'reconnecting') {
            this.showGlobalToast('网络连接断开，请重试');
          }
          if (this.screen === 'home' || this.screen === 'online_entry') {
            this.renderScreen();
          }
          return;
        }
        if (this.screen === 'online_lobby') {
          this.renderScreen();
        }
      },
      onMessage: (msg) => this.handleServerMessage(msg),
    });

    const savedSession = this.network.getSavedSession();
    if (savedSession && (!urlRoom || urlRoom === savedSession.roomCode)) {
      this.pendingRoomAction = 'reconnecting';
      this.network.setSession(savedSession.roomCode, savedSession.sessionToken);
      this.network.send({
        type: 'reconnect_room',
        roomCode: savedSession.roomCode,
        sessionToken: savedSession.sessionToken,
      });
    }

    this.renderScreen();
  }

  private beginPendingRoomAction(
    action: 'creating' | 'joining' | 'matching' | 'reconnecting',
  ): void {
    this.pendingRoomAction = action;
    if (this.pendingRoomTimer !== null) {
      clearTimeout(this.pendingRoomTimer);
    }
    this.pendingRoomTimer = window.setTimeout(() => {
      this.pendingRoomTimer = null;
      if (this.pendingRoomAction !== 'none') {
        if (this.pendingRoomAction === 'matching') {
          this.stopMatchmaking();
        } else {
          this.clearPendingRoomAction(false);
        }
        this.showGlobalToast('连接超时，请稍后重试');
        if (this.screen === 'home' || this.screen === 'online_entry') {
          this.renderScreen();
        }
      }
    }, 12_000);
    if (this.screen === 'home' || this.screen === 'online_entry') {
      this.renderScreen();
    }
  }

  private clearPendingRoomAction(rerender = false): void {
    this.pendingRoomAction = 'none';
    this.matchmakingStatus = null;
    this.matchmakingCancelTarget = null;
    this.clearPendingRoomTimer();
    if (rerender && (this.screen === 'home' || this.screen === 'online_entry')) {
      this.renderScreen();
    }
  }

  private clearPendingRoomTimer(): void {
    if (this.pendingRoomTimer !== null) {
      clearTimeout(this.pendingRoomTimer);
      this.pendingRoomTimer = null;
    }
  }

  private requestMatchmaking(): void {
    if (this.pendingRoomAction !== 'none') return;
    sound.unlock();
    this.saveProfile();
    this.beginPendingRoomAction('matching');
    this.network.send({
      type: this.matchmakingMode === 'demon' ? 'join_demon_matchmaking' : 'join_matchmaking',
      playerName: this.myName.trim() || '玩家',
      styleId: this.myStyleId,
    });
  }

  private requestCancelMatchmaking(target: 'home' | 'online_entry'): void {
    if (this.matchmakingCancelTarget) return;
    this.matchmakingCancelTarget = target;
    if (this.netStatus === 'connected') {
      this.network.send({ type: 'cancel_matchmaking' });
    } else {
      this.stopMatchmaking();
    }
    this.renderScreen();
  }

  private stopMatchmaking(): void {
    const target = this.matchmakingCancelTarget;
    this.clearPendingRoomAction(false);
    this.network.disconnect(false);
    if (target === 'home') {
      setRoomCodeInUrl(null);
      this.screen = 'home';
    }
  }

  private requestCreateRoom(): void {
    if (this.pendingRoomAction !== 'none') return;
    sound.unlock();
    this.saveProfile();
    this.beginPendingRoomAction('creating');
    this.network.send({
      type: 'create_room',
      playerName: this.myName.trim() || '房主',
      styleId: this.myStyleId,
      boX: this.onlineBoX,
      mode: this.onlineCreateMode,
      sessionToken: this.network.getClientToken(),
    });
  }

  private requestJoinRoom(rawCode: string): void {
    if (this.pendingRoomAction !== 'none') return;
    const code = rawCode.trim().toUpperCase();
    if (code.length < 4) {
      this.showGlobalToast('请输入 4 位房间号');
      return;
    }
    sound.unlock();
    this.saveProfile();
    this.beginPendingRoomAction('joining');
    this.network.send({
      type: 'join_room',
      roomCode: code,
      playerName: this.myName.trim() || '玩家',
      styleId: this.myStyleId,
      sessionToken: this.network.getClientToken(),
      resumeToken: this.network.getResumeTokenForRoom(code),
    });
  }

  private showGlobalToast(text: string): void {
    this.globalToastText = text;
    if (this.globalToastTimer !== null) {
      clearTimeout(this.globalToastTimer);
    }
    if (this.domGlobalToast) {
      this.domGlobalToast.textContent = text;
      this.domGlobalToast.classList.add('show');
    }
    this.globalToastTimer = window.setTimeout(() => {
      this.globalToastText = '';
      this.domGlobalToast?.classList.remove('show');
    }, 2400);
  }

  private showArenaToast(text: string, isFoul = false, durationMs = 2400): void {
    this.arenaToastText = text;
    this.arenaToastFoul = isFoul;
    this.arenaToastUntil = performance.now() + durationMs;
    if (this.domArenaToast) {
      this.domArenaToast.textContent = text;
      this.domArenaToast.classList.toggle('foul', isFoul);
      this.domArenaToast.classList.add('visible');
    }
  }

  private saveProfile(): void {
    try {
      localStorage.setItem('tgs_player_name', this.myName);
      localStorage.setItem('tgs_player_style', this.myStyleId);
    } catch {
      // ignore
    }
  }

  private canControlCurrentTurn(): boolean {
    if (!this.game || this.game.phase !== 'playing' || this.sim || this.rpsRevealResult) {
      return false;
    }
    if (!this.isOnlineGame) return true;
    return this.game.currentTurnPlayerId === this.myPlayerId;
  }

  private clearRpsTimers(): void {
    if (this.rpsRevealTimer !== null) {
      clearTimeout(this.rpsRevealTimer);
      this.rpsRevealTimer = null;
    }
    if (this.rpsDrawTimer !== null) {
      clearTimeout(this.rpsDrawTimer);
      this.rpsDrawTimer = null;
    }
    this.rpsRevealResult = null;
    this.rpsDrawRevealRound = 0;
  }

  private startRpsWinReveal(result: RpsRoundResult): void {
    this.clearRpsTimers();
    this.rpsRevealResult = result;
    sound.playWin(false);
    this.rpsRevealTimer = window.setTimeout(() => {
      this.dismissRpsReveal();
    }, 1900);
  }

  private dismissRpsReveal(): void {
    if (!this.rpsRevealResult) return;
    if (this.rpsRevealTimer !== null) {
      clearTimeout(this.rpsRevealTimer);
      this.rpsRevealTimer = null;
    }
    const winnerId = this.rpsRevealResult.winnerId;
    this.rpsRevealResult = null;
    if (this.screen === 'game' && this.game) {
      const winner = this.game.players.find((p) => p.id === winnerId);
      if (winner) {
        this.showArenaToast(`${winner.name} 先弹开球 · 开局勿碰对方`, false, 2600);
      }
      this.renderScreen();
    }
  }

  private triggerRpsDrawReveal(round: number): void {
    if (this.rpsDrawTimer !== null) {
      clearTimeout(this.rpsDrawTimer);
      this.rpsDrawTimer = null;
    }
    this.rpsDrawRevealRound = round;
    sound.playRpsDraw();
    this.rpsDrawTimer = window.setTimeout(() => {
      this.rpsDrawTimer = null;
      if (this.screen === 'game' && this.game?.phase === 'rps') {
        this.renderScreen();
      }
    }, 1100);
  }

  private submitRpsChoice(choice: RpsChoice): void {
    if (
      !this.game ||
      this.game.mode !== 'snooker' ||
      this.game.phase !== 'rps' ||
      !this.game.rps
    ) {
      return;
    }
    sound.unlock();

    if (this.isOnlineGame) {
      if (!this.myPlayerId || this.game.rps.submittedPlayerIds.includes(this.myPlayerId)) {
        return;
      }
      sound.playRpsSelect();
      this.network.send({ type: 'rps_choice', choice });
      return;
    }

    const chooser = this.game.players.find(
      (p) => !this.game!.rps!.submittedPlayerIds.includes(p.id),
    );
    if (!chooser) return;

    const prevResultRound = this.game.rps.lastResult?.round ?? 0;
    this.game = resolveRpsChoice(this.game, chooser.id, choice);

    if (this.game.phase === 'playing' && this.game.rps?.lastResult?.winnerId) {
      this.setSmartDefaultAim();
      this.startRpsWinReveal(this.game.rps.lastResult);
    } else if (
      this.game.rps?.lastResult &&
      this.game.rps.lastResult.winnerId === null &&
      this.game.rps.lastResult.round > prevResultRound
    ) {
      this.triggerRpsDrawReveal(this.game.rps.lastResult.round);
    } else {
      sound.playRpsSelect();
    }
    this.renderScreen();
  }

  private runLocalRandomRps(): void {
    if (
      this.isOnlineGame ||
      !this.game ||
      this.game.mode !== 'snooker' ||
      this.game.phase !== 'rps' ||
      !this.game.rps ||
      this.game.rps.submittedPlayerIds.length > 0
    ) {
      return;
    }
    sound.unlock();
    const gestures: RpsChoice[] = ['rock', 'scissors', 'paper'];
    const c0 = gestures[Math.floor(Math.random() * 3)];
    let c1 = gestures[Math.floor(Math.random() * 3)];
    while (c1 === c0) {
      c1 = gestures[Math.floor(Math.random() * 3)];
    }
    let next = resolveRpsChoice(this.game, this.game.players[0].id, c0);
    next = resolveRpsChoice(next, this.game.players[1].id, c1);
    this.game = next;
    this.setSmartDefaultAim();
    if (this.game.rps?.lastResult?.winnerId) {
      this.startRpsWinReveal(this.game.rps.lastResult);
    }
    this.renderScreen();
  }

  private canControlDemonSetup(): boolean {
    if (
      !this.game ||
      this.game.mode !== 'demon' ||
      this.game.phase !== 'demon_setup' ||
      !this.game.demon ||
      this.sim
    ) {
      return false;
    }
    if (!this.isOnlineGame) return true;
    return this.game.demon.demonPlayerId === this.myPlayerId;
  }

  private canControlDemonRevive(): boolean {
    if (
      !this.game ||
      this.game.mode !== 'demon' ||
      this.game.phase !== 'demon_revive_place' ||
      !this.game.demon ||
      this.sim
    ) {
      return false;
    }
    if (!this.isOnlineGame) return true;
    return this.game.demon.demonPlayerId === this.myPlayerId;
  }

  private syncDemonPhaseState(): void {
    if (!this.game || this.game.mode !== 'demon' || !this.game.demon) return;
    if (this.game.phase === 'demon_setup') {
      this.demonSetupCaps = cloneCaps(this.game.caps);
      this.demonSetupDraggingCapId = null;
      this.demonSetupPointerId = null;
    } else if (this.game.phase === 'demon_revive_place') {
      this.demonReviveSpot = findDefaultDemonReviveSpot(
        this.game.caps,
        this.game.demon.demonPlayerId,
        this.game.physics,
      );
      this.demonRevivePointerId = null;
    }
  }

  private clearDemonReturnCountdown(): void {
    if (this.demonReturnTimer !== null) {
      clearInterval(this.demonReturnTimer);
      this.demonReturnTimer = null;
    }
    this.demonReturnSeconds = 0;
  }

  private startDemonReturnCountdown(): void {
    this.clearDemonReturnCountdown();
    this.demonReturnSeconds = 4;
    this.demonReturnTimer = window.setInterval(() => {
      this.demonReturnSeconds -= 1;
      const cdEl = this.root.querySelector('#demon-return-countdown');
      if (cdEl) {
        cdEl.textContent =
          this.demonReturnSeconds > 0
            ? `${this.demonReturnSeconds} 秒后自动返回房间…`
            : '正在返回房间…';
      }
      if (this.demonReturnSeconds <= 0) {
        this.clearDemonReturnCountdown();
        this.returnDemonToRoom();
      }
    }, 1000);
  }

  private returnDemonToRoom(): void {
    this.clearDemonReturnCountdown();
    this.cancelCharge();
    if (this.isOnlineGame) {
      this.network.send({ type: 'return_to_lobby' });
      return;
    }
    this.stopLoop();
    this.game = null;
    this.sim = null;
    this.activeModal = 'none';
    this.localMode = 'demon';
    this.screen = 'local_setup';
    this.renderScreen();
    this.showGlobalToast('已返回房间配置，可调整角色再来一局');
  }

  private getActiveCap(): CapState | undefined {
    if (!this.game) return undefined;
    const caps = this.sim ? this.sim.caps : this.game.caps;
    return caps.find(
      (c) => c.playerId === this.game!.currentTurnPlayerId && c.alive,
    );
  }

  private setSmartDefaultAim(): void {
    if (!this.game) return;
    const active = this.game.caps.find(
      (c) => c.playerId === this.game!.currentTurnPlayerId && c.alive,
    );
    if (!active) return;

    // Aim toward nearest alive opponent cap (in Demon mode: warriors aim at demon, demon aims at nearest warrior)
    let bestDist = Infinity;
    let bestAngle = -Math.PI / 2;
    const demonId = this.game.mode === 'demon' ? this.game.demon?.demonPlayerId : null;
    for (const other of this.game.caps) {
      if (!other.alive || other.playerId === active.playerId) continue;
      if (demonId && active.playerId !== demonId && other.playerId !== demonId) {
        continue;
      }
      const d = Math.hypot(other.x - active.x, other.y - active.y);
      if (d < bestDist) {
        bestDist = d;
        bestAngle = Math.atan2(other.y - active.y, other.x - active.x);
      }
    }
    this.aimAngle = bestAngle;
  }

  private renderEmojiBubblesHtml(): string {
    const now = performance.now();
    this.activeEmojis = this.activeEmojis.filter((b) => b.expiresAt > now);
    return this.activeEmojis
      .map(
        (b) => `
          <div class="emoji-bubble side-${b.side}" data-emoji-key="${b.key}">
            <span class="emoji-bubble-glyph">${b.emoji}</span>
            <span class="emoji-bubble-meta">${this.escapeHtml(b.playerName)} · ${this.escapeHtml(b.label)}</span>
          </div>
        `,
      )
      .join('');
  }

  private syncEmojiBubblesDom(): void {
    if (!this.domEmojiBubbles) return;
    this.domEmojiBubbles.innerHTML = this.renderEmojiBubblesHtml();
  }

  private pushEmojiBubble(playerId: string, emojiId: EmojiId): void {
    const def = EMOJI_REACTIONS.find((e) => e.id === emojiId);
    if (!def) return;

    const players = this.game?.players ?? this.room?.players ?? [];
    const idx = players.findIndex((p) => p.id === playerId);
    const player = idx >= 0 ? players[idx] : undefined;
    const side: 'left' | 'right' = idx === 1 ? 'right' : 'left';
    const key = ++this.emojiSeq;
    const expiresAt = performance.now() + 2500;

    this.activeEmojis = this.activeEmojis.filter((b) => b.playerId !== playerId);
    this.activeEmojis.push({
      key,
      playerId,
      playerName: player?.name ?? '玩家',
      emoji: def.emoji,
      label: def.label,
      side,
      expiresAt,
    });
    sound.playEmoji();
    this.syncEmojiBubblesDom();

    window.setTimeout(() => {
      const before = this.activeEmojis.length;
      this.activeEmojis = this.activeEmojis.filter((b) => b.key !== key);
      if (this.activeEmojis.length !== before) {
        this.syncEmojiBubblesDom();
      }
    }, 2550);
  }

  private sendEmojiReaction(emojiId: EmojiId): void {
    const now = performance.now();
    if (now - this.lastEmojiSentAt < 650) return;
    this.lastEmojiSentAt = now;
    sound.unlock();
    this.emojiPickerOpen = false;
    this.domEmojiTray?.classList.remove('open');

    if (this.isOnlineGame) {
      this.network.send({ type: 'send_emoji', emojiId });
      return;
    }

    if (this.game) {
      const senderId =
        this.game.phase === 'foul_decision' && this.game.pendingFoul
          ? this.game.pendingFoul.deciderPlayerId
          : this.game.currentTurnPlayerId;
      this.pushEmojiBubble(senderId, emojiId);
    }
  }

  // ==================== NETWORK HANDLERS ====================

  private handleServerMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case 'error': {
        const hadPending = this.pendingRoomAction !== 'none';
        if (this.pendingRoomAction === 'matching') {
          this.stopMatchmaking();
        } else {
          this.clearPendingRoomAction(false);
        }
        this.showGlobalToast(msg.message);
        if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'SESSION_EXPIRED') {
          this.network.setSession(null, null);
          this.network.clearLastRoomSession();
        }
        if (msg.code === 'KICKED') {
          this.clearShotAckTimer();
          this.cancelCharge();
          this.stopLoop();
          this.network.disconnect(true);
          this.room = null;
          this.myPlayerId = null;
          this.game = null;
          this.sim = null;
          this.isOnlineGame = false;
          this.activeModal = 'none';
          setRoomCodeInUrl(null);
          this.screen = 'home';
          this.renderScreen();
          break;
        }
        if (this.sim?.isPredicted) {
          // Roll back optimistic local prediction if the server rejected the shot
          this.clearShotAckTimer();
          this.sim = null;
          this.renderer?.clearEffects();
          if (this.screen === 'game') {
            this.renderScreen();
          }
          break;
        }
        if (hadPending && (this.screen === 'home' || this.screen === 'online_entry')) {
          this.renderScreen();
        }
        break;
      }

      case 'matchmaking_status':
        if (this.pendingRoomAction === 'matching') {
          this.clearPendingRoomTimer();
          this.matchmakingStatus = msg;
          this.renderScreen();
        }
        break;

      case 'matchmaking_cancelled':
        if (this.matchmakingCancelTarget) {
          this.stopMatchmaking();
          this.renderScreen();
        }
        break;

      case 'room_joined':
        this.clearPendingRoomAction(false);
        this.myPlayerId = msg.playerId;
        this.room = msg.room;
        this.network.setSession(msg.room.roomCode, msg.sessionToken);
        setRoomCodeInUrl(msg.room.roomCode);

        if (msg.room.status === 'playing' && msg.room.game) {
          this.enterOnlineGame(msg.room.game);
        } else {
          this.screen = 'online_lobby';
          this.renderScreen();
        }
        break;

      case 'room_updated':
        this.room = msg.room;
        if (msg.room.status === 'playing' && msg.room.game) {
          if (this.sim?.isPredicted && this.sim.waitingForAuthoritative) {
            this.clearShotAckTimer();
            this.sim = null;
          }
          if (this.screen !== 'game') {
            this.enterOnlineGame(msg.room.game);
          } else if (!this.sim) {
            const prevRound = this.game?.roundNumber;
            const prevRack = this.game?.rackNumber;
            const prevPhase = this.game?.phase;
            const prevTurn = this.game?.currentTurnPlayerId;
            const prevMsg = this.game?.lastOutcome?.message;
            const prevRpsResultRound = this.game?.rps?.lastResult?.round ?? 0;
            this.game = msg.room.game;
            this.remoteAim = null;
            this.syncDemonPhaseState();
            if (this.game.mode === 'snooker' && this.game.phase === 'rps') {
              if (prevPhase !== 'rps') {
                this.clearRpsTimers();
                this.renderer?.clearEffects();
                this.activeModal = 'none';
              }
              const lr = this.game.rps?.lastResult;
              if (
                lr &&
                lr.winnerId === null &&
                lr.round > prevRpsResultRound &&
                this.game.rps?.submittedPlayerIds.length === 0
              ) {
                this.triggerRpsDrawReveal(lr.round);
              }
            } else if (
              this.game.mode === 'snooker' &&
              prevPhase === 'rps' &&
              this.game.phase === 'playing' &&
              this.game.rps?.lastResult?.winnerId
            ) {
              this.renderer?.clearEffects();
              this.activeModal = 'none';
              this.setSmartDefaultAim();
              this.startRpsWinReveal(this.game.rps.lastResult);
            } else if (
              this.game.mode === 'snooker' &&
              this.game.phase === 'playing' &&
              (prevRound !== this.game.roundNumber || prevPhase === 'match_over')
            ) {
              this.clearRpsTimers();
              this.renderer?.clearEffects();
              this.activeModal = 'none';
              this.setSmartDefaultAim();
              const starter = this.game.players.find(
                (p) => p.id === this.game!.currentTurnPlayerId,
              );
              this.showArenaToast(
                `第 ${this.game.roundNumber} 局开始 · ${starter ? `${starter.name} 先弹` : `先到 ${this.game.targetPoints} 分赢`}`,
                false,
                2400,
              );
            } else if (
              prevPhase !== this.game.phase &&
              (this.game.phase === 'round_over' || this.game.phase === 'match_over')
            ) {
              this.clearRpsTimers();
              sound.playWin(this.game.phase === 'match_over');
              this.activeModal = 'round_result';
              if (this.game.mode === 'demon' && this.game.phase === 'match_over') {
                this.startDemonReturnCountdown();
              }
            } else {
              if (
                prevRack !== this.game.rackNumber ||
                prevPhase !== this.game.phase ||
                prevTurn !== this.game.currentTurnPlayerId
              ) {
                this.renderer?.clearEffects();
                this.setSmartDefaultAim();
              }
              const nextMsg = this.game.lastOutcome?.message;
              if (nextMsg && nextMsg !== prevMsg) {
                if (this.game.lastOutcome?.foul) sound.playFoul();
                this.showArenaToast(
                  nextMsg,
                  Boolean(this.game.lastOutcome?.foul),
                  2800,
                );
              }
            }
            this.renderScreen();
          }
        } else {
          const wasPlaying = this.screen === 'game';
          this.clearShotAckTimer();
          this.clearDemonReturnCountdown();
          this.clearRpsTimers();
          this.cancelCharge();
          this.stopLoop();
          this.sim = null;
          this.game = null;
          this.activeModal = 'none';
          this.screen = 'online_lobby';
          this.renderScreen();
          if (wasPlaying) {
            this.showGlobalToast('已自动返回房间，可调整角色再来一局');
          }
        }
        break;

      case 'aim_broadcast':
        if (this.isOnlineGame && !this.sim) {
          this.remoteAim = msg.aim;
        }
        break;

      case 'demon_setup_broadcast':
        if (
          this.isOnlineGame &&
          this.game?.mode === 'demon' &&
          this.game.phase === 'demon_setup' &&
          !this.canControlDemonSetup()
        ) {
          const posMap = new Map(msg.positions.map((p) => [p.playerId, p]));
          this.demonSetupCaps = this.demonSetupCaps.map((c) => {
            const p = posMap.get(c.playerId);
            return p ? { ...c, x: p.x, y: p.y } : c;
          });
        }
        break;

      case 'emoji_broadcast':
        if (this.isOnlineGame) {
          this.pushEmojiBubble(msg.reaction.playerId, msg.reaction.emojiId);
        }
        break;

      case 'shot_executed':
        if (!this.isOnlineGame || !this.game) return;
        this.clearShotAckTimer();
        if (this.rpsRevealResult) {
          this.clearRpsTimers();
          this.renderScreen();
        }
        if (
          this.sim &&
          this.sim.isPredicted &&
          this.sim.shooterId === msg.shooterId &&
          Math.abs(this.sim.shot.angle - msg.shot.angle) < 1e-6 &&
          Math.abs(this.sim.shot.power - msg.shot.power) < 1e-6 &&
          capsPositionsMatch(this.sim.initialCaps, msg.initialCaps)
        ) {
          // Seamless reconciliation: attach authoritative result to already-running local launch
          this.sim.authoritativeOutcome = msg.outcome;
          this.sim.authoritativeNextState = msg.nextState;
          this.sim.isPredicted = false;
          if (this.sim.waitingForAuthoritative) {
            this.sim.waitingForAuthoritative = false;
            this.finishShotSimulation();
          }
          break;
        }
        this.remoteAim = null;
        this.cancelCharge();
        this.startShotSimulation(
          msg.initialCaps,
          msg.shooterId,
          msg.shot,
          msg.outcome,
          msg.nextState,
          msg.hollowObstacleForCapId ?? null,
          msg.ghostCapId ?? null,
          false,
        );
        break;
    }
  }

  private enterOnlineGame(gameState: GameState): void {
    this.clearShotAckTimer();
    this.clearDemonReturnCountdown();
    this.clearRpsTimers();
    this.isOnlineGame = true;
    this.game = gameState;
    this.sim = null;
    this.remoteAim = null;
    this.emojiPickerOpen = false;
    this.activeEmojis = [];
    this.syncDemonPhaseState();
    this.activeModal =
      gameState.phase === 'round_over' || gameState.phase === 'match_over'
        ? 'round_result'
        : 'none';
    this.screen = 'game';
    this.setSmartDefaultAim();
    this.renderScreen();
    if (gameState.mode === 'demon') {
      if (gameState.phase === 'demon_setup') {
        const demonName =
          gameState.players.find((p) => p.id === gameState.demon?.demonPlayerId)?.name ??
          '魔王';
        this.showArenaToast(`魔王模式开始 · 请 ${demonName} 在底线摆放 4 枚棋子`, false, 2600);
      } else if (gameState.phase === 'match_over') {
        this.startDemonReturnCountdown();
      } else {
        this.showArenaToast(
          `魔王模式 · 第 ${gameState.demon?.bigRound ?? 1} 大回合`,
          false,
          2200,
        );
      }
    } else if (gameState.phase !== 'rps') {
      this.showArenaToast(
        `第 ${gameState.roundNumber} 局 · 先到 ${gameState.targetPoints} 分赢`,
        false,
        2200,
      );
    }
  }

  // ==================== LOCAL GAME ACTIONS ====================

  private setLocalDemonIndex(idx: number): void {
    if (idx < 0 || idx > 3 || idx === this.localDemonIndex) return;
    const oldDemon = this.localDemonIndex;
    this.localDemonIndex = idx;
    const nextWarriors = this.localWarriorOrderIndices.filter((i) => i !== idx);
    nextWarriors.unshift(oldDemon);
    this.localWarriorOrderIndices = nextWarriors.slice(0, 3) as [number, number, number];
  }

  private randomizeLocalDemonRoles(): void {
    const indices = [0, 1, 2, 3];
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    this.localDemonIndex = indices[0];
    this.localWarriorOrderIndices = [indices[1], indices[2], indices[3]];
  }

  private startLocalMatch(rematchStarterId?: string): void {
    this.clearDemonReturnCountdown();
    this.clearRpsTimers();
    this.isOnlineGame = false;
    this.room = null;
    this.myPlayerId = null;
    this.emojiPickerOpen = false;
    this.activeEmojis = [];
    setRoomCodeInUrl(null);

    if (this.localMode === 'demon') {
      const players: PlayerInfo[] = this.localPlayersConfig
        .slice(0, 4)
        .map((cfg, idx) => ({
          id: `local_p${idx + 1}`,
          name: cfg.name.trim() || `玩家${idx + 1}`,
          styleId: cfg.styleId,
          wins: 0,
          score: 0,
        }));
      const demonId = players[this.localDemonIndex].id;
      const warriorOrder = this.localWarriorOrderIndices.map(
        (idx) => players[idx].id,
      ) as [string, string, string];
      this.game = createDemonMatchState(
        players,
        demonId,
        warriorOrder,
        this.physicsConfig,
      );
      this.syncDemonPhaseState();
      this.sim = null;
      this.activeModal = 'none';
      this.screen = 'game';
      this.setSmartDefaultAim();
      this.renderScreen();
      const demonName = players[this.localDemonIndex].name;
      this.showArenaToast(
        `魔王模式 · 请 ${demonName} 在底线摆放 4 枚棋子`,
        false,
        2600,
      );
      return;
    }

    const players: PlayerInfo[] = this.localPlayersConfig
      .slice(0, 2)
      .map((cfg, idx) => ({
        id: `local_p${idx + 1}`,
        name: cfg.name.trim() || `玩家${idx + 1}`,
        styleId: cfg.styleId,
        wins: 0,
        score: 0,
      }));

    this.game = createMatchState(players, this.localBoX, this.physicsConfig, rematchStarterId);
    this.sim = null;
    this.activeModal = 'none';
    this.screen = 'game';
    this.setSmartDefaultAim();
    this.renderScreen();
  }

  private applyDemonSetupPreset(preset: DemonSetupPreset): void {
    if (!this.canControlDemonSetup() || !this.game?.demon) return;
    this.demonSetupCaps = getDemonSetupPreset(
      preset,
      this.game.demon.demonPlayerId,
      this.game.demon.warriorOrder,
      this.game.physics,
    );
    this.broadcastDemonSetupPreview(true);
    this.updateDemonSetupDeckUI();
  }

  private broadcastDemonSetupPreview(force = false): void {
    if (!this.isOnlineGame || !this.canControlDemonSetup()) return;
    const now = performance.now();
    if (!force && now - this.lastSetupPreviewSendAt < 80) return;
    this.lastSetupPreviewSendAt = now;
    const positions: CapPlacement[] = this.demonSetupCaps.map((c) => ({
      playerId: c.playerId,
      x: c.x,
      y: c.y,
    }));
    if (force) {
      this.network.send({ type: 'demon_setup_preview', positions });
    } else {
      this.network.sendVolatile({ type: 'demon_setup_preview', positions });
    }
  }

  private submitDemonSetupConfirm(): void {
    if (!this.canControlDemonSetup() || !this.game?.demon) return;
    sound.unlock();
    const positions: CapPlacement[] = this.demonSetupCaps.map((c) => ({
      playerId: c.playerId,
      x: c.x,
      y: c.y,
    }));
    const check = validateDemonSetup(
      positions,
      this.game.players.map((p) => p.id),
      this.game.physics,
    );
    if (!check.valid) {
      this.showArenaToast(check.reason || '摆位不符合规则', true, 2400);
      return;
    }

    if (this.isOnlineGame) {
      this.network.send({ type: 'confirm_demon_setup', positions });
      return;
    }

    this.game = confirmDemonSetup(this.game, this.game.demon.demonPlayerId, positions);
    this.setSmartDefaultAim();
    if (this.game.lastOutcome?.message) {
      this.showArenaToast(this.game.lastOutcome.message, false, 2600);
    }
    this.renderScreen();
  }

  private submitDemonReviveConfirm(): void {
    if (!this.canControlDemonRevive() || !this.game?.demon) return;
    sound.unlock();
    const { x, y } = this.demonReviveSpot;
    const check = validateDemonReviveSpot(
      this.game.caps,
      this.game.demon.demonPlayerId,
      x,
      y,
      this.game.physics,
    );
    if (!check.valid) {
      this.showArenaToast(check.reason || '落点位置无效', true, 2200);
      return;
    }

    if (this.isOnlineGame) {
      this.network.send({ type: 'confirm_demon_revive', x, y });
      return;
    }

    this.game = confirmDemonReviveSpot(this.game, this.game.demon.demonPlayerId, x, y);
    this.setSmartDefaultAim();
    if (this.game.lastOutcome?.message) {
      this.showArenaToast(this.game.lastOutcome.message, false, 2600);
    }
    this.renderScreen();
  }

  private submitFoulDecision(decision: FoulDecision): void {
    if (!this.game || this.game.phase !== 'foul_decision' || !this.game.pendingFoul) {
      return;
    }
    sound.unlock();
    if (this.isOnlineGame) {
      if (this.game.pendingFoul.deciderPlayerId !== this.myPlayerId) return;
      this.network.send({ type: 'foul_decision', decision });
      return;
    }

    this.game = resolveFoulDecision(
      this.game,
      this.game.pendingFoul.deciderPlayerId,
      decision,
    );
    this.setSmartDefaultAim();
    if (this.game.lastOutcome?.message) {
      this.showArenaToast(this.game.lastOutcome.message, false, 2600);
    }
    this.renderScreen();
  }

  private submitResnookerForfeit(): void {
    if (!this.game || this.game.phase !== 'playing' || !this.game.inResnooker) {
      return;
    }
    sound.unlock();
    if (this.isOnlineGame) {
      if (this.game.currentTurnPlayerId !== this.myPlayerId) return;
      this.network.send({ type: 'forfeit_resnooker' });
      return;
    }

    this.game = resolveResnookerForfeit(this.game, this.game.currentTurnPlayerId);
    if (this.game.phase === 'round_over' || this.game.phase === 'match_over') {
      sound.playWin(this.game.phase === 'match_over');
      this.activeModal = 'round_result';
    } else {
      sound.playFoul();
      this.renderer?.clearEffects();
      this.setSmartDefaultAim();
      if (this.game.lastOutcome?.message) {
        this.showArenaToast(this.game.lastOutcome.message, true, 2800);
      }
    }
    this.renderScreen();
  }

  private clearShotAckTimer(): void {
    if (this.shotAckTimer !== null) {
      clearTimeout(this.shotAckTimer);
      this.shotAckTimer = null;
    }
  }

  private armShotAckWatchdog(): void {
    this.clearShotAckTimer();
    this.shotAckTimer = window.setTimeout(() => {
      this.shotAckTimer = null;
      if (this.isOnlineGame && this.sim?.isPredicted) {
        this.network.probeConnection(3000);
      }
    }, 2200);
  }

  private executeShot(rawShot: ShotInput): void {
    if (!this.game || this.sim || this.game.phase !== 'playing') return;
    const shooterId = this.game.currentTurnPlayerId;
    const shot = normalizeShotInput(rawShot);
    const initialCaps = cloneCaps(this.game.caps);
    const hollowObstacleForCapId =
      this.game.mode === 'demon'
        ? (this.game.demon?.warriorRevivePlayerId ?? null)
        : null;
    const ghostCapId = getDemonGhostCapId(this.game);

    if (this.isOnlineGame) {
      // Send immediately to server AND start deterministic client-side prediction at 0ms
      // so mobile players feel zero RTT delay after releasing the charge gauge.
      this.network.send({ type: 'shoot', shot });
      this.startShotSimulation(
        initialCaps,
        shooterId,
        shot,
        undefined,
        undefined,
        hollowObstacleForCapId,
        ghostCapId,
        true,
      );
      this.armShotAckWatchdog();
      return;
    }

    const applied =
      this.game.mode === 'demon'
        ? resolveDemonShot(this.game, shooterId, shot)
        : resolveSnookerShot(this.game, shooterId, shot);
    this.startShotSimulation(
      initialCaps,
      shooterId,
      shot,
      applied.outcome,
      applied.nextState,
      hollowObstacleForCapId,
      ghostCapId,
      false,
    );
  }

  private startShotSimulation(
    initialCaps: CapState[],
    shooterId: string,
    shot: ShotInput,
    outcome?: ShotOutcomeSummary,
    nextState?: GameState,
    hollowObstacleForCapId: string | null = null,
    ghostCapId: string | null = null,
    isPredicted = false,
  ): void {
    const frozenInitial = cloneCaps(initialCaps);
    const caps = cloneCaps(initialCaps);
    applyLaunchImpulse(caps, shooterId, shot, this.game!.physics);
    sound.playFlick(shot.power);

    this.sim = {
      caps,
      initialCaps: frozenInitial,
      shooterId,
      shot,
      elapsed: 0,
      accumulator: 0,
      stepState:
        hollowObstacleForCapId || ghostCapId
          ? { hollowObstacleForCapId, ghostCapId }
          : undefined,
      isPredicted,
      waitingForAuthoritative: false,
      authoritativeOutcome: outcome,
      authoritativeNextState: nextState,
    };

    if (this.domFireBtn) {
      this.domFireBtn.disabled = true;
    }
    this.domDialCluster?.classList.add('disabled');
    this.updateDynamicDeckUI();
  }

  private finishShotSimulation(): void {
    if (!this.sim || !this.game) return;
    this.clearShotAckTimer();
    const { authoritativeNextState, authoritativeOutcome } = this.sim;
    this.sim = null;

    if (authoritativeNextState) {
      this.game = authoritativeNextState;
    }

    this.syncDemonPhaseState();

    if (authoritativeOutcome) {
      if (authoritativeOutcome.matchWinnerId) {
        sound.playWin(true);
        this.activeModal = 'round_result';
        if (this.game.mode === 'demon' && this.game.phase === 'match_over') {
          this.startDemonReturnCountdown();
        }
      } else if (authoritativeOutcome.roundWinnerId) {
        sound.playWin(false);
        this.activeModal = 'round_result';
      } else if (authoritativeOutcome.foul) {
        sound.playFoul();
        this.showArenaToast(authoritativeOutcome.message, true, 3200);
      } else if (
        authoritativeOutcome.pointsAwarded >= KNOCKOFF_POINTS ||
        (this.game.mode === 'demon' && authoritativeOutcome.eliminatedIds.length > 0)
      ) {
        sound.playWin(false);
        this.showArenaToast(authoritativeOutcome.message, false, 3000);
      } else {
        this.showArenaToast(authoritativeOutcome.message, false, 2400);
      }
    }

    this.setSmartDefaultAim();
    this.renderScreen();
  }

  // ==================== CHARGE & AIM LOGIC ====================

  /**
   * Unified oscillating power selector across all modes:
   * Sweeps continuously between min and max; accelerates in the upper power range
   * so high-power shots have a shorter, skill-based release window.
   */
  private computeChargePower(nowMs: number): number {
    const cycle = Math.max(400, this.game?.physics.chargeCycleMs ?? DEFAULT_PHYSICS_CONFIG.chargeCycleMs);
    const elapsed = Math.max(0, nowMs - this.chargeStartMs);
    return computeOscillatingChargePower(elapsed, cycle);
  }

  private beginCharge(pointerId: number): void {
    if (!this.canControlCurrentTurn()) return;
    sound.unlock();
    if (this.isOnlineGame) {
      this.network.warmUpIfIdle(6000);
    }
    this.isCharging = true;
    this.chargePointerId = pointerId;
    this.chargeStartMs = performance.now();
    this.chargePower = 0.05;
    this.cancelHover = false;
    this.domDialCluster?.classList.add('charging');
    this.domFireBtn?.classList.add('charging');
    this.domCancelPill?.classList.add('visible');
    this.domCancelPill?.classList.remove('over');
    this.updateDynamicDeckUI();
    this.broadcastAimIfNeeded(true);
  }

  private releaseCharge(cancelled = false): void {
    if (!this.isCharging) return;
    const power = this.computeChargePower(performance.now());
    const angle = this.aimAngle;
    this.cancelCharge();
    if (cancelled) {
      this.broadcastAimIfNeeded(true);
      return;
    }
    if (this.canControlCurrentTurn()) {
      this.executeShot({ angle, power });
    }
  }

  private cancelCharge(): void {
    this.isCharging = false;
    this.chargePointerId = null;
    this.chargePower = 0;
    this.cancelHover = false;
    this.domDialCluster?.classList.remove('charging');
    this.domFireBtn?.classList.remove('charging');
    this.domCancelPill?.classList.remove('visible', 'over');
    this.updateDynamicDeckUI();
  }

  private broadcastAimIfNeeded(force = false): void {
    if (!this.isOnlineGame || !this.canControlCurrentTurn()) return;
    const now = performance.now();
    if (!force && now - this.lastAimSendAt < 90) return;

    const angle = Math.round(this.aimAngle * 10000) / 10000;
    const charging = this.isCharging;
    const power = charging ? Math.round(this.chargePower * 1000) / 1000 : 0;
    const key = `${angle}|${charging ? 1 : 0}|${power}`;
    if (!force && key === this.lastSentAimKey) return;

    this.lastAimSendAt = now;
    this.lastSentAimKey = key;
    this.network.sendVolatile({
      type: 'aim_update',
      angle,
      charging,
      power,
    });
  }

  private updateDynamicDeckUI(): void {
    const canControl = this.canControlCurrentTurn();
    this.domDialCluster?.classList.toggle('charging', this.isCharging);
    this.domDialCluster?.classList.toggle('disabled', !canControl && !this.isCharging);

    if (this.domFanFill) {
      if (this.isCharging && this.chargePower > 0.005) {
        this.domFanFill.setAttribute('d', buildFanSectorPath(0, this.chargePower));
      } else {
        this.domFanFill.setAttribute('d', '');
      }
    }

    if (this.domFanNeedle && this.domFanNeedleShadow) {
      if (this.isCharging && this.chargePower > 0.005) {
        const pt = buildFanNeedleLine(this.chargePower);
        const x1 = pt.x1.toFixed(2);
        const y1 = pt.y1.toFixed(2);
        const x2 = pt.x2.toFixed(2);
        const y2 = pt.y2.toFixed(2);
        this.domFanNeedle.setAttribute('x1', x1);
        this.domFanNeedle.setAttribute('y1', y1);
        this.domFanNeedle.setAttribute('x2', x2);
        this.domFanNeedle.setAttribute('y2', y2);
        this.domFanNeedleShadow.setAttribute('x1', x1);
        this.domFanNeedleShadow.setAttribute('y1', y1);
        this.domFanNeedleShadow.setAttribute('x2', x2);
        this.domFanNeedleShadow.setAttribute('y2', y2);
      }
    }

    if (this.domFanBadge) {
      this.domFanBadge.classList.toggle('visible', this.isCharging);
      this.domFanBadge.classList.remove('zone-low', 'zone-mid', 'zone-high', 'zone-cancel');
      if (this.isCharging) {
        if (this.cancelHover) {
          this.domFanBadge.textContent = '松手取消';
          this.domFanBadge.classList.add('zone-cancel');
        } else {
          const pct = Math.round(this.chargePower * 100);
          this.domFanBadge.textContent = `${pct}%`;
          this.domFanBadge.classList.add(
            this.chargePower > 0.75
              ? 'zone-high'
              : this.chargePower > 0.45
                ? 'zone-mid'
                : 'zone-low',
          );
        }
      }
    }

    if (this.domCancelPill) {
      this.domCancelPill.classList.toggle('over', this.cancelHover);
    }
    if (this.domAngleReadout) {
      const deg = ((Math.round((this.aimAngle * 180) / Math.PI) % 360) + 360) % 360;
      this.domAngleReadout.textContent = `${deg}°`;
    }
    if (this.domTurnHint) {
      if (this.isCharging) {
        this.domTurnHint.textContent = this.cancelHover
          ? '松手将取消本次发射'
          : '力度来回摆动 · 高力区更快';
      } else if (canControl) {
        this.domTurnHint.textContent = '拖白点瞄准 · 长按右侧蓄力';
      } else if (this.sim?.waitingForAuthoritative) {
        this.domTurnHint.textContent = '正在同步结果…';
      } else if (this.sim) {
        this.domTurnHint.textContent = '等待盖子停稳';
      } else {
        this.domTurnHint.textContent = '观战中';
      }
    }
    if (this.domFireMain && this.domFireSub) {
      if (this.isCharging) {
        this.domFireMain.textContent = this.cancelHover ? '取消' : '松开';
        this.domFireSub.textContent = this.cancelHover ? '松手取消' : '立即发射';
      } else if (canControl) {
        this.domFireMain.textContent = '长按';
        this.domFireSub.textContent = '蓄力发射';
      } else if (this.sim?.waitingForAuthoritative) {
        this.domFireMain.textContent = '同步中';
        this.domFireSub.textContent = '请稍候';
      } else if (this.sim) {
        this.domFireMain.textContent = '滑行中';
        this.domFireSub.textContent = '请稍候';
      } else {
        this.domFireMain.textContent = '等待';
        this.domFireSub.textContent = '对手回合';
      }
    }
  }

  private updateDemonSetupDeckUI(): void {
    if (!this.game || this.game.mode !== 'demon') return;
    const statusEl = this.root.querySelector<HTMLElement>('#demon-setup-status');
    const confirmBtn = this.root.querySelector<HTMLButtonElement>('#btn-confirm-demon-setup');
    const check = validateDemonSetup(
      this.demonSetupCaps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
      this.game.players.map((p) => p.id),
      this.game.physics,
    );
    if (statusEl) {
      statusEl.className = `demon-setup-status ${check.valid ? 'ok' : 'err'}`;
      statusEl.textContent = check.valid
        ? '阵型已连成整体且贴近底线，可以确认开局'
        : check.reason || '摆位不符合规则';
    }
    if (confirmBtn) {
      confirmBtn.disabled = !check.valid;
    }
  }

  private updateDemonReviveDeckUI(): void {
    if (!this.game || this.game.mode !== 'demon' || !this.game.demon) return;
    const statusEl = this.root.querySelector<HTMLElement>('#demon-revive-status');
    const confirmBtn = this.root.querySelector<HTMLButtonElement>('#btn-confirm-demon-revive');
    const check = validateDemonReviveSpot(
      this.game.caps,
      this.game.demon.demonPlayerId,
      this.demonReviveSpot.x,
      this.demonReviveSpot.y,
      this.game.physics,
    );
    if (statusEl) {
      statusEl.className = `demon-setup-status ${check.valid ? 'ok' : 'err'}`;
      statusEl.textContent = check.valid
        ? `落点 (${Math.round(this.demonReviveSpot.x)}, ${Math.round(this.demonReviveSpot.y)}) 可用 · 确认后立即弹射`
        : check.reason || '落点位置无效';
    }
    if (confirmBtn) {
      confirmBtn.disabled = !check.valid;
    }
  }

  // ==================== RENDER LOOP ====================

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  private startLoop(): void {
    this.stopLoop();
    this.lastFrameMs = performance.now();

    const tick = (nowMs: number) => {
      if (this.screen !== 'game' || !this.game || !this.renderer) {
        this.rafId = null;
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000));
      this.lastFrameMs = nowMs;

      if (this.isCharging) {
        this.chargePower = this.computeChargePower(nowMs);
        this.broadcastAimIfNeeded(false);
        this.updateDynamicDeckUI();
      }

      if (this.arenaToastUntil > 0 && nowMs > this.arenaToastUntil) {
        this.arenaToastUntil = 0;
        this.domArenaToast?.classList.remove('visible');
      }

      if (this.sim && !this.sim.waitingForAuthoritative) {
        this.sim.accumulator += dt;
        let finished = false;
        const playerMap = new Map(this.game.players.map((p) => [p.id, p]));

        while (this.sim.accumulator >= FIXED_DT) {
          this.sim.accumulator -= FIXED_DT;
          const events = stepPhysics(
            this.sim.caps,
            FIXED_DT,
            this.game.physics,
            this.sim.elapsed,
            this.sim.stepState,
          );
          this.sim.elapsed += FIXED_DT;

          for (const ev of events) {
            if (ev.type === 'cap_hit') {
              sound.playCapHit(ev.intensity);
              this.renderer.spawnImpact(ev.x, ev.y, ev.intensity, '#ffffff');
            } else if (ev.type === 'wall_hit') {
              sound.playWallHit(ev.intensity);
            } else if (ev.type === 'obstacle_hit') {
              sound.playObstacleHit(ev.intensity);
              this.renderer.spawnImpact(ev.x, ev.y, ev.intensity * 0.7, '#e2e8f0');
            } else if (ev.type === 'obstacle_solidify') {
              sound.playObstacleHit(0.5);
              this.renderer.spawnImpact(ev.x, ev.y, 0.9, '#3b82f6');
            } else if (ev.type === 'cap_fall') {
              sound.playFall();
              const cap = this.sim.caps.find((c) => c.playerId === ev.capId);
              if (cap) {
                this.renderer.spawnFall(cap, playerMap.get(cap.playerId), ev.vx, ev.vy);
              }
            }
          }

          if (
            (this.sim.elapsed > 0.04 &&
              areAllCapsStopped(this.sim.caps, this.game.physics)) ||
            this.sim.elapsed >= MAX_SIM_TIME
          ) {
            finished = true;
            break;
          }
        }

        if (finished) {
          if (this.sim.isPredicted && !this.sim.authoritativeNextState) {
            // Very fast tap landed before server reply arrived: hold resting state
            // smoothly until `shot_executed` reconciles.
            this.sim.waitingForAuthoritative = true;
            this.updateDynamicDeckUI();
          } else {
            this.finishShotSimulation();
            return;
          }
        }
      }

      this.renderer.updateEffects(dt);

      const isDemonSetup =
        this.game.mode === 'demon' && this.game.phase === 'demon_setup' && !this.sim;
      const isDemonRevivePlace =
        this.game.mode === 'demon' &&
        this.game.phase === 'demon_revive_place' &&
        !this.sim;

      const capsToRender = this.sim
        ? this.sim.caps
        : isDemonSetup
          ? this.demonSetupCaps
          : this.game.caps;
      const canControl = this.canControlCurrentTurn();

      const obstacleHollow = this.sim
        ? Boolean(this.sim.stepState?.hollowObstacleForCapId)
        : Boolean(this.game.mode === 'demon' && this.game.demon?.warriorRevivePlayerId);
      const ghostCapId = this.sim
        ? (this.sim.stepState?.ghostCapId ?? null)
        : getDemonGhostCapId(this.game);

      let demonSetupRender:
        | {
            active: boolean;
            draggingCapId: string | null;
            valid: boolean;
            edges: Array<[string, string]>;
          }
        | undefined;
      if (isDemonSetup) {
        const validation = validateDemonSetup(
          this.demonSetupCaps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
          this.game.players.map((p) => p.id),
          this.game.physics,
        );
        demonSetupRender = {
          active: true,
          draggingCapId: this.demonSetupDraggingCapId,
          valid: validation.valid,
          edges: validation.edges,
        };
      }

      let demonReviveRender:
        | {
            active: boolean;
            x: number;
            y: number;
            valid: boolean;
            styleId: string;
          }
        | undefined;
      if (isDemonRevivePlace && this.game.demon && this.canControlDemonRevive()) {
        const demonPlayer = this.game.players.find(
          (p) => p.id === this.game!.demon!.demonPlayerId,
        );
        const spotCheck = validateDemonReviveSpot(
          this.game.caps,
          this.game.demon.demonPlayerId,
          this.demonReviveSpot.x,
          this.demonReviveSpot.y,
          this.game.physics,
        );
        demonReviveRender = {
          active: true,
          x: this.demonReviveSpot.x,
          y: this.demonReviveSpot.y,
          valid: spotCheck.valid,
          styleId: demonPlayer?.styleId ?? CAP_STYLES[0].id,
        };
      }

      this.renderer.render(
        {
          mode: this.game.mode,
          demon: this.game.demon,
          obstacleHollow,
          ghostCapId,
          demonSetup: demonSetupRender,
          demonRevivePreview: demonReviveRender,
          caps: capsToRender,
          players: this.game.players,
          currentTurnPlayerId: this.game.currentTurnPlayerId,
          shotsRemaining: this.game.shotsRemaining,
          physics: this.game.physics,
          aimAngle: this.aimAngle,
          draggingHandle: this.canvasAimMode !== 'none',
          charging: this.isCharging && !this.cancelHover,
          chargePower: this.cancelHover ? 0 : this.chargePower,
          canControl,
          isSimulating: Boolean(this.sim),
          remoteAim: this.remoteAim,
        },
        nowMs,
      );

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  // ==================== RENDERING SCREENS ====================

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private getStyleById(styleId: string) {
    return CAP_STYLES.find((s) => s.id === styleId) ?? CAP_STYLES[0];
  }

  private renderScreen(): void {
    if (this.screen !== 'game') {
      this.stopLoop();
      this.renderer = null;
    }

    let content = '';
    if (this.screen === 'home') content = this.renderHomeHtml();
    else if (this.screen === 'local_setup') content = this.renderLocalSetupHtml();
    else if (this.screen === 'online_entry') content = this.renderOnlineEntryHtml();
    else if (this.screen === 'online_lobby') content = this.renderOnlineLobbyHtml();
    else if (this.screen === 'game') content = this.renderGameHtml();

    const modalHtml = this.renderModalHtml();

    this.root.innerHTML = `
      <div class="phone-shell">
        ${content}
        ${modalHtml}
        <div class="global-toast ${this.globalToastText ? 'show' : ''}" id="global-toast">${this.escapeHtml(this.globalToastText)}</div>
      </div>
    `;

    this.domGlobalToast = this.root.querySelector('#global-toast');
    this.bindCommonModalEvents();

    if (this.screen === 'home') this.bindHomeEvents();
    else if (this.screen === 'local_setup') this.bindLocalSetupEvents();
    else if (this.screen === 'online_entry') this.bindOnlineEntryEvents();
    else if (this.screen === 'online_lobby') this.bindOnlineLobbyEvents();
    else if (this.screen === 'game') this.bindGameEvents();
  }

  private renderHomeHtml(): string {
    const wechatTip = isWeChatBrowser()
      ? `<div class="wechat-note">微信内建房可直接复制链接或长按海报邀请好友</div>`
      : '';

    return `
      <div class="screen home-screen">
        <div class="top-nav">
          <button class="icon-btn" id="btn-home-sound" title="开关音效">
            ${sound.isMuted() ? icons.soundOff() : icons.soundOn()}
          </button>
          <button class="icon-btn" id="btn-open-rules">
            ${icons.book()}<span>规则</span>
          </button>
        </div>

        <div class="home-hero">
          ${renderTableIllustration()}
          <h1 class="home-title">弹盖模拟器</h1>
          <div class="home-en">TANGAI SIMULATOR</div>
          <div class="home-mode-tag">1v1 斯诺克 · 4人 魔王模式</div>
        </div>

        <div class="home-actions">
          ${wechatTip}
          <button class="btn btn-primary btn-full" id="btn-go-local">
            ${icons.users()}<span>单机同屏游玩</span>
          </button>
          <button class="btn btn-blue btn-full" id="btn-go-online">
            ${icons.wifi()}<span>联机对战</span>
          </button>

          <div class="home-quick-join">
            <input
              id="home-room-code"
              class="text-input code-input"
              type="text"
              inputmode="numeric"
              maxlength="6"
              placeholder="输入房间号"
              value="${this.escapeHtml(this.joinCodeInput)}"
            />
            <button class="btn btn-ghost btn-sm" id="btn-home-quick-join" style="height:42px;padding:0 18px;" ${this.pendingRoomAction !== 'none' ? 'disabled' : ''}>${this.pendingRoomAction === 'joining' ? '加入中…' : '加入'}</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderLocalSetupHtml(): string {
    const isDemon = this.localMode === 'demon';
    const boPills = BO_OPTIONS.map(
      (bo) =>
        `<button class="pill-btn ${this.localBoX === bo ? 'active' : ''}" data-bo="${bo}">BO${bo}</button>`,
    ).join('');

    let playerRows = '';
    if (!isDemon) {
      playerRows = this.localPlayersConfig
        .slice(0, 2)
        .map((p, idx) => {
          const style = this.getStyleById(p.styleId);
          return `
            <div class="player-row">
              <button
                class="cap-token"
                data-cycle-style="${idx}"
                title="切换瓶盖颜色"
                style="background:${style.primary};border-color:${style.rim};"
              ></button>
              <input
                class="player-name-input"
                data-player-name="${idx}"
                maxlength="10"
                value="${this.escapeHtml(p.name)}"
                placeholder="玩家${idx + 1}"
              />
            </div>
          `;
        })
        .join('');
    } else {
      // Ordered display: Demon first, then Warrior 1, Warrior 2, Warrior 3
      const orderedIndices = [this.localDemonIndex, ...this.localWarriorOrderIndices];
      playerRows = orderedIndices
        .map((idx, pos) => {
          const p = this.localPlayersConfig[idx];
          const style = this.getStyleById(p.styleId);
          const isDemonRow = pos === 0;
          const warriorSlot = pos - 1; // 0, 1, 2
          return `
            <div class="player-row">
              <button
                class="cap-token"
                data-cycle-style="${idx}"
                title="切换瓶盖颜色"
                style="background:${style.primary};border-color:${style.rim};"
              ></button>
              <input
                class="player-name-input"
                data-player-name="${idx}"
                maxlength="10"
                value="${this.escapeHtml(p.name)}"
                placeholder="玩家${idx + 1}"
              />
              <span class="badge ${isDemonRow ? 'badge-demon' : 'badge-warrior'}">
                ${isDemonRow ? '魔王' : `勇士${warriorSlot + 1}`}
              </span>
              ${
                isDemonRow
                  ? ''
                  : `
                    <button class="role-mini-btn make-demon" data-local-set-demon="${idx}" title="设为魔王">魔</button>
                    <button class="role-mini-btn" data-local-move-warrior="${warriorSlot}" data-dir="-1" ${warriorSlot === 0 ? 'disabled' : ''} title="顺位上移">↑</button>
                    <button class="role-mini-btn" data-local-move-warrior="${warriorSlot}" data-dir="1" ${warriorSlot === 2 ? 'disabled' : ''} title="顺位下移">↓</button>
                  `
              }
            </div>
          `;
        })
        .join('');
    }

    return `
      <div class="screen">
        <div class="top-nav">
          <button class="icon-btn" id="btn-back-home">${icons.back()}<span>返回</span></button>
          <div class="nav-title">${isDemon ? '单机 魔王模式' : '单机 1v1 对局'}</div>
          <button class="icon-btn" id="btn-open-rules">${icons.book()}</button>
        </div>

        <div class="card">
          <div class="card-title"><span>选择玩法</span></div>
          <div class="mode-switch-row">
            <button class="mode-card-btn ${!isDemon ? 'active' : ''}" data-local-mode="snooker">
              <span class="mode-card-title">1v1 斯诺克</span>
              <span class="mode-card-desc">2人 · 斯诺克计分先到21</span>
            </button>
            <button class="mode-card-btn ${isDemon ? 'active demon-active' : ''}" data-local-mode="demon">
              <span class="mode-card-title">4人 魔王模式</span>
              <span class="mode-card-desc">1魔王(2命) vs 3勇士</span>
            </button>
          </div>
        </div>

        ${
          !isDemon
            ? `
              <div class="card">
                <div class="card-title">
                  <span>赛制局数</span>
                  <span class="meta">每小局先到 ${TARGET_POINTS} 分 · 先胜 ${Math.floor(this.localBoX / 2) + 1} 局</span>
                </div>
                <div class="pill-row">${boPills}</div>
              </div>
            `
            : ''
        }

        <div class="card">
          <div class="card-title">
            <span>${isDemon ? '阵营与出手顺序 (点瓶盖换色)' : '1v1 玩家设置'}</span>
            ${
              isDemon
                ? `<button class="role-mini-btn" id="btn-local-random-demon">随机分配</button>`
                : `<span style="font-size:11px;font-weight:600;color:var(--text-light);">点左侧瓶盖换色</span>`
            }
          </div>
          <div class="player-list">${playerRows}</div>
          ${
            isDemon
              ? `<div style="margin-top:8px;font-size:11px;color:var(--text-light);font-weight:600;">单局制，结束后自动返回本页 · 行动顺序：魔王 → 勇士1 → 勇士2 → 勇士3</div>`
              : ''
          }
        </div>

        <button class="btn btn-primary btn-full" id="btn-start-local" style="margin-top:auto;">
          ${icons.play()}<span>${isDemon ? '开始 4人 魔王模式' : '开始 1v1 对局'}</span>
        </button>
      </div>
    `;
  }

  private renderOnlineEntryHtml(): string {
    const isMatching = this.pendingRoomAction === 'matching';
    const isCancelling = this.matchmakingCancelTarget !== null;
    const isCreateDemon = this.onlineCreateMode === 'demon';
    const isMatchDemon = this.matchmakingMode === 'demon';
    const entryBusy = this.pendingRoomAction !== 'none';
    let matchLabel = isMatchDemon ? '4 人 · 随机分配角色' : `1 对 1 · BO${MATCHMAKING_BO}`;
    if (isMatching) {
      const status = this.matchmakingStatus;
      matchLabel = status ? `正在匹配 · ${status.playerCount}/${status.maxPlayers} 人` : '正在连接…';
    }
    if (isCancelling) matchLabel = '正在取消…';
    const boPills = BO_OPTIONS.map(
      (bo) =>
        `<button class="pill-btn ${this.onlineBoX === bo ? 'active' : ''}" data-online-bo="${bo}">BO${bo}</button>`,
    ).join('');

    const styleDots = CAP_STYLES.map(
      (s) => `
        <button
          class="style-dot ${this.myStyleId === s.id ? 'selected' : ''}"
          data-pick-style="${s.id}"
          title="${s.label}"
          style="background:${s.primary};border-color:${s.rim};"
        ></button>
      `,
    ).join('');

    return `
      <div class="screen">
        <div class="top-nav">
          <button class="icon-btn" id="btn-back-home">${icons.back()}<span>返回</span></button>
          <div class="nav-title">联机对战</div>
          <button class="icon-btn" id="btn-open-rules">${icons.book()}</button>
        </div>

        <div class="card">
          <div class="card-title"><span>昵称与瓶盖</span></div>
          <input
            id="online-my-name"
            class="text-input"
            maxlength="12"
            placeholder="输入昵称"
            value="${this.escapeHtml(this.myName)}"
          />
          <div class="style-picker-row" style="margin-top:11px;">
            ${styleDots}
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>快速匹配</span>
            <span class="meta" role="status">${matchLabel}</span>
          </div>
          <div class="mode-switch-row" style="margin-bottom:11px;" role="group" aria-label="匹配模式">
            <button class="mode-card-btn ${!isMatchDemon ? 'active' : ''}" data-matchmaking-mode="snooker" aria-pressed="${!isMatchDemon}" ${entryBusy ? 'disabled' : ''}>
              <span class="mode-card-title">1v1 斯诺克</span>
              <span class="mode-card-desc">2 人计分制</span>
            </button>
            <button class="mode-card-btn ${isMatchDemon ? 'active demon-active' : ''}" data-matchmaking-mode="demon" aria-pressed="${isMatchDemon}" ${entryBusy ? 'disabled' : ''}>
              <span class="mode-card-title">4 人魔王模式</span>
              <span class="mode-card-desc">1 魔王 vs 3 勇士</span>
            </button>
          </div>
          ${isMatching
            ? `<button class="btn btn-ghost btn-full" id="btn-cancel-matchmaking" ${isCancelling ? 'disabled' : ''}>取消匹配</button>`
            : `<button class="btn btn-blue btn-full" id="btn-start-matchmaking" ${this.pendingRoomAction !== 'none' ? 'disabled' : ''}>${isMatchDemon ? '开始魔王匹配' : '开始匹配'}</button>`}
        </div>

        <div class="card">
          <div class="card-title"><span>加入房间</span></div>
          <div class="quick-join-row">
            <input
              id="online-join-code"
              class="text-input code-input"
              type="text"
              inputmode="numeric"
              maxlength="6"
              placeholder="4位房间号"
              value="${this.escapeHtml(this.joinCodeInput)}"
            />
            <button class="btn btn-blue btn-sm" id="btn-join-room" style="height:42px;padding:0 18px;" ${this.pendingRoomAction !== 'none' ? 'disabled' : ''}>${this.pendingRoomAction === 'joining' ? '加入中…' : '进入'}</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>创建房间</span>
            <span class="meta">${isCreateDemon ? '4人局 · 1魔王 vs 3勇士' : `BO${this.onlineBoX} · 先胜 ${Math.floor(this.onlineBoX / 2) + 1} 局`}</span>
          </div>
          <div class="mode-switch-row" style="margin-bottom:11px;">
            <button class="mode-card-btn ${!isCreateDemon ? 'active' : ''}" data-online-mode="snooker">
              <span class="mode-card-title">1v1 斯诺克</span>
              <span class="mode-card-desc">2人计分制</span>
            </button>
            <button class="mode-card-btn ${isCreateDemon ? 'active demon-active' : ''}" data-online-mode="demon">
              <span class="mode-card-title">4人 魔王模式</span>
              <span class="mode-card-desc">1魔王 vs 3勇士</span>
            </button>
          </div>
          ${
            !isCreateDemon
              ? `<div class="pill-row" style="margin-bottom:13px;">${boPills}</div>`
              : `<div style="font-size:11.5px;color:var(--text-light);font-weight:600;margin-bottom:11px;">房内可指定或随机魔王，勇士可自由商定 1/2/3 号顺位</div>`
          }
          <button class="btn btn-primary btn-full" id="btn-create-room" ${this.pendingRoomAction !== 'none' ? 'disabled' : ''}>
            ${this.pendingRoomAction === 'creating' ? '创建中…' : isCreateDemon ? '创建 4人魔王房' : '创建 1v1 房间'}
          </button>
        </div>
      </div>
    `;
  }

  private renderOnlineLobbyHtml(): string {
    if (!this.room) return '';
    const isDemon = this.room.mode === 'demon';
    const maxPlayers = this.room.maxPlayers ?? (isDemon ? 4 : 2);
    const isHost = this.room.hostId === this.myPlayerId;
    const me = this.room.players.find((p) => p.id === this.myPlayerId);
    const hasOfflineGuest = this.room.players.some(
      (p) => !p.isHost && !p.connected,
    );
    const allOthersReady = this.room.players.every((p) => p.isHost || p.ready);
    const canStart =
      isHost &&
      this.room.players.length >= maxPlayers &&
      !hasOfflineGuest &&
      allOthersReady;

    const boPills = BO_OPTIONS.map(
      (bo) =>
        `<button class="pill-btn ${this.room!.boX === bo ? 'active' : ''}" data-lobby-bo="${bo}" ${!isHost ? 'disabled' : ''}>BO${bo}</button>`,
    ).join('');

    const styleDots = CAP_STYLES.map(
      (s) => `
        <button
          class="style-dot ${me?.styleId === s.id ? 'selected' : ''}"
          data-lobby-style="${s.id}"
          title="${s.label}"
          style="background:${s.primary};border-color:${s.rim};"
        ></button>
      `,
    ).join('');

    const demonId = this.room.demonConfig?.demonPlayerId ?? null;
    const warriorOrder = this.room.demonConfig?.warriorOrder ?? [];
    const orderedLobbyPlayers = isDemon
      ? [
          ...this.room.players.filter((p) => p.id === demonId),
          ...warriorOrder
            .map((id) => this.room!.players.find((p) => p.id === id))
            .filter((p): p is PlayerInfo => Boolean(p)),
          ...this.room.players.filter(
            (p) => p.id !== demonId && !warriorOrder.includes(p.id),
          ),
        ]
      : this.room.players;

    const slotsHtml = orderedLobbyPlayers
      .map((p) => {
        const style = this.getStyleById(p.styleId);
        const isMe = p.id === this.myPlayerId;
        const isDemonPlayer = isDemon && p.id === demonId;
        const warriorIdx = isDemon ? warriorOrder.indexOf(p.id) : -1;
        const roleBadge = isDemon
          ? isDemonPlayer
            ? `<span class="badge badge-demon">魔王</span>`
            : `<span class="badge badge-warrior">勇士${warriorIdx >= 0 ? warriorIdx + 1 : ''}</span>`
          : '';
        const statusBadge = !p.connected
          ? `<span class="badge badge-offline">重连中</span>`
          : p.isHost
            ? `<span class="badge badge-host">房主</span>`
            : p.ready
              ? `<span class="badge badge-ready">已准备</span>`
              : `<span class="badge badge-wait">未准备</span>`;
        const demonRoleControls =
          isDemon && !isDemonPlayer
            ? `
                ${isHost ? `<button class="role-mini-btn make-demon" data-lobby-set-demon="${this.escapeHtml(p.id)}" title="设为魔王">魔</button>` : ''}
                ${
                  warriorIdx >= 0 && warriorOrder.length > 1
                    ? `<button class="role-mini-btn" data-lobby-move-warrior="${warriorIdx}" data-dir="-1" ${warriorIdx === 0 ? 'disabled' : ''} title="顺位上移">↑</button>
                       <button class="role-mini-btn" data-lobby-move-warrior="${warriorIdx}" data-dir="1" ${warriorIdx === warriorOrder.length - 1 ? 'disabled' : ''} title="顺位下移">↓</button>`
                    : ''
                }
              `
            : '';
        const kickBtn =
          isHost && !isMe
            ? `<button class="kick-btn ${!p.connected ? 'kick-btn-danger' : ''}" data-kick-player="${this.escapeHtml(p.id)}" title="移出房间">移出</button>`
            : '';
        return `
          <div class="player-row">
            <div class="cap-token" style="cursor:default;background:${style.primary};border-color:${style.rim};"></div>
            <div style="flex:1;min-width:0;">
              <div style="font-size:13.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:5px;">
                <span>${this.escapeHtml(p.name)}${isMe ? ' <span style="color:var(--blue);font-size:11px;">(我)</span>' : ''}</span>
                ${roleBadge}
              </div>
              <div style="font-size:11px;color:var(--text-light);">${style.label}</div>
            </div>
            <div class="player-row-actions">
              ${demonRoleControls}
              ${statusBadge}
              ${kickBtn}
            </div>
          </div>
        `;
      })
      .join('');

    const emptyCount = Math.max(0, maxPlayers - this.room.players.length);
    const emptySlots = Array.from({ length: emptyCount })
      .map(
        () => `
        <div class="player-row" style="opacity:0.5;border-style:dashed;background:transparent;">
          <div style="width:32px;height:32px;border-radius:50%;border:2px dashed var(--text-light);"></div>
          <div style="font-size:13px;color:var(--text-light);font-weight:600;">${isDemon ? '等待玩家加入（需 4 人）' : '等待 1v1 对手加入'}</div>
        </div>
      `,
      )
      .join('');

    return `
      <div class="screen">
        <div class="top-nav">
          <button class="icon-btn" id="btn-leave-room">${icons.back()}<span>退出</span></button>
          <div class="nav-title">${isDemon ? '魔王模式 房间' : '1v1 房间大厅'}</div>
          <span class="badge ${this.netStatus === 'connected' ? 'badge-ready' : 'badge-offline'}">
            ${this.netStatus === 'connected' ? '在线' : '连接中'}
          </span>
        </div>

        <div class="room-code-card">
          <div class="room-code-label">房间号</div>
          <div class="room-code-digits">${this.escapeHtml(this.room.roomCode)}</div>
          <div class="share-actions">
            <button class="btn btn-green btn-sm" id="btn-copy-invite">${icons.copy()}<span>复制邀请</span></button>
            <button class="btn btn-ghost btn-sm" id="btn-show-poster">${icons.qr()}<span>邀请海报</span></button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>${isDemon ? `魔王模式玩家 (${this.room.players.length}/4)` : `1v1 玩家 (${this.room.players.length}/2)`}</span>
            ${
              isDemon && isHost
                ? `<button class="role-mini-btn" id="btn-lobby-random-demon">随机角色</button>`
                : `<span class="meta">${isDemon ? '1魔王 vs 3勇士' : `BO${this.room.boX} · 先到 ${TARGET_POINTS} 分`}</span>`
            }
          </div>
          <div class="player-list">
            ${slotsHtml}
            ${emptySlots}
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>我的瓶盖</span></div>
          <div class="style-picker-row">${styleDots}</div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>房间玩法</span>
            <span style="font-size:11px;color:var(--text-light);font-weight:600;">${isHost ? '房主可切' : '仅房主可切'}</span>
          </div>
          <div class="mode-switch-row" style="${!isDemon ? 'margin-bottom:10px;' : ''}">
            <button class="mode-card-btn ${!isDemon ? 'active' : ''}" data-lobby-mode="snooker" ${!isHost || this.room.players.length > 2 ? 'disabled' : ''}>
              <span class="mode-card-title">1v1 斯诺克</span>
              <span class="mode-card-desc">2人 · BO${this.room.boX}</span>
            </button>
            <button class="mode-card-btn ${isDemon ? 'active demon-active' : ''}" data-lobby-mode="demon" ${!isHost ? 'disabled' : ''}>
              <span class="mode-card-title">4人 魔王模式</span>
              <span class="mode-card-desc">单局制 · 结束回房</span>
            </button>
          </div>
          ${!isDemon ? `<div class="pill-row">${boPills}</div>` : ''}
        </div>

        <div style="margin-top:auto;">
          ${
            isHost
              ? `<button class="btn btn-primary btn-full" id="btn-start-online" ${canStart ? '' : 'disabled'}>
                  ${
                    this.room.players.length < maxPlayers
                      ? `等待玩家加入 (${this.room.players.length}/${maxPlayers})`
                      : hasOfflineGuest
                        ? '有玩家重连中，可等待或移出'
                        : !allOthersReady
                          ? '等待所有玩家点击准备'
                          : `${icons.play()}<span>${isDemon ? '开始魔王模式' : '开始 1v1 对局'}</span>`
                  }
                </button>`
              : `<button class="btn ${me?.ready ? 'btn-ghost' : 'btn-green'} btn-full" id="btn-toggle-ready">
                  ${me?.ready ? '取消准备' : `${icons.check()}<span>准备</span>`}
                </button>`
          }
        </div>
      </div>
    `;
  }

  private renderGameHtml(): string {
    if (!this.game) return '';
    const g = this.game;
    const isDemonMode = g.mode === 'demon' && Boolean(g.demon);
    const demon = g.demon;
    const currentPlayer = g.players.find((p) => p.id === g.currentTurnPlayerId);
    const canControl = this.canControlCurrentTurn();
    const isFoulDecision = g.phase === 'foul_decision' && Boolean(g.pendingFoul) && !this.sim;
    const isDemonSetup = isDemonMode && g.phase === 'demon_setup' && !this.sim;
    const isDemonRevivePlace = isDemonMode && g.phase === 'demon_revive_place' && !this.sim;
    const pendingFoul = g.pendingFoul;
    const deciderPlayer = pendingFoul
      ? g.players.find((p) => p.id === pendingFoul.deciderPlayerId)
      : undefined;
    const foulerPlayer = pendingFoul
      ? g.players.find((p) => p.id === pendingFoul.foulingPlayerId)
      : undefined;
    const canDecideFoul =
      isFoulDecision &&
      (!this.isOnlineGame || pendingFoul?.deciderPlayerId === this.myPlayerId);

    const currentIsOpening =
      !isDemonMode &&
      g.phase === 'playing' &&
      isPlayerOpeningShot(g, g.currentTurnPlayerId);
    const currentIsSecondNoKill =
      !isDemonMode &&
      g.phase === 'playing' &&
      isPlayerSecondNoKillShot(g, g.currentTurnPlayerId);

    let scoreboardHtml = '';
    if (isDemonMode && demon) {
      const capsNow = this.sim ? this.sim.caps : g.caps;
      scoreboardHtml = g.players
        .map((p) => {
          const style = this.getStyleById(p.styleId);
          const isDemonPlayer = p.id === demon.demonPlayerId;
          const warriorIdx = demon.warriorOrder.indexOf(p.id);
          const cap = capsNow.find((c) => c.playerId === p.id);
          const isAlive = Boolean(cap?.alive);
          const isTurn =
            (g.phase === 'playing' && g.currentTurnPlayerId === p.id) ||
            (isDemonSetup && isDemonPlayer) ||
            (isDemonRevivePlace && isDemonPlayer);
          const isMe = this.isOnlineGame && p.id === this.myPlayerId;
          const reviveRound = demon.warriorReviveBigRound[p.id];
          const isWarriorReviving =
            g.phase === 'playing' && demon.warriorRevivePlayerId === p.id;

          let rightStat = '';
          let subLeft = '';
          let subRight = '';

          if (isDemonPlayer) {
            const hearts = '❤️'.repeat(Math.max(0, demon.demonLives)) + '🖤'.repeat(Math.max(0, 2 - demon.demonLives));
            rightStat = `<span class="demon-hearts">${hearts}</span>`;
            subLeft = isDemonSetup
              ? '摆棋中'
              : isDemonRevivePlace
                ? '选落点'
                : isTurn
                  ? demon.isDemonReviveTurn
                    ? '复活弹'
                    : `余 ${g.shotsRemaining} 弹`
                  : `${demon.demonMaxShots}弹/回合`;
            subRight = isTurn && g.shotsRemaining > 1
              ? `<span class="double-tag">2连弹</span>`
              : `<span class="badge badge-demon" style="padding:0 4px;font-size:9px;">魔</span>`;
          } else {
            rightStat = `<span style="font-size:10px;font-weight:800;color:${isAlive ? 'var(--green-dark)' : 'var(--text-light)'};">${isWarriorReviving ? '复活' : isAlive ? '存活' : '出局'}</span>`;
            subLeft = isWarriorReviving
              ? '空心弹出'
              : !isAlive && reviveRound
                ? `第${reviveRound}回活`
                : isTurn
                  ? '行动中'
                  : `勇士${warriorIdx + 1}`;
            subRight = isWarriorReviving
              ? `<span class="revive-tag">空心</span>`
              : `<span style="font-size:9.5px;font-weight:800;color:var(--blue-dark);">#${warriorIdx + 1}</span>`;
          }

          return `
            <div class="score-pill ${isDemonPlayer ? 'demon-pill' : ''} ${isTurn ? 'active-turn' : ''} ${!isDemonPlayer && !isAlive ? 'eliminated' : ''}">
              <div class="score-pill-head">
                <span class="score-dot" style="background:${style.primary};"></span>
                <span class="score-name">${this.escapeHtml(p.name)}${isMe ? '(我)' : ''}</span>
                ${rightStat}
              </div>
              <div class="score-sub">
                <span>${subLeft}</span>
                ${subRight}
              </div>
            </div>
          `;
        })
        .join('');
    } else {
      const isRpsPhase = g.phase === 'rps' && Boolean(g.rps);
      const localChooserId =
        isRpsPhase && !this.isOnlineGame
          ? g.players.find((pl) => !g.rps!.submittedPlayerIds.includes(pl.id))?.id
          : undefined;
      scoreboardHtml = g.players
        .map((p) => {
          const style = this.getStyleById(p.styleId);
          const isTurn =
            g.phase === 'playing' &&
            !this.rpsRevealResult &&
            g.currentTurnPlayerId === p.id;
          const isDecider =
            isFoulDecision && pendingFoul?.deciderPlayerId === p.id;
          const isMe = this.isOnlineGame && p.id === this.myPlayerId;
          const rpsSubmitted = isRpsPhase && Boolean(g.rps?.submittedPlayerIds.includes(p.id));
          const isRpsActive =
            isRpsPhase &&
            !rpsSubmitted &&
            (this.isOnlineGame ? isMe : localChooserId === p.id);
          const isOpening = isTurn && isPlayerOpeningShot(g, p.id);
          const isSecondNoKill = isTurn && isPlayerSecondNoKillShot(g, p.id);
          const isResnooker = isTurn && g.inResnooker;
          const statusLabel = isRpsPhase
            ? rpsSubmitted
              ? '已出拳'
              : isRpsActive
                ? '请出拳'
                : '思考中'
            : isDecider
              ? '选择复位'
              : isTurn
                ? '当前回合'
                : '等待中';
          return `
            <div class="score-pill ${isTurn || isDecider || isRpsActive ? 'active-turn' : ''}">
              <div class="score-pill-head">
                <span class="score-dot" style="background:${style.primary};"></span>
                <span class="score-name">${this.escapeHtml(p.name)}${isMe ? '(我)' : ''}</span>
                <span class="score-wins">${p.score}<span class="score-target">/${g.targetPoints}</span></span>
              </div>
              <div class="score-sub">
                <span>${statusLabel}${g.boX > 1 ? ` · 胜 ${p.wins}/${g.targetWins}` : ''}</span>
                ${
                  isRpsPhase
                    ? rpsSubmitted
                      ? `<span class="rps-ready-tag">已锁定</span>`
                      : `<span class="opening-tag">猜拳中</span>`
                    : isDecider
                      ? `<span class="decision-tag">待决策</span>`
                      : isResnooker
                        ? `<span class="resnooker-tag">重解中</span>`
                        : isOpening
                          ? `<span class="opening-tag">开局勿碰</span>`
                          : isSecondNoKill
                            ? `<span class="opening-tag">后手勿碰</span>`
                            : `<span>分</span>`
                }
              </div>
            </div>
          `;
        })
        .join('');
    }

    const emojiButtonsHtml = EMOJI_REACTIONS.map(
      (item) => `
        <button class="emoji-pick-btn" data-send-emoji="${item.id}" title="${item.label}">
          <span class="emoji-pick-glyph">${item.emoji}</span>
          <span class="emoji-pick-label">${item.label}</span>
        </button>
      `,
    ).join('');

    const deg = ((Math.round((this.aimAngle * 180) / Math.PI) % 360) + 360) % 360;
    const currentStyle = currentPlayer
      ? this.getStyleById(currentPlayer.styleId)
      : CAP_STYLES[0];

    let deckBodyHtml = '';
    if (isDemonSetup && demon) {
      const canPlace = this.canControlDemonSetup();
      const demonPlayer = g.players.find((p) => p.id === demon.demonPlayerId);
      const setupCheck = validateDemonSetup(
        this.demonSetupCaps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
        g.players.map((p) => p.id),
        g.physics,
      );
      deckBodyHtml = canPlace
        ? `
            <div class="demon-deck-panel">
              <div class="demon-deck-head">
                <span>魔王开局摆棋 · 拖动 4 枚棋子</span>
                <span style="font-size:11px;color:var(--text-light);font-weight:700;">底线紧挨连成整体</span>
              </div>
              <div class="demon-setup-status ${setupCheck.valid ? 'ok' : 'err'}" id="demon-setup-status">
                ${setupCheck.valid ? '阵型已连成整体且贴近底线，可以确认开局' : this.escapeHtml(setupCheck.reason || '摆位不符合规则')}
              </div>
              <div class="preset-row">
                <button class="preset-btn" data-demon-preset="line">一字阵</button>
                <button class="preset-btn" data-demon-preset="triangle">三角阵</button>
                <button class="preset-btn" data-demon-preset="diamond">菱形阵</button>
                <button class="preset-btn" data-demon-preset="box">方阵</button>
              </div>
              <button class="btn btn-primary btn-full btn-sm" id="btn-confirm-demon-setup" ${setupCheck.valid ? '' : 'disabled'}>
                ${icons.check()}<span>确认摆位 · 开始第 1 大回合</span>
              </button>
            </div>
          `
        : `
            <div class="foul-decision-wait">
              等待魔王 <strong>${this.escapeHtml(demonPlayer?.name ?? '魔王')}</strong> 在底线摆放 4 枚棋子…
            </div>
          `;
    } else if (isDemonRevivePlace && demon) {
      const canPick = this.canControlDemonRevive();
      const demonPlayer = g.players.find((p) => p.id === demon.demonPlayerId);
      const spotCheck = validateDemonReviveSpot(
        g.caps,
        demon.demonPlayerId,
        this.demonReviveSpot.x,
        this.demonReviveSpot.y,
        g.physics,
      );
      deckBodyHtml = canPick
        ? `
            <div class="demon-deck-panel">
              <div class="demon-deck-head">
                <span>魔王复活落地 · 点/拖桌面任选位置</span>
                <span class="nokill-chip">此后限 1 弹/回合</span>
              </div>
              <div class="demon-setup-status ${spotCheck.valid ? 'ok' : 'err'}" id="demon-revive-status">
                ${spotCheck.valid ? `落点 (${Math.round(this.demonReviveSpot.x)}, ${Math.round(this.demonReviveSpot.y)}) 可用 · 确认后立即弹射` : this.escapeHtml(spotCheck.reason || '落点位置无效')}
              </div>
              <button class="btn btn-primary btn-full btn-sm" id="btn-confirm-demon-revive" ${spotCheck.valid ? '' : 'disabled'}>
                ${icons.check()}<span>确认落点 · 立即弹射</span>
              </button>
            </div>
          `
        : `
            <div class="foul-decision-wait">
              魔王失去第 1 条命！等待 <strong>${this.escapeHtml(demonPlayer?.name ?? '魔王')}</strong> 选择复活落点…
            </div>
          `;
    } else if (isFoulDecision) {
      deckBodyHtml = `
          <div class="foul-decision-panel">
            <div class="foul-decision-head">
              <span class="decision-badge">空杆 +${FOUL_POINTS}分</span>
              <span class="foul-decision-text">
                ${this.escapeHtml(foulerPlayer?.name ?? '')} 未碰到对手，请 <strong>${this.escapeHtml(deciderPlayer?.name ?? '')}</strong> 决定是否复位
              </span>
            </div>
            ${
              canDecideFoul
                ? `
                  <div class="foul-decision-actions">
                    <button class="btn btn-primary btn-sm" id="btn-foul-reset">复位 · 让对方重解</button>
                    <button class="btn btn-green btn-sm" id="btn-foul-keep">不复位 · 我继续打</button>
                  </div>
                `
                : `<div class="foul-decision-wait">等待 ${this.escapeHtml(deciderPlayer?.name ?? '')} 选择复位或继续…</div>`
            }
          </div>
        `;
    } else {
      let turnLabelText = '';
      if (this.sim) {
        turnLabelText = '盖子滑行中…';
      } else if (isDemonMode && demon) {
        const pName = this.escapeHtml(currentPlayer?.name ?? '');
        if (!canControl) {
          turnLabelText = `等待 ${pName} 操作`;
        } else if (demon.warriorRevivePlayerId === g.currentTurnPlayerId) {
          turnLabelText = `${pName} · 空心圆柱复活弹出`;
        } else if (demon.isDemonReviveTurn) {
          turnLabelText = `${pName} · 魔王复活弹射`;
        } else if (g.currentTurnPlayerId === demon.demonPlayerId && demon.demonMaxShots > 1) {
          const shotNo = demon.demonMaxShots - g.shotsRemaining + 1;
          turnLabelText = `${pName} · 第 ${shotNo}/${demon.demonMaxShots} 弹`;
        } else {
          turnLabelText = `${pName}${demon.bigRound === 1 ? ' · 本回合禁杀' : ' 的回合'}`;
        }
      } else {
        turnLabelText = canControl
          ? `${this.escapeHtml(currentPlayer?.name ?? '')}${
              g.inResnooker
                ? ' · 重解回合'
                : currentIsOpening
                  ? ' · 开局勿碰对方'
                  : currentIsSecondNoKill
                    ? ' · 后手勿碰对方'
                    : ' 的回合'
            }`
          : `等待 ${this.escapeHtml(currentPlayer?.name ?? '')} 操作`;
      }

      deckBodyHtml = `
          <div class="deck-main-row">
            <div class="deck-left">
              <div class="turn-status-stack">
                <div class="turn-status-row">
                  <div class="turn-label">
                    <span class="score-dot" style="background:${currentStyle.primary};"></span>
                    <span>${turnLabelText}</span>
                  </div>
                  ${
                    canControl && g.inResnooker
                      ? `<button class="forfeit-btn" id="btn-forfeit-resnooker">放弃重解 (+${KNOCKOFF_POINTS}分)</button>`
                      : ''
                  }
                </div>
                <span class="turn-hint" id="turn-hint">${canControl ? '拖白点瞄准 · 长按右侧蓄力' : '观战中'}</span>
              </div>

              <div class="aim-tuner">
                <div class="aim-pad-track" id="aim-pad-track">左右滑动微调方向</div>
                <div class="aim-nudge-row">
                  <button class="nudge-btn" id="btn-nudge-left" ${canControl ? '' : 'disabled'}>-1°</button>
                  <span class="aim-angle-readout" id="aim-angle-readout">${deg}°</span>
                  <button class="nudge-btn" id="btn-nudge-right" ${canControl ? '' : 'disabled'}>+1°</button>
                </div>
              </div>
            </div>

            <div class="dial-cluster ${canControl ? '' : 'disabled'}" id="dial-cluster">
              <div class="cancel-pill" id="btn-cancel-shot">✕ 拖到此处取消</div>
              <div class="fan-power-badge" id="fan-power-badge">0%</div>
              <svg class="fan-gauge-svg" viewBox="0 0 150 150" aria-hidden="true">
                <defs>
                  <linearGradient id="fan-power-grad" x1="40" y1="113" x2="122" y2="38" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stop-color="#14a06f" />
                    <stop offset="48%" stop-color="#eab308" />
                    <stop offset="78%" stop-color="#f97316" />
                    <stop offset="100%" stop-color="#e05a47" />
                  </linearGradient>
                </defs>
                <path class="fan-track-halo" d="${FAN_TRACK_PATH}" />
                <path class="fan-track-bg" d="${FAN_TRACK_PATH}" />
                <path class="fan-track-danger" d="${FAN_DANGER_PATH}" />
                <path class="fan-fill-path" id="fan-power-fill" d="" />
                ${FAN_TICK_LINES.map(
                  (t) =>
                    `<line class="fan-tick-line" x1="${t.x1.toFixed(2)}" y1="${t.y1.toFixed(2)}" x2="${t.x2.toFixed(2)}" y2="${t.y2.toFixed(2)}" />`,
                ).join('')}
                <line class="fan-needle-shadow" id="fan-power-needle-shadow" x1="69" y1="113" x2="56" y2="113" />
                <line class="fan-needle" id="fan-power-needle" x1="69" y1="113" x2="56" y2="113" />
              </svg>
              <button class="power-dial-btn" id="btn-fire-hold" ${canControl ? '' : 'disabled'}>
                <div class="power-dial-core">
                  <span class="fire-btn-main" id="fire-btn-main">${canControl ? '长按' : '等待'}</span>
                  <span class="fire-btn-sub" id="fire-btn-sub">${canControl ? '蓄力发射' : '对手回合'}</span>
                </div>
              </button>
            </div>
          </div>
        `;
    }

    const roundChipHtml =
      isDemonMode && demon
        ? `
            <span>第 <strong>${demon.bigRound}</strong> 大回合</span>
            <span>·</span>
            ${
              demon.bigRound === 1
                ? `<span class="nokill-chip">全员禁杀</span>`
                : `<span>魔王 <strong>${demon.demonLives}</strong> 命</span>`
            }
            ${
              this.isOnlineGame && this.room
                ? `<span>·</span><span>房 <strong>${this.escapeHtml(this.room.roomCode)}</strong></span>`
                : ''
            }
          `
        : `
            <span>第 <strong>${g.roundNumber}</strong> 局</span>
            <span>·</span>
            <span>${g.boX === 1 ? `先到${g.targetPoints}分` : `BO${g.boX}`}</span>
            ${
              this.isOnlineGame && this.room
                ? `<span>·</span><span>房 <strong>${this.escapeHtml(this.room.roomCode)}</strong></span>`
                : ''
            }
          `;

    return `
      <div class="screen game-screen">
        <div class="game-topbar">
          <div class="round-chip">
            ${roundChipHtml}
          </div>
          <div class="topbar-actions">
            <button class="icon-btn quiet" id="btn-toggle-emoji" title="发送表情">
              ${icons.smile()}
            </button>
            <button class="icon-btn quiet" id="btn-sound-toggle" title="开关音效">
              ${sound.isMuted() ? icons.soundOff() : icons.soundOn()}
            </button>
            ${
              !this.isOnlineGame
                ? `<button class="icon-btn quiet" id="btn-open-tuning" title="物理微调">${icons.sliders()}</button>`
                : `<button class="icon-btn quiet" id="btn-show-poster" title="邀请好友">${icons.share()}</button>`
            }
            <button class="icon-btn quiet" id="btn-open-rules" title="规则">${icons.book()}</button>
            <button class="icon-btn quiet" id="btn-exit-game" title="退出">${icons.close()}</button>
          </div>
        </div>

        <div class="scoreboard ${isDemonMode ? 'cols-4' : 'cols-2'}">
          ${scoreboardHtml}
        </div>

        <div class="game-play-area">
          <div class="arena-wrap" id="arena-wrap">
            <canvas class="arena-canvas" id="arena-canvas"></canvas>
            <div class="emoji-bubbles" id="emoji-bubbles">
              ${this.renderEmojiBubblesHtml()}
            </div>
            <div class="arena-toast ${this.arenaToastUntil > performance.now() ? 'visible' : ''} ${this.arenaToastFoul ? 'foul' : ''}" id="arena-toast">
              ${this.escapeHtml(this.arenaToastText)}
            </div>
            <div class="emoji-tray ${this.emojiPickerOpen ? 'open' : ''}" id="emoji-tray">
              ${emojiButtonsHtml}
            </div>
          </div>

          <div class="control-deck">
            ${deckBodyHtml}
          </div>

          ${this.renderRpsOverlayHtml()}
        </div>
      </div>
    `;
  }

  private renderRpsOverlayHtml(): string {
    if (!this.game || this.game.mode !== 'snooker') return '';
    const g = this.game;
    const rps = g.rps;
    if (!rps) return '';
    const isWinReveal = Boolean(this.rpsRevealResult && this.rpsRevealResult.winnerId);
    const isRpsPhase = g.phase === 'rps';
    if (!isRpsPhase && !isWinReveal) return '';

    const [p0, p1] = g.players;
    if (!p0 || !p1) return '';

    // 1. Win reveal state (brief celebratory hand reveal right after RPS decides winner)
    if (isWinReveal && this.rpsRevealResult) {
      const res = this.rpsRevealResult;
      const winner = g.players.find((p) => p.id === res.winnerId);
      const renderWinSide = (p: PlayerInfo) => {
        const style = this.getStyleById(p.styleId);
        const isMe = this.isOnlineGame && p.id === this.myPlayerId;
        const isWinner = p.id === res.winnerId;
        const choice = res.choices[p.id];
        const item = choice ? getRpsItem(choice) : RPS_ITEMS[0];
        return `
          <div class="rps-side ${isWinner ? 'winner' : 'loser'}">
            <div class="rps-player-chip">
              <span class="score-dot" style="background:${style.primary};"></span>
              <span class="rps-player-name">${this.escapeHtml(p.name)}${isMe ? '(我)' : ''}</span>
            </div>
            <div class="rps-hand-circle">${item.emoji}</div>
            <div class="rps-hand-caption">${item.label}${isWinner ? ' · 胜' : ''}</div>
          </div>
        `;
      };

      return `
        <div class="rps-overlay" id="rps-overlay">
          <div class="rps-card">
            <div class="rps-head">
              <span class="rps-pill win">猜拳胜出 · 决定先手</span>
              <h2 class="rps-title">${this.escapeHtml(winner?.name ?? '')} 先弹！</h2>
              <p class="rps-subtitle">胜者先开球，之后得分重开由得分方先弹</p>
            </div>
            <div class="rps-arena">
              ${renderWinSide(p0)}
              <div class="rps-vs-badge">VS</div>
              ${renderWinSide(p1)}
            </div>
            <button class="btn btn-primary btn-full btn-sm" id="btn-rps-dismiss">
              ${icons.play()}<span>立即开始弹盖</span>
            </button>
          </div>
        </div>
      `;
    }

    // 2. Active RPS selection state (online simultaneous hidden pick OR local sequential hidden pick)
    const submitted = rps.submittedPlayerIds;
    const isShowingDrawClash =
      this.rpsDrawTimer !== null &&
      submitted.length === 0 &&
      Boolean(rps.lastResult && rps.lastResult.winnerId === null);

    const lastDraw =
      rps.lastResult && rps.lastResult.winnerId === null ? rps.lastResult : null;

    const myId = this.isOnlineGame ? this.myPlayerId : null;
    const myChoice = myId ? rps.choices[myId] : undefined;
    const mySubmitted = Boolean(myId && submitted.includes(myId));

    const localChooser = !this.isOnlineGame
      ? g.players.find((p) => !submitted.includes(p.id))
      : undefined;

    const renderActiveSide = (p: PlayerInfo) => {
      const style = this.getStyleById(p.styleId);
      const isMe = this.isOnlineGame && p.id === this.myPlayerId;
      const hasSubmitted = submitted.includes(p.id);
      const isLocalTurn = !this.isOnlineGame && localChooser?.id === p.id;
      const isOffline = this.isOnlineGame && p.connected === false;

      let sideClass = '';
      let glyph = '❔';
      let caption = '思考中…';

      if (isShowingDrawClash && lastDraw?.choices[p.id]) {
        const item = getRpsItem(lastDraw.choices[p.id]);
        sideClass = 'draw-clash';
        glyph = item.emoji;
        caption = `${item.label} · 平局`;
      } else if (hasSubmitted) {
        sideClass = 'locked';
        if (this.isOnlineGame && isMe && myChoice) {
          const item = getRpsItem(myChoice);
          glyph = item.emoji;
          caption = `已选 ${item.label}`;
        } else {
          glyph = '🔒';
          caption = '已出拳';
        }
      } else if (isOffline) {
        glyph = '📡';
        caption = '重连中…';
      } else if (this.isOnlineGame ? isMe : isLocalTurn) {
        sideClass = 'active';
        glyph = '❔';
        caption = '请出拳';
      } else {
        glyph = '⏳';
        caption = this.isOnlineGame ? '思考中…' : '等待轮换';
      }

      return `
        <div class="rps-side ${sideClass}">
          <div class="rps-player-chip">
            <span class="score-dot" style="background:${style.primary};"></span>
            <span class="rps-player-name">${this.escapeHtml(p.name)}${isMe ? '(我)' : ''}</span>
          </div>
          <div class="rps-hand-circle">${glyph}</div>
          <div class="rps-hand-caption">${caption}</div>
        </div>
      `;
    };

    let pillHtml = `<span class="rps-pill">开局选边 · 第 ${rps.round} 轮</span>`;
    if (lastDraw) {
      const drawItem = getRpsItem(lastDraw.choices[p0.id] ?? 'rock');
      pillHtml = `<span class="rps-pill draw">上轮平局 (${drawItem.emoji} vs ${drawItem.emoji}) · 第 ${rps.round} 轮重猜</span>`;
    }

    let promptMain = '';
    let promptSub = '';
    let buttonsDisabled = false;

    if (this.isOnlineGame) {
      if (mySubmitted && myChoice) {
        const item = getRpsItem(myChoice);
        promptMain = `已锁定「${item.label}」，等待对手出拳…`;
        promptSub = '双方均出拳后同时亮牌，胜者先弹';
        buttonsDisabled = true;
      } else if (submitted.length > 0) {
        promptMain = '对手已出拳！请选择你的手势';
        promptSub = '亮牌即刻决出先手';
      } else {
        promptMain = '请选择石头、剪刀或布';
        promptSub = '双方同时暗选，胜者先弹开球';
      }
    } else if (localChooser) {
      const other = g.players.find((p) => p.id !== localChooser.id);
      if (submitted.length === 0) {
        promptMain = `请 ${this.escapeHtml(localChooser.name)} 暗选出拳`;
        promptSub = `${this.escapeHtml(other?.name ?? '对手')} 先别偷看 👀`;
      } else {
        promptMain = `${this.escapeHtml(other?.name ?? '先手')} 已出拳 · 请 ${this.escapeHtml(localChooser.name)} 出拳`;
        promptSub = '选完立刻同时亮牌，胜者先弹';
      }
    }

    const choiceButtonsHtml = RPS_ITEMS.map((item) => {
      const selected = this.isOnlineGame && mySubmitted && myChoice === item.id;
      return `
        <button
          class="rps-choice-btn ${selected ? 'selected' : ''}"
          data-rps-choice="${item.id}"
          ${buttonsDisabled ? 'disabled' : ''}
        >
          <span class="rps-choice-glyph">${item.emoji}</span>
          <span class="rps-choice-label">${item.label}</span>
        </button>
      `;
    }).join('');

    const localRandomBtnHtml =
      !this.isOnlineGame && submitted.length === 0
        ? `<button class="rps-quick-random" id="btn-rps-random">🎲 随机猜拳定先手</button>`
        : '';

    return `
      <div class="rps-overlay" id="rps-overlay">
        <div class="rps-card">
          <div class="rps-head">
            ${pillHtml}
            <h2 class="rps-title">石头剪刀布定先手</h2>
            <p class="rps-subtitle">猜拳决定第一杆，得分重开后由得分方先弹</p>
          </div>
          <div class="rps-arena">
            ${renderActiveSide(p0)}
            <div class="rps-vs-badge">VS</div>
            ${renderActiveSide(p1)}
          </div>
          <div class="rps-prompt">
            ${promptMain}
            <span class="rps-prompt-sub">${promptSub}</span>
          </div>
          <div class="rps-choices-row">
            ${choiceButtonsHtml}
          </div>
          ${localRandomBtnHtml}
        </div>
      </div>
    `;
  }

  private renderModalHtml(): string {
    if (this.activeModal === 'none') return '';

    if (this.activeModal === 'rules') {
      const isDemonTab = this.rulesModalTab === 'demon';
      return `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2>玩法规则指南</h2>
              <button class="icon-btn quiet" id="btn-close-modal">${icons.close()}</button>
            </div>
            <div class="rules-tabs">
              <button class="rules-tab-btn ${!isDemonTab ? 'active' : ''}" data-rules-tab="snooker">1v1 斯诺克</button>
              <button class="rules-tab-btn ${isDemonTab ? 'active' : ''}" data-rules-tab="demon">4人 魔王模式</button>
            </div>
            ${
              isDemonTab
                ? `
                  <ul class="rule-list">
                    <li><strong>阵营与胜负：</strong>4人局（1 魔王 vs 3 勇士）。<strong>魔王胜利</strong>：所有勇士同时出局；<strong>勇士胜利</strong>：击杀魔王全部 2 条命。</li>
                    <li><strong>回合与自由弹击：</strong>本模式<strong>不要求必须碰盖</strong>。每大回合顺序为「魔王 → 勇士1 → 勇士2 → 勇士3」。魔王初始每回合弹 2 次，勇士弹 1 次。</li>
                    <li><strong>开局摆棋：</strong>勇士先定 1/2/3 号顺序；魔王在<strong>底线（最下方桌沿）</strong>摆放全部 4 枚棋子，且必须紧挨连成一个整体（不能孤立或分组）。</li>
                    <li><strong>第一大回合禁杀：</strong>第 1 大回合内<strong>所有 4 个小回合</strong>都不能击杀或落桌，违规将复位重弹；从第 2 大回合起恢复正常击杀。</li>
                    <li><strong>魔王复活（限 1 次）：</strong>第 1 条命掉命后，立即在下一名玩家前插入「魔王复活小回合」（勇士3击杀后则进行魔王复活并直接轮到勇士1；魔王自杀则插在勇士1前）。魔王可在场上<strong>任选落点立即弹射 1 次</strong>，且此后永久退化为每回合仅弹 1 次。</li>
                    <li><strong>勇士复活与穿模保护：</strong>勇士在第 n 大回合死亡后，于第 <strong>n+2 大回合</strong>本人回合从<strong>空心中央圆柱中心</strong>弹出；弹出圆柱范围瞬间圆柱变回实心，若未弹出则不算并重新弹。<strong>魔王与勇士复活弹射期间均不与其他棋子发生碰撞</strong>，若落点重叠则沿最近路径自动分离。</li>
                    <li><strong>统一蓄力手感：</strong>按住力度盘会在最小与最大间<strong>来回摆动</strong>，松开触发；高力度区域摆动更快、窗口更短。</li>
                  </ul>
                `
                : `
                  <ul class="rule-list">
                    <li><strong>胜负目标：</strong>1v1 对战，每小局采用计分制，<strong>率先达到 ${TARGET_POINTS} 分</strong>赢得该小局。</li>
                    <li><strong>先手：</strong>新比赛通过<strong>石头剪刀布</strong>决定先手（平局重猜）。因得分重新开球时，由<strong>得分方</strong>先手；赢下小局或比赛的玩家也在下一局先手。</li>
                    <li><strong>场地与缝隙：</strong>80×60cm 三面隔板课桌，中央为直径 12cm 圆形障碍；底边完全开放，两侧后 20cm 为低缝隙（慢速挡回、高速飞出）。</li>
                    <li><strong>开局勿碰对方：</strong>先、后手的第一杆都不能碰对方盖子，两枚盖子也都必须留在桌上；失误不计分，恢复到该杆前的位置，由原出手者重弹。双方各完成一杆后才解锁击杀。</li>
                    <li><strong>击落得分：</strong>正常回合击落对方得 <strong>+${KNOCKOFF_POINTS} 分</strong>（自己落桌则对方得 +${KNOCKOFF_POINTS} 分），回到开局位置后由得分方先弹。双方同时落桌不计分，由该杆的对手先弹。</li>
                    <li><strong>空杆与重解：</strong>正常回合未碰到对方时，对方得 <strong>+${FOUL_POINTS} 分</strong>，并可选择「不复位」或「复位」（恢复位置让犯规方「重解」，也可放弃重解直接判对方 +${KNOCKOFF_POINTS} 分重开）。</li>
                    <li><strong>统一蓄力手感：</strong>拖动白色圆点或底部微调条瞄准，按住力度盘会在最小与最大间<strong>来回摆动</strong>，松开触发；高力度区窗口更短、考验时机。</li>
                  </ul>
                `
            }
            <button class="btn btn-primary btn-full btn-sm" id="btn-close-modal-ok">知道了</button>
          </div>
        </div>
      `;
    }

    if (this.activeModal === 'tuning' && this.game) {
      const p = this.game.physics;
      return `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2>物理手感微调</h2>
              <button class="icon-btn quiet" id="btn-close-modal">${icons.close()}</button>
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>滑行阻尼衰减 (越小滑越远)</span><strong id="val-drag">${p.linearDrag.toFixed(1)}</strong></div>
              <input type="range" id="tune-drag" min="0.8" max="4.0" step="0.1" value="${p.linearDrag}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>底面干摩擦 (cm/s²)</span><strong id="val-friction">${p.kineticFriction}</strong></div>
              <input type="range" id="tune-friction" min="8" max="100" step="2" value="${p.kineticFriction}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>满力最大初速 (cm/s)</span><strong id="val-maxspd">${p.maxSpeed}</strong></div>
              <input type="range" id="tune-maxspd" min="160" max="480" step="10" value="${p.maxSpeed}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>瓶盖互撞弹性</span><strong id="val-capr">${p.capRestitution.toFixed(2)}</strong></div>
              <input type="range" id="tune-capr" min="0.50" max="0.98" step="0.02" value="${p.capRestitution}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>隔板反弹弹性</span><strong id="val-wallr">${p.wallRestitution.toFixed(2)}</strong></div>
              <input type="range" id="tune-wallr" min="0.40" max="0.96" step="0.02" value="${p.wallRestitution}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>侧缝飞出速度阈值 (cm/s)</span><strong id="val-sidegap">${p.sideGapThreshold}</strong></div>
              <input type="range" id="tune-sidegap" min="35" max="165" step="5" value="${p.sideGapThreshold}" />
            </div>

            <div class="slider-row">
              <div class="slider-head"><span>单程蓄力周期 (ms)</span><strong id="val-charge">${p.chargeCycleMs}</strong></div>
              <input type="range" id="tune-charge" min="700" max="2400" step="50" value="${p.chargeCycleMs}" />
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px;">
              <button class="btn btn-ghost btn-sm" id="btn-reset-physics">恢复默认</button>
              <button class="btn btn-blue btn-sm" id="btn-copy-physics">复制参数</button>
            </div>
          </div>
        </div>
      `;
    }

    if (this.activeModal === 'poster' && this.room) {
      return `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2>邀请好友加入</h2>
              <button class="icon-btn quiet" id="btn-close-modal">${icons.close()}</button>
            </div>
            ${
              this.posterDataUrl
                ? `<img class="poster-img allow-longpress" src="${this.posterDataUrl}" alt="邀请海报" />`
                : `<div style="padding:40px;text-align:center;color:var(--text-sub);font-size:13px;">正在生成邀请海报…</div>`
            }
            <div style="font-size:12px;color:var(--text-sub);text-align:center;font-weight:600;">
              微信内长按图片即可转发给好友或群聊
            </div>
            <button class="btn btn-green btn-full btn-sm" id="btn-copy-invite-modal">
              ${icons.copy()}<span>复制房间号与链接</span>
            </button>
          </div>
        </div>
      `;
    }

    if (this.activeModal === 'round_result' && this.game) {
      const g = this.game;

      if (g.mode === 'demon' && g.demon) {
        const demon = g.demon;
        const demonWon = demon.winnerFaction === 'demon';
        const demonPlayer = g.players.find((p) => p.id === demon.demonPlayerId);
        const rows = g.players
          .map((p) => {
            const st = this.getStyleById(p.styleId);
            const isD = p.id === demon.demonPlayerId;
            const wIdx = demon.warriorOrder.indexOf(p.id);
            const alive = g.caps.find((c) => c.playerId === p.id)?.alive ?? false;
            return `
              <div class="player-row">
                <div class="score-dot" style="width:14px;height:14px;background:${st.primary};"></div>
                <div style="flex:1;min-width:0;">
                  <div style="font-weight:800;font-size:14px;">${this.escapeHtml(p.name)}</div>
                  <div style="font-size:11px;color:var(--text-light);">${isD ? `魔王 · 剩余 ${demon.demonLives} 条命` : `勇士${wIdx + 1} · ${alive ? '存活' : '已出局'}`}</div>
                </div>
                <span class="badge ${isD ? 'badge-demon' : 'badge-warrior'}">${isD ? '魔王' : `勇士${wIdx + 1}`}</span>
              </div>
            `;
          })
          .join('');

        return `
          <div class="modal-backdrop">
            <div class="modal-card">
              <div class="winner-hero">
                <div class="winner-badge-circle">
                  ${icons.trophy()}
                </div>
                <h2 class="winner-title">
                  ${demonWon ? `魔王 ${this.escapeHtml(demonPlayer?.name ?? '')} 获胜！` : '勇士阵营获胜！'}
                </h2>
                <p class="winner-sub">
                  ${demonWon ? `第 ${demon.bigRound} 大回合 · 所有勇士同时出局` : `第 ${demon.bigRound} 大回合 · 魔王两条命全部耗尽`}
                </p>
                <p id="demon-return-countdown" style="margin:6px 0 0;font-size:12px;font-weight:700;color:var(--blue-dark);">
                  ${this.demonReturnSeconds > 0 ? `${this.demonReturnSeconds} 秒后自动返回房间…` : '即将返回房间…'}
                </p>
              </div>

              <div class="player-list">${rows}</div>

              <div style="display:flex;flex-direction:column;gap:9px;margin-top:4px;">
                <button class="btn btn-primary btn-full" id="btn-demon-return-room">
                  ${icons.refresh()}<span>立即返回房间</span>
                </button>
                <button class="btn btn-ghost btn-full btn-sm" id="btn-exit-game-modal">返回主页</button>
              </div>
            </div>
          </div>
        `;
      }

      const out = g.lastOutcome;
      const isMatchOver = g.phase === 'match_over';
      const isDraw = Boolean(out?.roundDraw);
      const winnerId = out?.matchWinnerId ?? out?.roundWinnerId;
      const winner = g.players.find((p) => p.id === winnerId);
      const isHost = !this.isOnlineGame || this.room?.hostId === this.myPlayerId;

      const scoreRows = [...g.players]
        .sort((a, b) => b.score - a.score || b.wins - a.wins)
        .map((p) => {
          const st = this.getStyleById(p.styleId);
          return `
            <div class="player-row">
              <div class="score-dot" style="width:14px;height:14px;background:${st.primary};"></div>
              <div style="flex:1;min-width:0;">
                <div style="font-weight:800;font-size:14px;">${this.escapeHtml(p.name)}</div>
                ${g.boX > 1 ? `<div style="font-size:11px;color:var(--text-light);">小局胜场 ${p.wins} / ${g.targetWins}</div>` : ''}
              </div>
              <div style="font-size:16px;font-weight:900;color:var(--text-main);font-variant-numeric:tabular-nums;">${p.score} <span style="font-size:12px;color:var(--text-light);font-weight:700;">/ ${g.targetPoints}分</span></div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="modal-backdrop">
          <div class="modal-card">
            <div class="winner-hero">
              <div class="winner-badge-circle">
                ${isDraw ? icons.refresh() : icons.trophy()}
              </div>
              <h2 class="winner-title">
                ${
                  isMatchOver
                    ? `${this.escapeHtml(winner?.name ?? '')} 获得总冠军`
                    : isDraw
                      ? '同归于尽 · 本局重赛'
                      : `${this.escapeHtml(winner?.name ?? '')} 赢下第 ${g.roundNumber} 局`
                }
              </h2>
              <p class="winner-sub">
                ${
                  isMatchOver
                    ? `斯诺克 BO${g.boX} 完赛`
                    : isDraw
                      ? '桌上所有瓶盖同时落桌，不计分重开'
                      : `BO${g.boX} · 先胜 ${g.targetWins} 局获胜`
                }
              </p>
            </div>

            <div class="player-list">${scoreRows}</div>

            <div style="display:flex;flex-direction:column;gap:9px;margin-top:4px;">
              ${
                isMatchOver
                  ? isHost
                    ? `<button class="btn btn-primary btn-full" id="btn-rematch">${icons.refresh()}<span>再来一局</span></button>`
                    : `<div style="text-align:center;font-size:13px;color:var(--text-sub);padding:6px;">等待房主开启下一场…</div>`
                  : `<button class="btn btn-primary btn-full" id="btn-next-round">${icons.play()}<span>${isDraw ? '重开本局' : `下一局 (第 ${g.roundNumber + 1} 局)`}</span></button>`
              }
              <button class="btn btn-ghost btn-full btn-sm" id="btn-exit-game-modal">返回主页</button>
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  // ==================== EVENT BINDINGS ====================

  private bindCommonModalEvents(): void {
    const close = () => {
      this.activeModal = 'none';
      this.renderScreen();
    };
    this.root.querySelector('#btn-close-modal')?.addEventListener('click', close);
    this.root.querySelector('#btn-close-modal-ok')?.addEventListener('click', close);
    this.root.querySelector('#modal-backdrop')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && this.activeModal !== 'round_result') {
        close();
      }
    });

    this.root.querySelector('#btn-open-rules')?.addEventListener('click', () => {
      if (this.game) {
        this.rulesModalTab = this.game.mode;
      } else if (this.screen === 'local_setup') {
        this.rulesModalTab = this.localMode;
      } else if (this.screen === 'online_lobby' && this.room) {
        this.rulesModalTab = this.room.mode;
      } else if (this.screen === 'online_entry') {
        this.rulesModalTab = this.onlineCreateMode;
      }
      this.activeModal = 'rules';
      this.renderScreen();
    });

    this.root.querySelectorAll<HTMLElement>('[data-rules-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.rulesTab as GameMode | undefined;
        if (tab === 'snooker' || tab === 'demon') {
          this.rulesModalTab = tab;
          this.renderScreen();
        }
      });
    });

    this.root.querySelector('#btn-demon-return-room')?.addEventListener('click', () => {
      this.returnDemonToRoom();
    });

    this.root
      .querySelector('#btn-copy-invite-modal')
      ?.addEventListener('click', () => this.copyInviteForCurrentRoom());

    if (this.activeModal === 'tuning' && this.game) {
      const bindSlider = (
        id: string,
        valId: string,
        apply: (v: number) => void,
        fmt: (v: number) => string,
      ) => {
        const el = this.root.querySelector<HTMLInputElement>(`#${id}`);
        const valEl = this.root.querySelector(`#${valId}`);
        el?.addEventListener('input', () => {
          const num = Number(el.value);
          apply(num);
          if (valEl) valEl.textContent = fmt(num);
        });
      };

      bindSlider(
        'tune-drag',
        'val-drag',
        (v) => {
          this.physicsConfig.linearDrag = v;
          if (this.game) this.game.physics.linearDrag = v;
        },
        (v) => v.toFixed(1),
      );
      bindSlider(
        'tune-friction',
        'val-friction',
        (v) => {
          this.physicsConfig.kineticFriction = v;
          if (this.game) this.game.physics.kineticFriction = v;
        },
        (v) => String(v),
      );
      bindSlider(
        'tune-maxspd',
        'val-maxspd',
        (v) => {
          this.physicsConfig.maxSpeed = v;
          if (this.game) this.game.physics.maxSpeed = v;
        },
        (v) => String(v),
      );
      bindSlider(
        'tune-capr',
        'val-capr',
        (v) => {
          this.physicsConfig.capRestitution = v;
          if (this.game) this.game.physics.capRestitution = v;
        },
        (v) => v.toFixed(2),
      );
      bindSlider(
        'tune-wallr',
        'val-wallr',
        (v) => {
          this.physicsConfig.wallRestitution = v;
          if (this.game) this.game.physics.wallRestitution = v;
        },
        (v) => v.toFixed(2),
      );
      bindSlider(
        'tune-sidegap',
        'val-sidegap',
        (v) => {
          this.physicsConfig.sideGapThreshold = v;
          if (this.game) this.game.physics.sideGapThreshold = v;
        },
        (v) => String(v),
      );
      bindSlider(
        'tune-charge',
        'val-charge',
        (v) => {
          this.physicsConfig.chargeCycleMs = v;
          if (this.game) this.game.physics.chargeCycleMs = v;
        },
        (v) => String(v),
      );

      this.root.querySelector('#btn-reset-physics')?.addEventListener('click', () => {
        this.physicsConfig = { ...DEFAULT_PHYSICS_CONFIG };
        if (this.game) this.game.physics = { ...DEFAULT_PHYSICS_CONFIG };
        this.showGlobalToast('已恢复默认物理参数');
        this.renderScreen();
      });

      this.root
        .querySelector('#btn-copy-physics')
        ?.addEventListener('click', async () => {
          const ok = await copyTextWithFallback(
            JSON.stringify(this.physicsConfig, null, 2),
          );
          this.showGlobalToast(ok ? '已复制当前物理参数' : '复制失败');
        });
    }

    this.root.querySelector('#btn-next-round')?.addEventListener('click', () => {
      if (!this.game) return;
      if (this.isOnlineGame) {
        this.network.send({ type: 'next_round' });
      } else {
        this.game = startNextRound(this.game);
        this.renderer?.clearEffects();
        this.activeModal = 'none';
        this.setSmartDefaultAim();
        this.renderScreen();
        const starter = this.game.players.find(
          (p) => p.id === this.game!.currentTurnPlayerId,
        );
        this.showArenaToast(
          `第 ${this.game.roundNumber} 局开始 · ${starter?.name ?? ''} 先弹`,
          false,
          2200,
        );
      }
    });

    this.root.querySelector('#btn-rematch')?.addEventListener('click', () => {
      if (!this.game) return;
      if (this.isOnlineGame) {
        this.network.send({ type: 'rematch' });
      } else {
        const rematchStarterId = this.game.mode === 'snooker'
          ? this.game.lastOutcome?.matchWinnerId ?? undefined
          : undefined;
        this.startLocalMatch(rematchStarterId);
      }
    });

    this.root
      .querySelector('#btn-exit-game-modal')
      ?.addEventListener('click', () => this.exitToHome());
  }

  private bindHomeEvents(): void {
    this.root.querySelector('#btn-home-sound')?.addEventListener('click', () => {
      const muted = sound.toggleMute();
      const btn = this.root.querySelector('#btn-home-sound');
      if (btn) btn.innerHTML = muted ? icons.soundOff() : icons.soundOn();
      this.showGlobalToast(muted ? '已静音' : '已开启音效');
    });

    this.root.querySelector('#btn-go-local')?.addEventListener('click', () => {
      this.screen = 'local_setup';
      this.renderScreen();
    });

    this.root.querySelector('#btn-go-online')?.addEventListener('click', () => {
      this.screen = 'online_entry';
      this.renderScreen();
    });

    const codeInput = this.root.querySelector<HTMLInputElement>('#home-room-code');
    codeInput?.addEventListener('input', () => {
      this.joinCodeInput = codeInput.value.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
      codeInput.value = this.joinCodeInput;
    });

    this.root.querySelector('#btn-home-quick-join')?.addEventListener('click', () => {
      this.requestJoinRoom(this.joinCodeInput);
    });
  }

  private bindLocalSetupEvents(): void {
    this.root.querySelector('#btn-back-home')?.addEventListener('click', () => {
      this.screen = 'home';
      this.renderScreen();
    });

    this.root.querySelectorAll<HTMLElement>('[data-local-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.localMode as GameMode | undefined;
        if (mode === 'snooker' || mode === 'demon') {
          this.localMode = mode;
          this.renderScreen();
        }
      });
    });

    this.root.querySelector('#btn-local-random-demon')?.addEventListener('click', () => {
      this.randomizeLocalDemonRoles();
      this.renderScreen();
    });

    this.root.querySelectorAll<HTMLElement>('[data-local-set-demon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.localSetDemon);
        this.setLocalDemonIndex(idx);
        this.renderScreen();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-local-move-warrior]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const slot = Number(btn.dataset.localMoveWarrior);
        const dir = Number(btn.dataset.dir);
        const nextSlot = slot + dir;
        if (nextSlot < 0 || nextSlot >= this.localWarriorOrderIndices.length) return;
        const arr = [...this.localWarriorOrderIndices] as [number, number, number];
        [arr[slot], arr[nextSlot]] = [arr[nextSlot], arr[slot]];
        this.localWarriorOrderIndices = arr;
        this.renderScreen();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-bo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.localBoX = Number(btn.dataset.bo) as BoOption;
        this.renderScreen();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-cycle-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.cycleStyle);
        const cur = this.localPlayersConfig[idx].styleId;
        const curIdx = CAP_STYLES.findIndex((s) => s.id === cur);
        this.localPlayersConfig[idx].styleId =
          CAP_STYLES[(curIdx + 1) % CAP_STYLES.length].id;
        this.renderScreen();
      });
    });

    this.root
      .querySelectorAll<HTMLInputElement>('[data-player-name]')
      .forEach((input) => {
        input.addEventListener('input', () => {
          const idx = Number(input.dataset.playerName);
          this.localPlayersConfig[idx].name = input.value;
        });
      });

    this.root.querySelector('#btn-start-local')?.addEventListener('click', () => {
      sound.unlock();
      this.startLocalMatch();
    });
  }

  private bindOnlineEntryEvents(): void {
    this.root.querySelector('#btn-back-home')?.addEventListener('click', () => {
      if (this.pendingRoomAction === 'matching') {
        this.requestCancelMatchmaking('home');
        return;
      }
      setRoomCodeInUrl(null);
      this.screen = 'home';
      this.renderScreen();
    });

    const nameInput = this.root.querySelector<HTMLInputElement>('#online-my-name');
    nameInput?.addEventListener('input', () => {
      this.myName = nameInput.value;
      this.saveProfile();
    });

    this.root.querySelectorAll<HTMLElement>('[data-pick-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.myStyleId = btn.dataset.pickStyle!;
        this.saveProfile();
        this.renderScreen();
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-online-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.onlineMode as GameMode | undefined;
        if (mode === 'snooker' || mode === 'demon') {
          this.onlineCreateMode = mode;
          this.renderScreen();
        }
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-online-bo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.onlineBoX = Number(btn.dataset.onlineBo) as BoOption;
        this.renderScreen();
      });
    });

    const codeInput = this.root.querySelector<HTMLInputElement>('#online-join-code');
    codeInput?.addEventListener('input', () => {
      this.joinCodeInput = codeInput.value.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
      codeInput.value = this.joinCodeInput;
    });

    this.root.querySelectorAll<HTMLElement>('[data-matchmaking-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.pendingRoomAction !== 'none') return;
        const mode = btn.dataset.matchmakingMode;
        if (mode === 'snooker' || mode === 'demon') {
          this.matchmakingMode = mode;
          this.renderScreen();
        }
      });
    });

    this.root.querySelector('#btn-start-matchmaking')?.addEventListener('click', () => {
      this.requestMatchmaking();
    });

    this.root.querySelector('#btn-cancel-matchmaking')?.addEventListener('click', () => {
      this.requestCancelMatchmaking('online_entry');
    });

    this.root.querySelector('#btn-create-room')?.addEventListener('click', () => {
      this.requestCreateRoom();
    });

    this.root.querySelector('#btn-join-room')?.addEventListener('click', () => {
      this.requestJoinRoom(this.joinCodeInput);
    });
  }

  private bindOnlineLobbyEvents(): void {
    this.root.querySelector('#btn-leave-room')?.addEventListener('click', () => {
      this.clearPendingRoomAction(false);
      this.network.send({ type: 'leave_room' });
      this.network.disconnect();
      this.room = null;
      this.myPlayerId = null;
      setRoomCodeInUrl(null);
      this.screen = 'home';
      this.renderScreen();
    });

    this.root
      .querySelector('#btn-copy-invite')
      ?.addEventListener('click', () => this.copyInviteForCurrentRoom());

    this.root
      .querySelector('#btn-show-poster')
      ?.addEventListener('click', () => this.openInvitePosterModal());

    this.root.querySelectorAll<HTMLElement>('[data-lobby-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const styleId = btn.dataset.lobbyStyle!;
        this.myStyleId = styleId;
        this.saveProfile();
        this.network.send({ type: 'update_profile', styleId });
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-lobby-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.lobbyMode as GameMode | undefined;
        if (mode === 'snooker' || mode === 'demon') {
          this.network.send({ type: 'set_mode', mode });
        }
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-lobby-bo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const boX = Number(btn.dataset.lobbyBo) as BoOption;
        this.network.send({ type: 'set_bo', boX });
      });
    });

    this.root.querySelector('#btn-lobby-random-demon')?.addEventListener('click', () => {
      this.network.send({ type: 'set_demon_roles', randomize: true });
    });

    this.root.querySelectorAll<HTMLElement>('[data-lobby-set-demon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const demonPlayerId = btn.dataset.lobbySetDemon;
        if (demonPlayerId) {
          this.network.send({ type: 'set_demon_roles', demonPlayerId });
        }
      });
    });

    this.root.querySelectorAll<HTMLElement>('[data-lobby-move-warrior]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.room?.demonConfig) return;
        const slot = Number(btn.dataset.lobbyMoveWarrior);
        const dir = Number(btn.dataset.dir);
        const order = [...this.room.demonConfig.warriorOrder];
        const nextSlot = slot + dir;
        if (nextSlot < 0 || nextSlot >= order.length) return;
        [order[slot], order[nextSlot]] = [order[nextSlot], order[slot]];
        this.network.send({ type: 'set_demon_roles', warriorOrder: order });
      });
    });

    this.root.querySelector('#btn-toggle-ready')?.addEventListener('click', () => {
      this.network.send({ type: 'toggle_ready' });
    });

    this.root.querySelectorAll<HTMLElement>('[data-kick-player]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const playerId = btn.dataset.kickPlayer;
        if (playerId) {
          this.network.send({ type: 'kick_player', playerId });
        }
      });
    });

    this.root.querySelector('#btn-start-online')?.addEventListener('click', () => {
      sound.unlock();
      this.network.send({ type: 'start_game' });
    });
  }

  private bindGameEvents(): void {
    const arenaWrap = this.root.querySelector<HTMLElement>('#arena-wrap');
    const canvas = this.root.querySelector<HTMLCanvasElement>('#arena-canvas');
    if (!arenaWrap || !canvas) return;

    this.domDialCluster = this.root.querySelector('#dial-cluster');
    this.domFanFill = this.root.querySelector<SVGPathElement>('#fan-power-fill');
    this.domFanNeedle = this.root.querySelector<SVGLineElement>('#fan-power-needle');
    this.domFanNeedleShadow = this.root.querySelector<SVGLineElement>('#fan-power-needle-shadow');
    this.domFanBadge = this.root.querySelector('#fan-power-badge');
    this.domCancelPill = this.root.querySelector('#btn-cancel-shot');
    this.domAngleReadout = this.root.querySelector('#aim-angle-readout');
    this.domFireBtn = this.root.querySelector('#btn-fire-hold');
    this.domFireMain = this.root.querySelector('#fire-btn-main');
    this.domFireSub = this.root.querySelector('#fire-btn-sub');
    this.domTurnHint = this.root.querySelector('#turn-hint');
    this.domArenaToast = this.root.querySelector('#arena-toast');
    this.domEmojiBubbles = this.root.querySelector('#emoji-bubbles');
    this.domEmojiTray = this.root.querySelector('#emoji-tray');

    this.renderer = new TableRenderer(canvas);
    const doResize = () => {
      if (!this.renderer) return;
      const rect = arenaWrap.getBoundingClientRect();
      this.renderer.resize(Math.max(240, rect.width), Math.max(200, rect.height));
    };
    doResize();
    this.resizeObserver = new ResizeObserver(doResize);
    this.resizeObserver.observe(arenaWrap);

    this.root.querySelector('#btn-toggle-emoji')?.addEventListener('click', (e) => {
      e.stopPropagation();
      sound.unlock();
      this.emojiPickerOpen = !this.emojiPickerOpen;
      this.domEmojiTray?.classList.toggle('open', this.emojiPickerOpen);
    });

    this.root.querySelectorAll<HTMLElement>('[data-send-emoji]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.sendEmoji as EmojiId | undefined;
        if (id) {
          this.sendEmojiReaction(id);
        }
      });
    });

    this.root.querySelector('#btn-foul-reset')?.addEventListener('click', () => {
      this.submitFoulDecision('reset');
    });

    this.root.querySelector('#btn-foul-keep')?.addEventListener('click', () => {
      this.submitFoulDecision('keep');
    });

    this.root.querySelector('#btn-forfeit-resnooker')?.addEventListener('click', () => {
      this.submitResnookerForfeit();
    });

    this.root.querySelectorAll<HTMLElement>('[data-rps-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const choice = btn.dataset.rpsChoice as RpsChoice | undefined;
        if (choice === 'rock' || choice === 'paper' || choice === 'scissors') {
          this.submitRpsChoice(choice);
        }
      });
    });

    this.root.querySelector('#btn-rps-random')?.addEventListener('click', () => {
      this.runLocalRandomRps();
    });

    this.root.querySelector('#btn-rps-dismiss')?.addEventListener('click', () => {
      this.dismissRpsReveal();
    });

    this.root.querySelectorAll<HTMLElement>('[data-demon-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.demonPreset as DemonSetupPreset | undefined;
        if (preset) {
          this.applyDemonSetupPreset(preset);
        }
      });
    });

    this.root.querySelector('#btn-confirm-demon-setup')?.addEventListener('click', () => {
      this.submitDemonSetupConfirm();
    });

    this.root.querySelector('#btn-confirm-demon-revive')?.addEventListener('click', () => {
      this.submitDemonReviveConfirm();
    });

    this.root.querySelector('#btn-sound-toggle')?.addEventListener('click', () => {
      const muted = sound.toggleMute();
      const btn = this.root.querySelector('#btn-sound-toggle');
      if (btn) btn.innerHTML = muted ? icons.soundOff() : icons.soundOn();
      this.showGlobalToast(muted ? '已静音' : '已开启音效');
    });

    this.root.querySelector('#btn-open-tuning')?.addEventListener('click', () => {
      this.activeModal = 'tuning';
      this.renderScreen();
    });

    this.root.querySelector('#btn-show-poster')?.addEventListener('click', () => {
      this.openInvitePosterModal();
    });

    this.root.querySelector('#btn-exit-game')?.addEventListener('click', () => {
      if (confirm('确定要退出当前对局返回主页吗？')) {
        this.exitToHome();
      }
    });

    // ---- Canvas Aiming ONLY (Orbit Handle drag OR direct touch drag; never misfires on release!) ----
    const applyCanvasAim = (clientX: number, clientY: number) => {
      if (!this.renderer) return;
      const cap = this.getActiveCap();
      if (!cap) return;
      const pt = this.renderer.clientToTable(clientX, clientY);
      const dx = pt.x - cap.x;
      const dy = pt.y - cap.y;
      if (Math.hypot(dx, dy) < 1.2) return;

      if (this.canvasAimMode === 'handle') {
        // Slingshot back-handle: handle sits behind the cap, so firing angle is opposite handle
        this.aimAngle = Math.atan2(-dy, -dx);
      } else {
        this.aimAngle = Math.atan2(dy, dx);
      }
      this.updateDynamicDeckUI();
      this.broadcastAimIfNeeded(false);
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (!this.renderer || !this.game) return;

      // 1. Demon Setup Phase: pick up & drag any of the 4 caps along bottom baseline
      if (this.canControlDemonSetup()) {
        e.preventDefault();
        const pt = this.renderer.clientToTable(e.clientX, e.clientY);
        let picked: CapState | null = null;
        let bestDist = Infinity;
        for (const c of this.demonSetupCaps) {
          const d = Math.hypot(pt.x - c.x, pt.y - c.y);
          if (d < bestDist && d <= this.game.physics.capRadius + 3.8) {
            bestDist = d;
            picked = c;
          }
        }
        if (picked) {
          canvas.setPointerCapture(e.pointerId);
          this.demonSetupPointerId = e.pointerId;
          this.demonSetupDraggingCapId = picked.playerId;
        }
        return;
      }

      // 2. Demon Revive Placement Phase: tap or drag anywhere on desk to select landing spot
      if (this.canControlDemonRevive()) {
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        this.demonRevivePointerId = e.pointerId;
        const pt = this.renderer.clientToTable(e.clientX, e.clientY);
        const r = this.game.physics.capRadius;
        this.demonReviveSpot = {
          x: Math.max(r, Math.min(80 - r, pt.x)),
          y: Math.max(r, Math.min(60 - r, pt.y)),
        };
        this.updateDemonReviveDeckUI();
        return;
      }

      // 3. Playing Phase: Orbit handle or direct touch aiming
      if (!this.canControlCurrentTurn()) return;
      e.preventDefault();
      const cap = this.getActiveCap();
      if (!cap) return;

      canvas.setPointerCapture(e.pointerId);
      this.canvasAimPointerId = e.pointerId;

      const pt = this.renderer.clientToTable(e.clientX, e.clientY);
      const hx = cap.x - Math.cos(this.aimAngle) * AIM_HANDLE_DIST_CM;
      const hy = cap.y - Math.sin(this.aimAngle) * AIM_HANDLE_DIST_CM;
      const distToHandle = Math.hypot(pt.x - hx, pt.y - hy);

      this.canvasAimMode = distToHandle <= 9.5 ? 'handle' : 'direct';
      applyCanvasAim(e.clientX, e.clientY);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!this.renderer || !this.game) return;

      if (
        this.demonSetupPointerId === e.pointerId &&
        this.demonSetupDraggingCapId &&
        this.canControlDemonSetup()
      ) {
        e.preventDefault();
        const pt = this.renderer.clientToTable(e.clientX, e.clientY);
        const snapped = snapDemonSetupCapPosition(
          this.demonSetupCaps,
          this.demonSetupDraggingCapId,
          pt.x,
          pt.y,
          this.game.physics,
        );
        const target = this.demonSetupCaps.find(
          (c) => c.playerId === this.demonSetupDraggingCapId,
        );
        if (target) {
          target.x = snapped.x;
          target.y = snapped.y;
          this.updateDemonSetupDeckUI();
          this.broadcastDemonSetupPreview(false);
        }
        return;
      }

      if (this.demonRevivePointerId === e.pointerId && this.canControlDemonRevive()) {
        e.preventDefault();
        const pt = this.renderer.clientToTable(e.clientX, e.clientY);
        const r = this.game.physics.capRadius;
        this.demonReviveSpot = {
          x: Math.max(r, Math.min(80 - r, pt.x)),
          y: Math.max(r, Math.min(60 - r, pt.y)),
        };
        this.updateDemonReviveDeckUI();
        return;
      }

      if (
        this.canvasAimPointerId !== e.pointerId ||
        this.canvasAimMode === 'none' ||
        !this.canControlCurrentTurn()
      ) {
        return;
      }
      e.preventDefault();
      applyCanvasAim(e.clientX, e.clientY);
    });

    const endCanvasAim = (e: PointerEvent) => {
      if (this.demonSetupPointerId === e.pointerId) {
        this.demonSetupPointerId = null;
        this.demonSetupDraggingCapId = null;
        this.broadcastDemonSetupPreview(true);
      }
      if (this.demonRevivePointerId === e.pointerId) {
        this.demonRevivePointerId = null;
      }
      if (this.canvasAimPointerId === e.pointerId) {
        this.canvasAimPointerId = null;
        this.canvasAimMode = 'none';
      }
    };
    canvas.addEventListener('pointerup', endCanvasAim);
    canvas.addEventListener('pointercancel', endCanvasAim);

    // Bottom vernier aim slider
    const aimPad = this.root.querySelector<HTMLElement>('#aim-pad-track');
    aimPad?.addEventListener('pointerdown', (e) => {
      if (!this.canControlCurrentTurn()) return;
      e.preventDefault();
      aimPad.setPointerCapture(e.pointerId);
      this.sliderPointerId = e.pointerId;
      this.sliderLastX = e.clientX;
    });
    aimPad?.addEventListener('pointermove', (e) => {
      if (this.sliderPointerId !== e.pointerId || !this.canControlCurrentTurn()) return;
      e.preventDefault();
      const dx = e.clientX - this.sliderLastX;
      this.sliderLastX = e.clientX;
      this.aimAngle += dx * 0.0085;
      this.updateDynamicDeckUI();
      this.broadcastAimIfNeeded(false);
    });
    const endSlider = (e: PointerEvent) => {
      if (this.sliderPointerId === e.pointerId) {
        this.sliderPointerId = null;
      }
    };
    aimPad?.addEventListener('pointerup', endSlider);
    aimPad?.addEventListener('pointercancel', endSlider);

    this.root.querySelector('#btn-nudge-left')?.addEventListener('click', () => {
      if (!this.canControlCurrentTurn()) return;
      this.aimAngle -= Math.PI / 180;
      this.updateDynamicDeckUI();
      this.broadcastAimIfNeeded(true);
    });
    this.root.querySelector('#btn-nudge-right')?.addEventListener('click', () => {
      if (!this.canControlCurrentTurn()) return;
      this.aimAngle += Math.PI / 180;
      this.updateDynamicDeckUI();
      this.broadcastAimIfNeeded(true);
    });

    // ---- Fan-Shaped Power Gauge + Pop-up Cancel Pill ----
    const fireBtn = this.domFireBtn;
    const isOverCancelTarget = (clientX: number, clientY: number): boolean => {
      if (this.domCancelPill) {
        const cr = this.domCancelPill.getBoundingClientRect();
        const pad = 14;
        if (
          clientX >= cr.left - pad &&
          clientX <= cr.right + pad &&
          clientY >= cr.top - pad &&
          clientY <= cr.bottom + pad
        ) {
          return true;
        }
      }
      if (fireBtn) {
        const br = fireBtn.getBoundingClientRect();
        const cx = br.left + br.width * 0.5;
        const cy = br.top + br.height * 0.5;
        // Also cancel if dragged clearly away from the fire button
        if (Math.hypot(clientX - cx, clientY - cy) > br.width * 1.28) {
          return true;
        }
      }
      return false;
    };

    fireBtn?.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0 || !this.canControlCurrentTurn()) return;
      e.preventDefault();
      fireBtn.setPointerCapture(e.pointerId);
      this.beginCharge(e.pointerId);
    });
    fireBtn?.addEventListener('pointermove', (e) => {
      if (!this.isCharging || this.chargePointerId !== e.pointerId) return;
      this.cancelHover = isOverCancelTarget(e.clientX, e.clientY);
      this.updateDynamicDeckUI();
    });
    fireBtn?.addEventListener('pointerup', (e) => {
      if (this.isCharging && this.chargePointerId === e.pointerId) {
        e.preventDefault();
        const shouldCancel = isOverCancelTarget(e.clientX, e.clientY);
        this.releaseCharge(shouldCancel);
      }
    });
    const cancelCapturedCharge = (e: PointerEvent) => {
      if (this.isCharging && this.chargePointerId === e.pointerId) {
        this.releaseCharge(true);
      }
    };
    fireBtn?.addEventListener('pointercancel', cancelCapturedCharge);
    fireBtn?.addEventListener('lostpointercapture', cancelCapturedCharge);

    this.updateDynamicDeckUI();
    this.startLoop();
  }

  private async copyInviteForCurrentRoom(): Promise<void> {
    if (!this.room) return;
    const host = this.room.players.find((p) => p.isHost);
    const text = buildInviteText(
      this.room.roomCode,
      this.room.boX,
      host?.name || this.myName || '好友',
      this.room.mode,
    );
    const ok = await copyTextWithFallback(text);
    this.showGlobalToast(
      ok
        ? '已复制邀请口令，快去微信粘贴发给好友'
        : `请手动分享房间号：${this.room.roomCode}`,
    );
  }

  private async openInvitePosterModal(): Promise<void> {
    if (!this.room) return;
    this.posterDataUrl = null;
    this.activeModal = 'poster';
    this.renderScreen();

    try {
      const host = this.room.players.find((p) => p.isHost);
      this.posterDataUrl = await generateInvitePosterDataUrl(
        this.room.roomCode,
        this.room.boX,
        host?.name || this.myName || '好友',
        this.room.mode,
      );
      if (this.activeModal === 'poster') {
        this.renderScreen();
      }
    } catch {
      this.showGlobalToast('海报生成失败，请复制房间号邀请');
    }
  }

  private exitToHome(): void {
    this.clearShotAckTimer();
    this.clearDemonReturnCountdown();
    this.clearRpsTimers();
    this.clearPendingRoomAction(false);
    this.cancelCharge();
    this.stopLoop();
    if (this.isOnlineGame || this.room) {
      this.network.send({ type: 'leave_room' });
      this.network.disconnect();
    }
    this.room = null;
    this.game = null;
    this.sim = null;
    this.isOnlineGame = false;
    this.activeModal = 'none';
    this.emojiPickerOpen = false;
    this.activeEmojis = [];
    setRoomCodeInUrl(null);
    this.screen = 'home';
    this.renderScreen();
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new TangaiApp(appRoot);
}
