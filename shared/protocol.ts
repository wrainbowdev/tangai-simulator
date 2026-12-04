import {
  BoOption,
  CapState,
  EmojiId,
  FoulDecision,
  GameMode,
  GameState,
  PlayerInfo,
  RpsChoice,
  ShotInput,
  ShotOutcomeSummary,
} from './types.js';
import type { CapPlacement } from './demon.js';

export interface DemonLobbyConfig {
  demonPlayerId: string | null;
  warriorOrder: string[];
}

export interface RoomSnapshot {
  roomCode: string;
  hostId: string;
  mode: GameMode;
  maxPlayers: number;
  boX: BoOption;
  status: 'lobby' | 'playing';
  players: PlayerInfo[];
  demonConfig?: DemonLobbyConfig;
  game: GameState | null;
}

export interface AimBroadcast {
  playerId: string;
  angle: number;
  charging: boolean;
  power: number;
}

export interface EmojiBroadcast {
  playerId: string;
  emojiId: EmojiId;
  sentAt: number;
}

export const MATCHMAKING_BO = 3;

export type ClientMessage =
  | {
      type: 'create_room';
      playerName: string;
      styleId: string;
      boX: BoOption;
      mode?: GameMode;
      sessionToken?: string;
    }
  | {
      type: 'join_room';
      roomCode: string;
      playerName: string;
      styleId: string;
      sessionToken?: string;
      resumeToken?: string;
    }
  | {
      type: 'join_matchmaking' | 'join_demon_matchmaking';
      playerName: string;
      styleId: string;
    }
  | {
      type: 'cancel_matchmaking';
    }
  | {
      type: 'reconnect_room';
      roomCode: string;
      sessionToken: string;
    }
  | {
      type: 'kick_player';
      playerId: string;
    }
  | {
      type: 'update_profile';
      playerName?: string;
      styleId?: string;
    }
  | {
      type: 'set_bo';
      boX: BoOption;
    }
  | {
      type: 'set_mode';
      mode: GameMode;
    }
  | {
      type: 'set_demon_roles';
      demonPlayerId?: string;
      warriorOrder?: string[];
      randomize?: boolean;
    }
  | {
      type: 'toggle_ready';
    }
  | {
      type: 'start_game';
    }
  | {
      type: 'demon_setup_preview';
      positions: CapPlacement[];
    }
  | {
      type: 'confirm_demon_setup';
      positions: CapPlacement[];
    }
  | {
      type: 'confirm_demon_revive';
      x: number;
      y: number;
    }
  | {
      type: 'rps_choice';
      choice: RpsChoice;
    }
  | {
      type: 'aim_update';
      angle: number;
      charging: boolean;
      power: number;
    }
  | {
      type: 'shoot';
      shot: ShotInput;
    }
  | {
      type: 'foul_decision';
      decision: FoulDecision;
    }
  | {
      type: 'forfeit_resnooker';
    }
  | {
      type: 'send_emoji';
      emojiId: EmojiId;
    }
  | {
      type: 'next_round';
    }
  | {
      type: 'rematch';
    }
  | {
      type: 'return_to_lobby';
    }
  | {
      type: 'leave_room';
    }
  | {
      type: 'ping';
    };

export type ServerMessage =
  | {
      type: 'room_joined';
      playerId: string;
      sessionToken: string;
      room: RoomSnapshot;
    }
  | {
      type: 'matchmaking_status';
      playerCount: number;
      maxPlayers: number;
    }
  | {
      type: 'matchmaking_cancelled';
    }
  | {
      type: 'room_updated';
      room: RoomSnapshot;
    }
  | {
      type: 'aim_broadcast';
      aim: AimBroadcast;
    }
  | {
      type: 'demon_setup_broadcast';
      positions: CapPlacement[];
    }
  | {
      type: 'emoji_broadcast';
      reaction: EmojiBroadcast;
    }
  | {
      type: 'shot_executed';
      shooterId: string;
      shot: ShotInput;
      initialCaps: CapState[];
      hollowObstacleForCapId?: string | null;
      ghostCapId?: string | null;
      outcome: ShotOutcomeSummary;
      nextState: GameState;
    }
  | {
      type: 'error';
      code: string;
      message: string;
    }
  | {
      type: 'pong';
    };
