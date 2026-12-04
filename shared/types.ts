export const TABLE_WIDTH = 80; // cm
export const TABLE_DEPTH = 60; // cm
export const SIDE_WALL_LENGTH = 40; // cm from back wall (y=0 to y=40)
export const WALL_POST_RADIUS = 0.4; // cm rounded tip at (0, 40) and (80, 40)

export const OBSTACLE_X = 40; // cm
export const OBSTACLE_Y = 30; // cm
export const OBSTACLE_RADIUS = 6.0; // cm (diameter 12cm — doubled!)

export const TARGET_POINTS = 21;
export const FOUL_POINTS = 1;
export const RESNOOKER_MISS_POINTS = 1;
export const KNOCKOFF_POINTS = 5;

export type GameMode = 'snooker' | 'demon';
export type DemonRole = 'demon' | 'warrior';

export const MIN_CHARGE_POWER = 0.05;
export const CHARGE_CURVE_EXPONENT = 2.0;

export const BO_OPTIONS = [1, 3, 5, 7, 9, 11, 13, 15] as const;
export type BoOption = (typeof BO_OPTIONS)[number];

export const EMOJI_REACTIONS = [
  { id: 'thumb', emoji: '👍', label: '厉害' },
  { id: 'laugh', emoji: '😂', label: '哈哈' },
  { id: 'fire', emoji: '🔥', label: '好球' },
  { id: 'sweat', emoji: '😅', label: '差点' },
  { id: 'cry', emoji: '😭', label: '救命' },
  { id: 'taunt', emoji: '😏', label: '来呀' },
] as const;

export type EmojiId = (typeof EMOJI_REACTIONS)[number]['id'];

export interface PhysicsConfig {
  capRadius: number; // cm (default 3.2 => diameter 6.4cm — doubled!)
  minSpeed: number; // cm/s at lowest nonzero power
  maxSpeed: number; // cm/s at 100% power
  powerExponent: number; // nonlinear flick response (>1 means light taps move very little)
  kineticFriction: number; // cm/s^2 Coulomb dry friction of serrated rim
  stictionThreshold: number; // cm/s below which rim-grain friction increases
  stictionMultiplier: number; // friction boost factor below stictionThreshold
  linearDrag: number; // 1/s mild speed-proportional drag
  stopSpeed: number; // cm/s snap-to-zero velocity threshold
  capRestitution: number; // cap-cap bounce elasticity (0..1)
  wallRestitution: number; // cap-wall bounce elasticity (0..1)
  obstacleRestitution: number; // cap-center-obstacle elasticity (0..1)
  sideGapThreshold: number; // cm/s outward speed needed to fly through lower side gaps (y > 40)
  chargeCycleMs: number; // ms for charge gauge 0 -> 100%
}

export const DEFAULT_PHYSICS_CONFIG: PhysicsConfig = {
  capRadius: 3.2,
  minSpeed: 12,
  maxSpeed: 360,
  powerExponent: 1.75,
  kineticFriction: 26,
  stictionThreshold: 10,
  stictionMultiplier: 1.25,
  linearDrag: 2.4,
  stopSpeed: 1.1,
  capRestitution: 0.88,
  wallRestitution: 0.82,
  obstacleRestitution: 0.85,
  sideGapThreshold: 85,
  chargeCycleMs: 1450,
};

export interface CapStyle {
  id: string;
  label: string;
  primary: string;
  rim: string;
  highlight: string;
  accent: string;
  brandMark: string;
}

export const CAP_STYLES: CapStyle[] = [
  {
    id: 'cola-red',
    label: '冰可乐红',
    primary: '#dc2626',
    rim: '#991b1b',
    highlight: '#fca5a5',
    accent: '#ffffff',
    brandMark: 'COLA',
  },
  {
    id: 'soda-blue',
    label: '海盐汽水蓝',
    primary: '#2563eb',
    rim: '#1e40af',
    highlight: '#93c5fd',
    accent: '#ffffff',
    brandMark: 'SODA',
  },
  {
    id: 'lime-green',
    label: '青柠汽水绿',
    primary: '#059669',
    rim: '#065f46',
    highlight: '#6ee7b7',
    accent: '#fef08a',
    brandMark: 'LIME',
  },
  {
    id: 'orange-gold',
    label: '橘子汽水橙',
    primary: '#ea580c',
    rim: '#9a3412',
    highlight: '#fdba74',
    accent: '#fffbeb',
    brandMark: 'FIZZ',
  },
  {
    id: 'grape-violet',
    label: '葡萄气泡紫',
    primary: '#7c3aed',
    rim: '#5b21b6',
    highlight: '#c4b5fd',
    accent: '#ffffff',
    brandMark: 'POP!',
  },
  {
    id: 'midnight-gold',
    label: '黑金特调',
    primary: '#27272a',
    rim: '#09090b',
    highlight: '#fde047',
    accent: '#facc15',
    brandMark: 'MAX',
  },
];

export interface PlayerInfo {
  id: string;
  name: string;
  styleId: string;
  wins: number;
  score: number;
  connected?: boolean;
  ready?: boolean;
  isHost?: boolean;
}

export interface CapState {
  playerId: string;
  x: number; // cm
  y: number; // cm
  vx: number; // cm/s
  vy: number; // cm/s
  angle: number; // visual rotation radians
  omega: number; // angular velocity rad/s
  alive: boolean;
  breachedSideGap?: 'left' | 'right';
  falling?: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    edge: 'bottom' | 'left' | 'right';
  };
}

export interface ShotInput {
  angle: number; // radians, 0 = +x, PI/2 = +y (downward)
  power: number; // 0..1
}

export type SimEvent =
  | {
      type: 'cap_hit';
      time: number;
      capA: string;
      capB: string;
      x: number;
      y: number;
      intensity: number;
    }
  | {
      type: 'wall_hit';
      time: number;
      capId: string;
      wall: 'top' | 'left' | 'right' | 'post' | 'lip';
      x: number;
      y: number;
      intensity: number;
    }
  | {
      type: 'obstacle_hit';
      time: number;
      capId: string;
      x: number;
      y: number;
      intensity: number;
    }
  | {
      type: 'obstacle_solidify';
      time: number;
      capId: string;
      x: number;
      y: number;
    }
  | {
      type: 'cap_fall';
      time: number;
      capId: string;
      x: number;
      y: number;
      vx: number;
      vy: number;
      edge: 'bottom' | 'left' | 'right';
    };

export type FoulDecision = 'reset' | 'keep';

export type RpsChoice = 'rock' | 'paper' | 'scissors';

export interface RpsRoundResult {
  round: number;
  choices: Record<string, RpsChoice>;
  winnerId: string | null;
}

export interface RpsState {
  round: number;
  submittedPlayerIds: string[];
  choices: Partial<Record<string, RpsChoice>>;
  lastResult: RpsRoundResult | null;
  winnerId: string | null;
}

export interface PendingFoulDecision {
  foulingPlayerId: string;
  deciderPlayerId: string;
  wasOpeningShot: boolean;
  wasSecondOpeningNoKill?: boolean;
  preShotCaps: CapState[];
  postShotCaps: CapState[];
  missStreak: number;
}

export interface DemonReviveResume {
  bigRound: number;
  slotIndex: number; // 0=demon, 1=warrior1, 2=warrior2, 3=warrior3
}

export interface DemonModeState {
  demonPlayerId: string;
  warriorOrder: [string, string, string];
  demonLives: number;
  demonMaxShots: number;
  bigRound: number;
  turnSlotIndex: number; // 0=demon, 1=warrior1, 2=warrior2, 3=warrior3
  isDemonReviveTurn: boolean;
  reviveResume: DemonReviveResume | null;
  warriorReviveBigRound: Record<string, number | null>;
  warriorRevivePlayerId: string | null;
  winnerFaction: 'demon' | 'warriors' | null;
}

export interface ShotOutcomeSummary {
  shooterId: string;
  isOpeningShot: boolean;
  hitOpponentCap: boolean;
  foul: boolean;
  pointsAwardedToId: string | null;
  pointsAwarded: number;
  restoredToPreShot: boolean;
  tableResetToDefault: boolean;
  awaitingFoulDecision: boolean;
  eliminatedIds: string[];
  roundWinnerId: string | null;
  roundDraw: boolean;
  matchWinnerId: string | null;
  winnerFaction?: 'demon' | 'warriors' | null;
  nextTurnPlayerId: string | null;
  nextShotsRemaining: number;
  message: string;
}

export type GamePhase =
  | 'rps'
  | 'demon_setup'
  | 'demon_revive_place'
  | 'playing'
  | 'foul_decision'
  | 'round_over'
  | 'match_over';

export interface GameState {
  mode: GameMode;
  boX: BoOption;
  targetWins: number;
  targetPoints: number;
  roundNumber: number;
  roundAttempt: number;
  rackNumber: number;
  phase: GamePhase;
  players: PlayerInfo[];
  caps: CapState[];
  /** True when the current turn is the opening break of a fresh/reset table (must touch opponent, must NOT knock them off) */
  isOpeningShot: boolean;
  /** True during the second player's first turn of a fresh/reset rack (normal touch rules apply, but knocking opponent off is forbidden) */
  isSecondOpeningNoKill?: boolean;
  /** True when the current shooter is in "重解" mode after opponent chose 复位 (can retry or forfeit +5 pts to reset) */
  inResnooker: boolean;
  /** Saved pre-shot caps for repeated resnooker loops */
  resnookerCaps: CapState[] | null;
  /** Number of consecutive misses in the current resnooker loop */
  resnookerMissCount: number;
  /** Pending opponent decision after a no-touch foul */
  pendingFoul: PendingFoulDecision | null;
  /** Opening Rock-Paper-Scissors state (present in snooker mode) */
  rps?: RpsState;
  /** Player ID who won opening RPS and shoots first in Round 1 (rounds alternate thereafter) */
  openingStarterPlayerId?: string;
  /** Demon mode state (present when mode === 'demon') */
  demon?: DemonModeState;
  currentTurnPlayerId: string;
  shotsRemaining: number;
  lastOutcome: ShotOutcomeSummary | null;
  physics: PhysicsConfig;
}

export interface AimPreview {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  hitType: 'none' | 'wall' | 'obstacle' | 'cap';
  hitCapId?: string;
  deflectX?: number;
  deflectY?: number;
  targetDeflectX?: number;
  targetDeflectY?: number;
}
