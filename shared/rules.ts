import {
  BoOption,
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  FOUL_POINTS,
  FoulDecision,
  GameState,
  KNOCKOFF_POINTS,
  PhysicsConfig,
  PlayerInfo,
  RESNOOKER_MISS_POINTS,
  RpsChoice,
  RpsRoundResult,
  RpsState,
  ShotInput,
  ShotOutcomeSummary,
  TARGET_POINTS,
} from './types.js';
import { cloneCaps, FullShotSimulation, simulateFullShot } from './physics.js';

export interface SpawnPoint {
  x: number;
  y: number;
}

/**
 * Symmetric 1v1 starting formation on the 80x60cm table.
 * Center obstacle is at (40, 30) with radius 6cm (diameter 12cm); caps have radius 3.2cm.
 * y = 42 gives clear direct line-of-sight (12cm > 9.2cm combined radius) for the mandatory
 * opening touch, while sitting near the side-gap zone so excessive power risks knocking the opponent off.
 */
export function getSpawnPoints(): SpawnPoint[] {
  return [
    { x: 20, y: 42 },
    { x: 60, y: 42 },
  ];
}

export function createCapsForTable(
  players: PlayerInfo[],
  roundNumber: number,
  rackNumber = 1,
): CapState[] {
  const slots = getSpawnPoints();
  const offset = (roundNumber + rackNumber) % 2;

  return players.slice(0, 2).map((player, idx) => {
    const slot = slots[(idx + offset) % slots.length];
    return {
      playerId: player.id,
      x: slot.x,
      y: slot.y,
      vx: 0,
      vy: 0,
      angle: ((idx + roundNumber + rackNumber) * 0.9) % (Math.PI * 2),
      omega: 0,
      alive: true,
    };
  });
}

export function getTargetWins(boX: BoOption): number {
  return Math.floor(boX / 2) + 1;
}

export function isPlayerOpeningShot(
  state: Pick<GameState, 'isOpeningShot' | 'currentTurnPlayerId'>,
  playerId: string,
): boolean {
  return state.isOpeningShot && state.currentTurnPlayerId === playerId;
}

export function isPlayerSecondNoKillShot(
  state: Pick<GameState, 'isOpeningShot' | 'isSecondOpeningNoKill' | 'currentTurnPlayerId'>,
  playerId: string,
): boolean {
  return (
    !state.isOpeningShot &&
    Boolean(state.isSecondOpeningNoKill) &&
    state.currentTurnPlayerId === playerId
  );
}

export function isValidRpsChoice(value: unknown): value is RpsChoice {
  return value === 'rock' || value === 'paper' || value === 'scissors';
}

/** Returns 1 if `a` beats `b`, -1 if `b` beats `a`, 0 on draw. */
export function compareRpsChoices(a: RpsChoice, b: RpsChoice): 1 | -1 | 0 {
  if (a === b) return 0;
  if (
    (a === 'rock' && b === 'scissors') ||
    (a === 'scissors' && b === 'paper') ||
    (a === 'paper' && b === 'rock')
  ) {
    return 1;
  }
  return -1;
}

export function createInitialRpsState(): RpsState {
  return {
    round: 1,
    submittedPlayerIds: [],
    choices: {},
    lastResult: null,
    winnerId: null,
  };
}

export function sanitizeGameStateForViewer(
  state: GameState,
  viewerPlayerId?: string,
): GameState {
  if (state.phase !== 'rps' || !state.rps || state.rps.winnerId) {
    return state;
  }
  const ownChoice = viewerPlayerId ? state.rps.choices[viewerPlayerId] : undefined;
  const maskedChoices: Partial<Record<string, RpsChoice>> =
    viewerPlayerId && ownChoice ? { [viewerPlayerId]: ownChoice } : {};
  return {
    ...state,
    rps: {
      ...state.rps,
      submittedPlayerIds: [...state.rps.submittedPlayerIds],
      choices: maskedChoices,
    },
  };
}

export function createMatchState(
  players: PlayerInfo[],
  boX: BoOption,
  physics: PhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): GameState {
  if (players.length !== 2) {
    throw new Error('1v1 mode requires exactly 2 players');
  }

  const cleanPlayers = players.map((p) => ({
    ...p,
    wins: 0,
    score: 0,
  }));

  return {
    mode: 'snooker',
    boX,
    targetWins: getTargetWins(boX),
    targetPoints: TARGET_POINTS,
    roundNumber: 1,
    roundAttempt: 1,
    rackNumber: 1,
    phase: 'rps',
    players: cleanPlayers,
    caps: createCapsForTable(cleanPlayers, 1, 1),
    isOpeningShot: true,
    isSecondOpeningNoKill: false,
    inResnooker: false,
    resnookerCaps: null,
    resnookerMissCount: 0,
    pendingFoul: null,
    rps: createInitialRpsState(),
    openingStarterPlayerId: undefined,
    currentTurnPlayerId: cleanPlayers[0].id,
    shotsRemaining: 1,
    lastOutcome: null,
    physics: { ...physics },
  };
}

export function resolveRpsChoice(
  state: GameState,
  playerId: string,
  choice: RpsChoice,
): GameState {
  if (state.mode !== 'snooker' || state.phase !== 'rps' || !state.rps) {
    throw new Error('Not currently in opening RPS phase');
  }
  if (!state.players.some((p) => p.id === playerId)) {
    throw new Error('Player is not in this match');
  }
  if (!isValidRpsChoice(choice)) {
    throw new Error('Invalid RPS choice');
  }
  if (state.rps.submittedPlayerIds.includes(playerId)) {
    return state;
  }

  const nextSubmitted = [...state.rps.submittedPlayerIds, playerId];
  const nextChoices: Partial<Record<string, RpsChoice>> = {
    ...state.rps.choices,
    [playerId]: choice,
  };

  if (nextSubmitted.length < 2) {
    return {
      ...state,
      rps: {
        ...state.rps,
        submittedPlayerIds: nextSubmitted,
        choices: nextChoices,
      },
    };
  }

  const [p0, p1] = state.players;
  const c0 = nextChoices[p0.id];
  const c1 = nextChoices[p1.id];
  if (!c0 || !c1) {
    throw new Error('Missing RPS choices for 1v1 players');
  }

  const cmp = compareRpsChoices(c0, c1);
  if (cmp === 0) {
    const lastResult: RpsRoundResult = {
      round: state.rps.round,
      choices: { [p0.id]: c0, [p1.id]: c1 },
      winnerId: null,
    };
    return {
      ...state,
      phase: 'rps',
      rps: {
        round: state.rps.round + 1,
        submittedPlayerIds: [],
        choices: {},
        lastResult,
        winnerId: null,
      },
    };
  }

  const winnerId = cmp > 0 ? p0.id : p1.id;
  const lastResult: RpsRoundResult = {
    round: state.rps.round,
    choices: { [p0.id]: c0, [p1.id]: c1 },
    winnerId,
  };

  return {
    ...state,
    phase: 'playing',
    openingStarterPlayerId: winnerId,
    currentTurnPlayerId: winnerId,
    isOpeningShot: true,
    isSecondOpeningNoKill: false,
    rps: {
      round: state.rps.round,
      submittedPlayerIds: [p0.id, p1.id],
      choices: { [p0.id]: c0, [p1.id]: c1 },
      lastResult,
      winnerId,
    },
  };
}

export function startNextRound(state: GameState): GameState {
  const nextRoundNumber = state.roundNumber + 1;
  const starterIdx = state.openingStarterPlayerId
    ? state.players.findIndex((p) => p.id === state.openingStarterPlayerId)
    : 0;
  const baseIdx = starterIdx >= 0 ? starterIdx : 0;
  const firstPlayerIdx = (baseIdx + nextRoundNumber - 1) % state.players.length;
  const resetPlayers = state.players.map((p) => ({
    ...p,
    score: 0,
  }));

  return {
    ...state,
    roundNumber: nextRoundNumber,
    roundAttempt: 1,
    rackNumber: 1,
    phase: 'playing',
    players: resetPlayers,
    caps: createCapsForTable(resetPlayers, nextRoundNumber, 1),
    isOpeningShot: true,
    isSecondOpeningNoKill: false,
    inResnooker: false,
    resnookerCaps: null,
    resnookerMissCount: 0,
    pendingFoul: null,
    currentTurnPlayerId: resetPlayers[firstPlayerIdx].id,
    shotsRemaining: 1,
    lastOutcome: null,
  };
}

export interface AppliedShotResult {
  nextState: GameState;
  simulation: FullShotSimulation;
  outcome: ShotOutcomeSummary;
}

function awardPointsAndCheckWin(
  state: GameState,
  nextPlayers: PlayerInfo[],
  recipientId: string,
  points: number,
): {
  phase: 'playing' | 'round_over' | 'match_over';
  roundWinnerId: string | null;
  matchWinnerId: string | null;
} {
  const recipient = nextPlayers.find((p) => p.id === recipientId)!;
  recipient.score += points;

  if (recipient.score >= state.targetPoints) {
    recipient.wins += 1;
    if (recipient.wins >= state.targetWins) {
      return {
        phase: 'match_over',
        roundWinnerId: recipient.id,
        matchWinnerId: recipient.id,
      };
    }
    return {
      phase: 'round_over',
      roundWinnerId: recipient.id,
      matchWinnerId: null,
    };
  }

  return {
    phase: 'playing',
    roundWinnerId: null,
    matchWinnerId: null,
  };
}

/**
 * Resolve a player's shot according to the 1v1 21-point Snooker rules:
 * - Opening shot: MUST touch opponent cap, MUST NOT knock opponent off (or fall off).
 *   - Any opening error (knocking opponent off, missing opponent, or falling off):
 *     0 points awarded, restore to opening positions and shooter retries the opening shot.
 *   - Touching opponent without knocking off: legal opening -> normal turn passes to opponent.
 * - Normal turn: MUST touch opponent cap.
 *   - Knocking opponent off (shooter stays alive): shooter +5 pts, reset to opening positions (victim breaks).
 *   - Touching opponent (both alive): legal shot -> turn passes to opponent (clears resnooker).
 *   - Missing opponent (both alive): foul -> opponent +1 pt (same +1 pt on resnooker retries), enters `foul_decision`:
 *     opponent chooses 不复位 (keep & take turn) or 复位 (restore & shooter must 重解 or forfeit +5 pts to reset).
 *   - Shooter falls off while opponent survives: opponent +5 pts, reset to opening positions.
 *   - Both fall off simultaneously (normal shot): 0 pts, reset to opening positions.
 * - First player to reach 21 points wins the round (BO(X) overall).
 */
export function resolveSnookerShot(
  state: GameState,
  shooterId: string,
  shot: ShotInput,
): AppliedShotResult {
  if (state.phase !== 'playing') {
    throw new Error('Cannot shoot when game phase is not playing');
  }
  if (state.currentTurnPlayerId !== shooterId) {
    throw new Error('Not this player turn');
  }

  const nextPlayers = state.players.map((p) => ({ ...p }));
  const shooter = nextPlayers.find((p) => p.id === shooterId);
  const opponent = nextPlayers.find((p) => p.id !== shooterId);
  if (!shooter || !opponent) {
    throw new Error('Invalid 1v1 players');
  }

  const preShotCaps = cloneCaps(state.caps).map((c) => ({
    ...c,
    vx: 0,
    vy: 0,
    omega: 0,
    alive: true,
    breachedSideGap: undefined,
    falling: undefined,
  }));

  const simulation = simulateFullShot(state.caps, shooterId, shot, state.physics);
  const postCaps = simulation.finalCaps;
  const shooterAlive = postCaps.find((c) => c.playerId === shooterId)?.alive ?? false;
  const opponentAlive = postCaps.find((c) => c.playerId === opponent.id)?.alive ?? false;
  const hitOpponent = simulation.hitOpponentCap;
  const isOpening = state.isOpeningShot;
  const isSecondNoKill = !isOpening && Boolean(state.isSecondOpeningNoKill);

  let phase: GameState['phase'] = 'playing';
  let nextCaps: CapState[] = postCaps;
  let nextRackNumber = state.rackNumber;
  let nextIsOpening = false;
  let nextIsSecondOpeningNoKill = false;
  let nextInResnooker = false;
  let nextResnookerCaps: CapState[] | null = null;
  let nextResnookerMissCount = 0;
  let nextPendingFoul: GameState['pendingFoul'] = null;
  let nextTurnPlayerId: string | null = opponent.id;

  let foul = false;
  let pointsAwardedToId: string | null = null;
  let pointsAwarded = 0;
  let restoredToPreShot = false;
  let tableResetToDefault = false;
  let awaitingFoulDecision = false;
  let roundWinnerId: string | null = null;
  let matchWinnerId: string | null = null;
  let message = '';

  if (isOpening) {
    if (hitOpponent && !opponentAlive) {
      // Opening foul: knocked opponent off -> 0 pts, restore & re-shoot opening
      foul = true;
      nextCaps = preShotCaps;
      nextIsOpening = true;
      nextTurnPlayerId = shooterId;
      restoredToPreShot = true;
      message = `开局不能击落对方！不计分，已复位请 ${shooter.name} 重新开球`;
    } else if (!shooterAlive) {
      // Opening self-fall -> 0 pts, restore & re-shoot opening
      foul = true;
      nextCaps = preShotCaps;
      nextIsOpening = true;
      nextTurnPlayerId = shooterId;
      restoredToPreShot = true;
      message = `开局落桌失误！不计分，已复位请 ${shooter.name} 重新开球`;
    } else if (!hitOpponent) {
      // Opening miss -> 0 pts, restore & re-shoot opening
      foul = true;
      nextCaps = preShotCaps;
      nextIsOpening = true;
      nextTurnPlayerId = shooterId;
      restoredToPreShot = true;
      message = `开局必须碰到对方！不计分，已复位请 ${shooter.name} 重新开球`;
    } else {
      // Legal opening shot: touched opponent & both caps stay on table
      // Second player's first shot of this rack is also no-kill!
      nextCaps = postCaps;
      nextIsOpening = false;
      nextIsSecondOpeningNoKill = true;
      nextTurnPlayerId = opponent.id;
      message = `${shooter.name} 开局碰盖成功，轮到 ${opponent.name}（首轮禁杀）`;
    }
  } else {
    // Normal turn (or second player's first no-kill shot of the rack)
    if (isSecondNoKill && hitOpponent && !opponentAlive) {
      // Second player first-turn no-kill violation -> 0 pts, restore pre-shot caps & retry
      foul = true;
      nextCaps = preShotCaps;
      nextIsOpening = false;
      nextIsSecondOpeningNoKill = true;
      nextInResnooker = state.inResnooker;
      nextResnookerCaps = state.resnookerCaps ? cloneCaps(state.resnookerCaps) : null;
      nextResnookerMissCount = state.resnookerMissCount;
      nextTurnPlayerId = shooterId;
      restoredToPreShot = true;
      message = `首轮后手不能击落对方！不计分，已复位请 ${shooter.name} 重新弹盖`;
    } else if (hitOpponent && !opponentAlive && shooterAlive) {
      // Clean knockoff -> shooter +5 pts!
      pointsAwardedToId = shooterId;
      pointsAwarded = KNOCKOFF_POINTS;
      const winCheck = awardPointsAndCheckWin(state, nextPlayers, shooterId, KNOCKOFF_POINTS);
      phase = winCheck.phase;
      roundWinnerId = winCheck.roundWinnerId;
      matchWinnerId = winCheck.matchWinnerId;

      if (phase === 'playing') {
        nextRackNumber += 1;
        nextCaps = createCapsForTable(nextPlayers, state.roundNumber, nextRackNumber);
        nextIsOpening = true;
        nextTurnPlayerId = opponent.id;
        tableResetToDefault = true;
        message = `漂亮！${shooter.name} 击落对手 +${KNOCKOFF_POINTS} 分，回到开局位置`;
      } else {
        nextTurnPlayerId = null;
        message = `${shooter.name} 击落对手 +${KNOCKOFF_POINTS} 分，达到 ${state.targetPoints} 分赢下第 ${state.roundNumber} 局！`;
      }
    } else if (!shooterAlive && !opponentAlive) {
      // Simultaneous double fall -> 0 pts, reset table
      nextRackNumber += 1;
      nextCaps = createCapsForTable(nextPlayers, state.roundNumber, nextRackNumber);
      nextIsOpening = true;
      nextTurnPlayerId = opponent.id;
      tableResetToDefault = true;
      message = `同归于尽！双方不得分，回到开局位置由 ${opponent.name} 开球`;
    } else if (!shooterAlive && opponentAlive) {
      // Shooter fell off -> opponent +5 pts & reset table
      foul = true;
      pointsAwardedToId = opponent.id;
      pointsAwarded = KNOCKOFF_POINTS;
      const winCheck = awardPointsAndCheckWin(state, nextPlayers, opponent.id, KNOCKOFF_POINTS);
      phase = winCheck.phase;
      roundWinnerId = winCheck.roundWinnerId;
      matchWinnerId = winCheck.matchWinnerId;

      if (phase === 'playing') {
        nextRackNumber += 1;
        nextCaps = createCapsForTable(nextPlayers, state.roundNumber, nextRackNumber);
        nextIsOpening = true;
        nextTurnPlayerId = shooterId;
        tableResetToDefault = true;
        message = `${shooter.name} 不慎落桌！${opponent.name} +${KNOCKOFF_POINTS} 分，回到开局位置`;
      } else {
        nextTurnPlayerId = null;
        message = `${shooter.name} 落桌！${opponent.name} +${KNOCKOFF_POINTS} 分率先达到 ${state.targetPoints} 分获胜`;
      }
    } else if (!hitOpponent && shooterAlive && opponentAlive) {
      // Normal miss: initial miss +2 pts, resnooker miss +1 pt -> enters foul_decision
      const penalty = state.inResnooker ? RESNOOKER_MISS_POINTS : FOUL_POINTS;
      foul = true;
      pointsAwardedToId = opponent.id;
      pointsAwarded = penalty;
      const winCheck = awardPointsAndCheckWin(state, nextPlayers, opponent.id, penalty);
      phase = winCheck.phase;
      roundWinnerId = winCheck.roundWinnerId;
      matchWinnerId = winCheck.matchWinnerId;

      if (phase === 'playing') {
        phase = 'foul_decision';
        awaitingFoulDecision = true;
        nextCaps = postCaps;
        nextIsOpening = false;
        nextTurnPlayerId = opponent.id;
        nextPendingFoul = {
          foulingPlayerId: shooterId,
          deciderPlayerId: opponent.id,
          wasOpeningShot: false,
          wasSecondOpeningNoKill: isSecondNoKill,
          preShotCaps,
          postShotCaps: cloneCaps(postCaps),
          missStreak: state.resnookerMissCount + 1,
        };
        message = state.inResnooker
          ? `重解仍未碰到！${opponent.name} 再 +${penalty} 分，请选择是否继续复位`
          : `空杆未碰对手！${opponent.name} +${penalty} 分，请 ${opponent.name} 选择复位或继续`;
      } else {
        nextTurnPlayerId = null;
        message = `空杆犯规！${opponent.name} +${penalty} 分率先达到 ${state.targetPoints} 分获胜`;
      }
    } else {
      // Legal touch, both alive -> turn passes to opponent
      nextCaps = postCaps;
      nextIsOpening = false;
      nextIsSecondOpeningNoKill = false;
      nextTurnPlayerId = opponent.id;
      message = state.inResnooker
        ? `${shooter.name} 重解成功！${isSecondNoKill ? '已解锁击杀，' : ''}轮到 ${opponent.name}`
        : isSecondNoKill
          ? `${shooter.name} 首轮碰盖成功，正式解锁击杀！轮到 ${opponent.name}`
          : `轮到 ${opponent.name} 弹盖`;
    }
  }

  const outcome: ShotOutcomeSummary = {
    shooterId,
    isOpeningShot: isOpening,
    hitOpponentCap: hitOpponent,
    foul,
    pointsAwardedToId,
    pointsAwarded,
    restoredToPreShot,
    tableResetToDefault,
    awaitingFoulDecision,
    eliminatedIds: simulation.eliminatedIds,
    roundWinnerId,
    roundDraw: false,
    matchWinnerId,
    nextTurnPlayerId,
    nextShotsRemaining: 1,
    message,
  };

  const nextState: GameState = {
    ...state,
    rackNumber: nextRackNumber,
    phase,
    players: nextPlayers,
    caps: nextCaps,
    isOpeningShot: nextIsOpening,
    isSecondOpeningNoKill: nextIsSecondOpeningNoKill,
    inResnooker: nextInResnooker,
    resnookerCaps: nextResnookerCaps,
    resnookerMissCount: nextResnookerMissCount,
    pendingFoul: nextPendingFoul,
    currentTurnPlayerId: nextTurnPlayerId ?? state.currentTurnPlayerId,
    shotsRemaining: 1,
    lastOutcome: outcome,
  };

  return {
    nextState,
    simulation,
    outcome,
  };
}

/**
 * Resolve opponent's choice after a no-touch foul:
 * - 'keep': keep current cap positions and opponent plays next.
 * - 'reset': restore pre-shot positions and force fouling player to retry ("重解") or forfeit (+5 pts).
 */
export function resolveFoulDecision(
  state: GameState,
  deciderId: string,
  decision: FoulDecision,
): GameState {
  if (state.phase !== 'foul_decision' || !state.pendingFoul) {
    throw new Error('No pending foul decision');
  }
  if (state.pendingFoul.deciderPlayerId !== deciderId) {
    throw new Error('Only the fouled opponent can decide');
  }

  const pf = state.pendingFoul;
  const decider = state.players.find((p) => p.id === deciderId)!;
  const fouler = state.players.find((p) => p.id === pf.foulingPlayerId)!;

  if (decision === 'keep') {
    const message = `${decider.name} 选择不复位，轮到 ${decider.name} 弹盖`;
    return {
      ...state,
      phase: 'playing',
      caps: cloneCaps(pf.postShotCaps),
      isOpeningShot: false,
      isSecondOpeningNoKill: false,
      inResnooker: false,
      resnookerCaps: null,
      resnookerMissCount: 0,
      pendingFoul: null,
      currentTurnPlayerId: deciderId,
      shotsRemaining: 1,
      lastOutcome: {
        shooterId: pf.foulingPlayerId,
        isOpeningShot: pf.wasOpeningShot,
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
        nextTurnPlayerId: deciderId,
        nextShotsRemaining: 1,
        message,
      },
    };
  }

  // decision === 'reset' -> restore caps and enter "重解" mode for the fouling player
  const message = `${decider.name} 选择复位，请 ${fouler.name} 重解（也可放弃 +${KNOCKOFF_POINTS} 分重开）`;
  return {
    ...state,
    phase: 'playing',
    caps: cloneCaps(pf.preShotCaps),
    isOpeningShot: pf.wasOpeningShot,
    isSecondOpeningNoKill: Boolean(pf.wasSecondOpeningNoKill),
    inResnooker: true,
    resnookerCaps: cloneCaps(pf.preShotCaps),
    resnookerMissCount: pf.missStreak,
    pendingFoul: null,
    currentTurnPlayerId: pf.foulingPlayerId,
    shotsRemaining: 1,
    lastOutcome: {
      shooterId: pf.foulingPlayerId,
      isOpeningShot: pf.wasOpeningShot,
      hitOpponentCap: false,
      foul: false,
      pointsAwardedToId: null,
      pointsAwarded: 0,
      restoredToPreShot: true,
      tableResetToDefault: false,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      nextTurnPlayerId: pf.foulingPlayerId,
      nextShotsRemaining: 1,
      message,
    },
  };
}

/**
 * During "重解" mode, the fouling player may choose to concede +5 points to the opponent
 * and reset both caps to the default opening positions.
 */
export function resolveResnookerForfeit(
  state: GameState,
  playerId: string,
): GameState {
  if (state.phase !== 'playing' || !state.inResnooker) {
    throw new Error('Not currently in resnooker mode');
  }
  if (state.currentTurnPlayerId !== playerId) {
    throw new Error('Only the current resnooker shooter can forfeit');
  }

  const nextPlayers = state.players.map((p) => ({ ...p }));
  const shooter = nextPlayers.find((p) => p.id === playerId)!;
  const opponent = nextPlayers.find((p) => p.id !== playerId)!;

  const winCheck = awardPointsAndCheckWin(state, nextPlayers, opponent.id, KNOCKOFF_POINTS);

  if (winCheck.phase !== 'playing') {
    const message = `${shooter.name} 放弃重解！${opponent.name} +${KNOCKOFF_POINTS} 分达到 ${state.targetPoints} 分赢下第 ${state.roundNumber} 局！`;
    return {
      ...state,
      phase: winCheck.phase,
      players: nextPlayers,
      inResnooker: false,
      resnookerCaps: null,
      resnookerMissCount: 0,
      pendingFoul: null,
      lastOutcome: {
        shooterId: playerId,
        isOpeningShot: state.isOpeningShot,
        hitOpponentCap: false,
        foul: true,
        pointsAwardedToId: opponent.id,
        pointsAwarded: KNOCKOFF_POINTS,
        restoredToPreShot: false,
        tableResetToDefault: false,
        awaitingFoulDecision: false,
        eliminatedIds: [],
        roundWinnerId: winCheck.roundWinnerId,
        roundDraw: false,
        matchWinnerId: winCheck.matchWinnerId,
        nextTurnPlayerId: null,
        nextShotsRemaining: 1,
        message,
      },
    };
  }

  const nextRackNumber = state.rackNumber + 1;
  const resetCaps = createCapsForTable(nextPlayers, state.roundNumber, nextRackNumber);
  const message = `${shooter.name} 放弃重解！${opponent.name} +${KNOCKOFF_POINTS} 分，回到开局位置重新开始`;

  return {
    ...state,
    rackNumber: nextRackNumber,
    phase: 'playing',
    players: nextPlayers,
    caps: resetCaps,
    isOpeningShot: true,
    isSecondOpeningNoKill: false,
    inResnooker: false,
    resnookerCaps: null,
    resnookerMissCount: 0,
    pendingFoul: null,
    currentTurnPlayerId: playerId,
    shotsRemaining: 1,
    lastOutcome: {
      shooterId: playerId,
      isOpeningShot: state.isOpeningShot,
      hitOpponentCap: false,
      foul: true,
      pointsAwardedToId: opponent.id,
      pointsAwarded: KNOCKOFF_POINTS,
      restoredToPreShot: false,
      tableResetToDefault: true,
      awaitingFoulDecision: false,
      eliminatedIds: [],
      roundWinnerId: null,
      roundDraw: false,
      matchWinnerId: null,
      nextTurnPlayerId: playerId,
      nextShotsRemaining: 1,
      message,
    },
  };
}
