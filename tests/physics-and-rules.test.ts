import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BO_OPTIONS,
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  FOUL_POINTS,
  KNOCKOFF_POINTS,
  OBSTACLE_RADIUS,
  OBSTACLE_X,
  OBSTACLE_Y,
  PlayerInfo,
  SIDE_WALL_LENGTH,
  TABLE_DEPTH,
  TABLE_WIDTH,
  TARGET_POINTS,
} from '../shared/types.js';
import {
  computeOscillatingChargePower,
  normalizeShotInput,
  powerToSpeed,
  simulateFullShot,
} from '../shared/physics.js';
import {
  compareRpsChoices,
  createCapsForTable,
  createMatchState,
  getTargetWins,
  isPlayerOpeningShot,
  isPlayerSecondNoKillShot,
  resolveFoulDecision,
  resolveResnookerForfeit,
  resolveRpsChoice,
  resolveSnookerShot,
  sanitizeGameStateForViewer,
  startNextRound,
} from '../shared/rules.js';

function makePlayers(): PlayerInfo[] {
  return [
    { id: 'p1', name: 'Player 1', styleId: 'cola-red', wins: 0, score: 0 },
    { id: 'p2', name: 'Player 2', styleId: 'soda-blue', wins: 0, score: 0 },
  ];
}

function createPlayingMatch(boX: (typeof BO_OPTIONS)[number] = 3, starter: 'p1' | 'p2' = 'p1') {
  let state = createMatchState(makePlayers(), boX);
  state = resolveRpsChoice(state, 'p1', starter === 'p1' ? 'rock' : 'scissors');
  state = resolveRpsChoice(state, 'p2', starter === 'p1' ? 'scissors' : 'rock');
  return state;
}

test('doubled cap & obstacle diameters and brisk punchy damping', () => {
  assert.equal(DEFAULT_PHYSICS_CONFIG.capRadius, 3.2);
  assert.equal(OBSTACLE_RADIUS, 6.0);

  const startCap: CapState[] = [
    { playerId: 'p1', x: 20, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];

  const lightSpeed = powerToSpeed(0.15, DEFAULT_PHYSICS_CONFIG);
  const fullSpeed = powerToSpeed(1.0, DEFAULT_PHYSICS_CONFIG);
  assert.ok(fullSpeed > lightSpeed * 10, `expected strong ratio: ${lightSpeed} vs ${fullSpeed}`);

  const lightSim = simulateFullShot(startCap, 'p1', { angle: 0, power: 0.15 }, DEFAULT_PHYSICS_CONFIG);
  const lightDist = Math.hypot(lightSim.finalCaps[0].x - 20, lightSim.finalCaps[0].y - 20);
  assert.ok(lightDist > 1.0 && lightDist < 6.5, `light tap moved ${lightDist.toFixed(2)}cm`);
  assert.ok(lightSim.duration < 0.7, `light tap should settle briskly, took ${lightSim.duration.toFixed(2)}s`);

  const strongSim = simulateFullShot(startCap, 'p1', { angle: 0, power: 0.9 }, DEFAULT_PHYSICS_CONFIG);
  const strongHitWall = strongSim.events.some((e) => e.type === 'wall_hit');
  assert.ok(strongHitWall, 'strong shot across table should reach and bounce off wall');
  assert.ok(strongSim.duration < 1.8, `strong shot should settle crisply, took ${strongSim.duration.toFixed(2)}s`);
});

test('three-sided baffles & lower side-gap barrier (slow bounces, fast flies out)', () => {
  const topCaps: CapState[] = [
    { playerId: 'p1', x: 40, y: 12, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const topSim = simulateFullShot(topCaps, 'p1', { angle: -Math.PI / 2, power: 0.7 }, DEFAULT_PHYSICS_CONFIG);
  assert.equal(topSim.finalCaps[0].alive, true);
  assert.ok(topSim.events.some((e) => e.type === 'wall_hit' && e.wall === 'top'));

  const leftWallCaps: CapState[] = [
    { playerId: 'p1', x: 14, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const leftWallSim = simulateFullShot(leftWallCaps, 'p1', { angle: Math.PI, power: 0.9 }, DEFAULT_PHYSICS_CONFIG);
  assert.equal(leftWallSim.finalCaps[0].alive, true);
  assert.ok(leftWallSim.events.some((e) => e.type === 'wall_hit' && e.wall === 'left'));

  const leftSlowCaps: CapState[] = [
    { playerId: 'p1', x: 11, y: 50, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const leftSlowSim = simulateFullShot(leftSlowCaps, 'p1', { angle: Math.PI, power: 0.35 }, DEFAULT_PHYSICS_CONFIG);
  assert.equal(leftSlowSim.finalCaps[0].alive, true, 'slow cap should be blocked by side-gap lip');
  assert.ok(leftSlowSim.events.some((e) => e.type === 'wall_hit' && e.wall === 'lip'));

  const leftFastCaps: CapState[] = [
    { playerId: 'p1', x: 14, y: 50, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const leftFastSim = simulateFullShot(leftFastCaps, 'p1', { angle: Math.PI, power: 0.85 }, DEFAULT_PHYSICS_CONFIG);
  assert.equal(leftFastSim.finalCaps[0].alive, false, 'fast cap should fly out through side gap');
  assert.ok(leftFastSim.events.some((e) => e.type === 'cap_fall' && e.edge === 'left'));

  const bottomOpenCaps: CapState[] = [
    { playerId: 'p1', x: 40, y: 53, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const bottomSim = simulateFullShot(bottomOpenCaps, 'p1', { angle: Math.PI / 2, power: 0.35 }, DEFAULT_PHYSICS_CONFIG);
  assert.equal(bottomSim.finalCaps[0].alive, false);
  assert.ok(bottomSim.events.some((e) => e.type === 'cap_fall' && e.edge === 'bottom'));
});

test('center 12cm circular obstacle deflects incoming caps', () => {
  const caps: CapState[] = [
    { playerId: 'p1', x: OBSTACLE_X - 18, y: OBSTACLE_Y, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const sim = simulateFullShot(caps, 'p1', { angle: 0, power: 0.65 }, DEFAULT_PHYSICS_CONFIG);
  assert.ok(sim.events.some((e) => e.type === 'obstacle_hit'));
  assert.ok(sim.finalCaps[0].x < OBSTACLE_X - OBSTACLE_RADIUS, 'cap should bounce back left of obstacle');
});

test('1v1 opening RPS: draw re-rolls and winner shoots first in a new match', () => {
  assert.equal(compareRpsChoices('rock', 'scissors'), 1);
  assert.equal(compareRpsChoices('scissors', 'paper'), 1);
  assert.equal(compareRpsChoices('paper', 'rock'), 1);
  assert.equal(compareRpsChoices('scissors', 'rock'), -1);
  assert.equal(compareRpsChoices('rock', 'rock'), 0);

  let state = createMatchState(makePlayers(), 5);
  assert.equal(state.phase, 'rps');
  assert.equal(state.rps?.round, 1);
  assert.throws(() => resolveSnookerShot(state, 'p1', { angle: 0, power: 0.5 }));

  // P1 picks rock; viewer sanitization hides P1's choice from P2 while showing it to P1
  state = resolveRpsChoice(state, 'p1', 'rock');
  assert.equal(state.phase, 'rps');
  assert.deepEqual(state.rps?.submittedPlayerIds, ['p1']);
  const p1View = sanitizeGameStateForViewer(state, 'p1');
  const p2View = sanitizeGameStateForViewer(state, 'p2');
  assert.equal(p1View.rps?.choices.p1, 'rock');
  assert.equal(p2View.rps?.choices.p1, undefined);
  assert.deepEqual(p2View.rps?.submittedPlayerIds, ['p1']);

  // Duplicate submission by P1 does not overwrite locked choice
  state = resolveRpsChoice(state, 'p1', 'paper');
  assert.equal(state.rps?.choices.p1, 'rock');

  // P2 also picks rock -> draw, stays in rps and advances to round 2
  state = resolveRpsChoice(state, 'p2', 'rock');
  assert.equal(state.phase, 'rps');
  assert.equal(state.rps?.round, 2);
  assert.deepEqual(state.rps?.submittedPlayerIds, []);
  assert.equal(state.rps?.lastResult?.winnerId, null);
  assert.equal(state.rps?.lastResult?.round, 1);

  // Round 2: P1 picks scissors, P2 picks rock -> P2 wins RPS and shoots first!
  state = resolveRpsChoice(state, 'p1', 'scissors');
  state = resolveRpsChoice(state, 'p2', 'rock');
  assert.equal(state.phase, 'playing');
  assert.equal(state.openingStarterPlayerId, 'p2');
  assert.equal(state.currentTurnPlayerId, 'p2');
  assert.equal(state.isOpeningShot, true);
  assert.equal(state.rps?.winnerId, 'p2');
  assert.equal(state.rps?.lastResult?.winnerId, 'p2');

});

test('1v1 opening rules: must avoid contact and keep both caps on the table; opening errors cost 0 pts and restore', () => {
  const state = createPlayingMatch(3, 'p1');
  assert.equal(isPlayerOpeningShot(state, 'p1'), true);
  assert.equal(state.targetPoints, TARGET_POINTS);

  // 1. Opening contact -> 0 pts, restored to pre-shot opening positions, still p1's opening turn
  const origP1X = state.caps[0].x;
  const origP1Y = state.caps[0].y;
  const contact = resolveSnookerShot(state, 'p1', { angle: 0, power: 0.52 });
  assert.equal(contact.outcome.hitOpponentCap, true);
  assert.deepEqual(contact.simulation.eliminatedIds, []);
  assert.equal(contact.outcome.foul, true);
  assert.equal(contact.outcome.pointsAwarded, 0);
  assert.equal(contact.outcome.restoredToPreShot, true);
  assert.equal(contact.nextState.players[1].score, 0);
  assert.equal(contact.nextState.isOpeningShot, true);
  assert.equal(contact.nextState.currentTurnPlayerId, 'p1');
  assert.equal(contact.nextState.caps[0].x, origP1X);
  assert.equal(contact.nextState.caps[0].y, origP1Y);

  // 2. Opening knockoff -> 0 pts, restored to pre-shot opening positions, still p1's opening turn
  const koState = createPlayingMatch(3, 'p1');
  koState.caps[0] = { ...koState.caps[0], x: 40, y: 44, alive: true };
  koState.caps[1] = { ...koState.caps[1], x: 40, y: 54, alive: true };
  const openKo = resolveSnookerShot(koState, 'p1', { angle: Math.PI / 2, power: 0.65 });
  assert.equal(openKo.outcome.foul, true);
  assert.equal(openKo.outcome.pointsAwarded, 0);
  assert.equal(openKo.outcome.restoredToPreShot, true);
  assert.equal(openKo.nextState.players[1].score, 0);
  assert.equal(openKo.nextState.isOpeningShot, true);
  assert.equal(openKo.nextState.currentTurnPlayerId, 'p1');
  assert.equal(openKo.nextState.caps[1].alive, true);
  assert.equal(openKo.nextState.caps[1].y, 54);

  // 3. Legal contact-free opening (both stay on table) -> passes to p2 with second-player no-kill active!
  const legalOpen = resolveSnookerShot(state, 'p1', { angle: -Math.PI / 2, power: 0.12 });
  assert.equal(legalOpen.outcome.foul, false);
  assert.equal(legalOpen.outcome.hitOpponentCap, false);
  assert.equal(legalOpen.nextState.isOpeningShot, false);
  assert.equal(legalOpen.nextState.isSecondOpeningNoKill, true);
  assert.equal(isPlayerSecondNoKillShot(legalOpen.nextState, 'p2'), true);
  assert.equal(legalOpen.nextState.currentTurnPlayerId, 'p2');

  // 4. Second player (后手) attempts kill on first turn -> forbidden! 0 pts, restored, p2 retries
  const p2KillState = {
    ...legalOpen.nextState,
    caps: [
      { playerId: 'p1', x: 40, y: 54, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
      { playerId: 'p2', x: 40, y: 44, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    ],
  };
  const p2KillAttempt = resolveSnookerShot(p2KillState, 'p2', { angle: Math.PI / 2, power: 0.65 });
  assert.equal(p2KillAttempt.outcome.foul, true);
  assert.equal(p2KillAttempt.outcome.pointsAwarded, 0);
  assert.equal(p2KillAttempt.outcome.restoredToPreShot, true);
  assert.equal(p2KillAttempt.nextState.players[1].score, 0);
  assert.equal(p2KillAttempt.nextState.currentTurnPlayerId, 'p2');
  assert.equal(p2KillAttempt.nextState.isSecondOpeningNoKill, true);
  assert.equal(p2KillAttempt.nextState.caps.find((c) => c.playerId === 'p1')?.alive, true);

  // 5. A second-player opening contact retries in place at no cost (not a regular +1 foul).
  p2KillState.players = p2KillState.players.map((p) => ({ ...p, score: p.id === 'p1' ? 8 : 7 }));
  p2KillState.caps[0] = { ...p2KillState.caps[0], x: 25, y: 20 };
  p2KillState.caps[1] = { ...p2KillState.caps[1], x: 55, y: 20 };
  const p2Contact = resolveSnookerShot(p2KillState, 'p2', { angle: Math.PI, power: 0.45 });
  assert.equal(p2Contact.outcome.hitOpponentCap, true);
  assert.deepEqual(p2Contact.simulation.eliminatedIds, []);
  assert.equal(p2Contact.outcome.foul, true);
  assert.equal(p2Contact.outcome.pointsAwarded, 0);
  assert.equal(p2Contact.outcome.restoredToPreShot, true);
  assert.equal(p2Contact.nextState.phase, 'playing');
  assert.deepEqual(p2Contact.nextState.players, p2KillState.players);
  assert.equal(p2Contact.nextState.pendingFoul, null);
  assert.equal(p2Contact.nextState.inResnooker, false);
  assert.equal(p2Contact.nextState.currentTurnPlayerId, 'p2');
  assert.equal(p2Contact.nextState.rackNumber, p2KillState.rackNumber);
  assert.equal(isPlayerSecondNoKillShot(p2Contact.nextState, 'p2'), true);
  const positions = (caps: CapState[]) => caps.map(({ x, y, angle, alive }) => ({ x, y, angle, alive }));
  assert.deepEqual(positions(p2Contact.nextState.caps), positions(p2KillState.caps));

  // Same rule for a self-fall at the second opening, even with the other cap untouched.
  const p2FallState = {
    ...p2Contact.nextState,
    caps: [
      { ...p2Contact.nextState.caps[0], x: 40, y: 45 },
      { ...p2Contact.nextState.caps[1], x: 15, y: 55 },
    ],
  };
  const p2Fall = resolveSnookerShot(p2FallState, 'p2', { angle: Math.PI / 2, power: 0.6 });
  assert.deepEqual(p2Fall.simulation.eliminatedIds, ['p2']);
  assert.equal(p2Fall.outcome.pointsAwarded, 0);
  assert.equal(p2Fall.outcome.restoredToPreShot, true);
  assert.equal(p2Fall.nextState.currentTurnPlayerId, 'p2');
  assert.equal(isPlayerSecondNoKillShot(p2Fall.nextState, 'p2'), true);
  assert.deepEqual(p2Fall.nextState.players, p2FallState.players);

  // 6. Once p2 completes a legal non-contact shot -> killing unlocks for p1's next turn!
  const p2SafeState = {
    ...legalOpen.nextState,
    caps: [
      { playerId: 'p1', x: 25, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
      { playerId: 'p2', x: 55, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    ],
  };
  const p2Legal = resolveSnookerShot(p2SafeState, 'p2', { angle: Math.PI / 2, power: 0.12 });
  assert.equal(p2Legal.outcome.hitOpponentCap, false);
  assert.equal(p2Legal.outcome.foul, false);
  assert.equal(p2Legal.nextState.isSecondOpeningNoKill, false);
  assert.equal(p2Legal.nextState.currentTurnPlayerId, 'p1');
});

test('normal miss awards +1 pt, allows reset (resnooker +1 loop / +5 forfeit) or keep', () => {
  const base = createPlayingMatch(3, 'p1');
  base.isOpeningShot = false;
  base.caps[0] = { ...base.caps[0], x: 24, y: 44, alive: true };
  base.caps[1] = { ...base.caps[1], x: 56, y: 44, alive: true };

  // P1 misses P2 -> P2 gets +1 pt and phase enters foul_decision
  const miss1 = resolveSnookerShot(base, 'p1', { angle: -Math.PI / 2, power: 0.35 });
  assert.equal(miss1.outcome.foul, true);
  assert.equal(miss1.outcome.pointsAwarded, FOUL_POINTS);
  assert.equal(FOUL_POINTS, 1);
  assert.equal(miss1.nextState.players[1].score, 1);
  assert.equal(miss1.nextState.phase, 'foul_decision');
  assert.equal(miss1.nextState.pendingFoul?.deciderPlayerId, 'p2');

  // Branch A: P2 chooses KEEP (不复位) -> keeps post-shot caps, P2's turn
  const kept = resolveFoulDecision(miss1.nextState, 'p2', 'keep');
  assert.equal(kept.phase, 'playing');
  assert.equal(kept.currentTurnPlayerId, 'p2');
  assert.equal(kept.inResnooker, false);
  assert.ok(kept.caps[0].y < 44, 'kept post-shot position');

  // Branch B: P2 chooses RESET (复位 -> 重解) -> restores pre-shot caps, P1 retries in resnooker mode
  const reset1 = resolveFoulDecision(miss1.nextState, 'p2', 'reset');
  assert.equal(reset1.phase, 'playing');
  assert.equal(reset1.currentTurnPlayerId, 'p1');
  assert.equal(reset1.inResnooker, true);
  assert.equal(reset1.caps[0].x, 24);
  assert.equal(reset1.caps[0].y, 44);

  // P1 misses AGAIN during resnooker -> P2 gets +1 pt again (total 2), back to foul_decision
  const miss2 = resolveSnookerShot(reset1, 'p1', { angle: -Math.PI / 2, power: 0.35 });
  assert.equal(miss2.outcome.pointsAwarded, 1);
  assert.equal(miss2.nextState.players[1].score, 2);
  assert.equal(miss2.nextState.phase, 'foul_decision');

  // P2 chooses RESET again, then P1 chooses FORFEIT (+5 pts to P2 -> total 7, reset table to opening)
  const reset2 = resolveFoulDecision(miss2.nextState, 'p2', 'reset');
  const forfeited = resolveResnookerForfeit(reset2, 'p1');
  assert.equal(forfeited.phase, 'playing');
  assert.equal(forfeited.players[1].score, 2 + KNOCKOFF_POINTS);
  assert.equal(forfeited.isOpeningShot, true);
  assert.equal(forfeited.inResnooker, false);
  assert.equal(forfeited.rackNumber, base.rackNumber + 1);
  assert.equal(forfeited.currentTurnPlayerId, 'p2');
  assert.equal(forfeited.lastOutcome?.nextTurnPlayerId, 'p2');
});

test('the scorer opens the reset rack after a knockoff or a self-fall', () => {
  const state = createPlayingMatch(3);
  state.isOpeningShot = false;
  state.caps[0] = { ...state.caps[0], x: 40, y: 44 };
  state.caps[1] = { ...state.caps[1], x: 40, y: 54 };
  const ko = resolveSnookerShot(state, 'p1', { angle: Math.PI / 2, power: 0.65 });
  assert.equal(ko.outcome.pointsAwardedToId, 'p1');
  assert.equal(ko.nextState.currentTurnPlayerId, 'p1');
  assert.equal(ko.nextState.rackNumber, 2);
  assert.equal(ko.nextState.isOpeningShot, true);
  assert.equal(ko.nextState.isSecondOpeningNoKill, false);
  assert.deepEqual(ko.nextState.caps, createCapsForTable(ko.nextState.players, 1, 2));

  state.caps[0] = { ...state.caps[0], x: 15, y: 55 };
  const selfFall = resolveSnookerShot(state, 'p1', { angle: Math.PI / 2, power: 0.6 });
  assert.equal(selfFall.outcome.pointsAwardedToId, 'p2');
  assert.equal(selfFall.outcome.nextTurnPlayerId, 'p2');
  assert.equal(selfFall.nextState.currentTurnPlayerId, 'p2');
  assert.equal(selfFall.nextState.isOpeningShot, true);
});

test('knockoff awards +5 pts and first player to 21 pts wins the round and BO match', () => {
  for (const bo of BO_OPTIONS) {
    assert.equal(bo % 2, 1);
    assert.equal(getTargetWins(bo), (bo + 1) / 2);
  }

  let state = createPlayingMatch(3, 'p1'); // BO3 => 2 round wins needed
  assert.equal(state.targetWins, 2);
  assert.equal(state.targetPoints, 21);

  // Round 1: bring P1 to 16 pts, then knock P2 off -> 21 pts -> P1 wins Round 1!
  state.isOpeningShot = false;
  state.players[0].score = 16;
  state.caps[0] = { playerId: 'p1', x: 40, y: 44, vx: 0, vy: 0, angle: 0, omega: 0, alive: true };
  state.caps[1] = { playerId: 'p2', x: 40, y: 54, vx: 0, vy: 0, angle: 0, omega: 0, alive: true };

  const r1 = resolveSnookerShot(state, 'p1', { angle: Math.PI / 2, power: 0.6 });
  assert.equal(r1.outcome.pointsAwarded, 5);
  assert.equal(r1.nextState.players[0].score, 21);
  assert.equal(r1.outcome.roundWinnerId, 'p1');
  assert.equal(r1.nextState.phase, 'round_over');
  assert.equal(r1.nextState.players[0].wins, 1);

  // Start Round 2 -> scores reset to 0, opening shot resets to true!
  state = startNextRound(r1.nextState);
  assert.equal(state.roundNumber, 2);
  assert.equal(state.players[0].score, 0);
  assert.equal(state.players[1].score, 0);
  assert.equal(state.isOpeningShot, true);
  assert.equal(state.phase, 'playing');
  assert.equal(state.currentTurnPlayerId, 'p1', 'the round winner, not the other player, opens');
  assert.deepEqual(state.caps.map(({ x, y }) => [x, y]), [[60, 42], [20, 42]]);

  // Round 2: P1 reaches 21 -> wins Match!
  state.isOpeningShot = false;
  state.currentTurnPlayerId = 'p1';
  state.players[0].score = 17;
  state.caps[0] = { playerId: 'p1', x: 40, y: 44, vx: 0, vy: 0, angle: 0, omega: 0, alive: true };
  state.caps[1] = { playerId: 'p2', x: 40, y: 54, vx: 0, vy: 0, angle: 0, omega: 0, alive: true };

  const r2 = resolveSnookerShot(state, 'p1', { angle: Math.PI / 2, power: 0.6 });
  assert.equal(r2.outcome.matchWinnerId, 'p1');
  assert.equal(r2.nextState.phase, 'match_over');
  assert.equal(r2.nextState.players[0].wins, 2);
  const rematch = createMatchState(r2.nextState.players, 3, DEFAULT_PHYSICS_CONFIG, r2.outcome.matchWinnerId ?? undefined);
  assert.equal(rematch.phase, 'playing');
  assert.equal(rematch.currentTurnPlayerId, 'p1');
  assert.equal(rematch.isOpeningShot, true);
  assert.equal(rematch.rps, undefined);
  assert.deepEqual(rematch.players.map(({ score, wins }) => [score, wins]), [[0, 0], [0, 0]]);
  assert.deepEqual(rematch.caps.map(({ x, y }) => [x, y]), [[20, 42], [60, 42]]);
  assert.equal(TABLE_WIDTH, 80);
  assert.equal(TABLE_DEPTH, 60);
  assert.equal(SIDE_WALL_LENGTH, 40);
});

test('increased max speed and oscillating power gauge with shorter high-power window', () => {
  assert.ok(
    DEFAULT_PHYSICS_CONFIG.maxSpeed > 320,
    `expected maxSpeed > 320, got ${DEFAULT_PHYSICS_CONFIG.maxSpeed}`,
  );
  assert.equal(powerToSpeed(1.0, DEFAULT_PHYSICS_CONFIG), DEFAULT_PHYSICS_CONFIG.maxSpeed);

  const cycle = 1400;
  // Starts at minimum power, reaches maximum at half-cycle, oscillates back to minimum at full cycle
  const p0 = computeOscillatingChargePower(0, cycle);
  const pMid = computeOscillatingChargePower(cycle * 0.5, cycle);
  const pPeak = computeOscillatingChargePower(cycle, cycle);
  const pBackMid = computeOscillatingChargePower(cycle * 1.5, cycle);
  const pFull = computeOscillatingChargePower(cycle * 2, cycle);
  const pNextPeak = computeOscillatingChargePower(cycle * 3, cycle);

  assert.ok(Math.abs(p0 - 0.05) < 1e-6);
  assert.ok(Math.abs(pPeak - 1.0) < 1e-6);
  assert.ok(Math.abs(pFull - 0.05) < 1e-6);
  assert.ok(Math.abs(pNextPeak - 1.0) < 1e-6);
  assert.ok(Math.abs(pMid - pBackMid) < 1e-6, 'oscillation should be symmetric going up and down');

  // Measure dwell time in equal-width 20% power bands across one half-cycle:
  // [0.10, 0.30] (low), [0.40, 0.60] (mid), [0.80, 1.00] (high)
  let lowSamples = 0;
  let midSamples = 0;
  let highSamples = 0;
  const steps = 1000;
  for (let i = 0; i <= steps; i++) {
    const p = computeOscillatingChargePower((cycle * i) / steps, cycle);
    if (p >= 0.1 && p < 0.3) lowSamples++;
    if (p >= 0.4 && p < 0.6) midSamples++;
    if (p >= 0.8 && p <= 1.0) highSamples++;
  }
  assert.ok(
    highSamples < midSamples && midSamples < lowSamples,
    `expected strictly shorter trigger window at higher power: low=${lowSamples}, mid=${midSamples}, high=${highSamples}`,
  );
});

test('normalizeShotInput clamps consistently for deterministic client-server shot prediction', () => {
  assert.deepEqual(normalizeShotInput({ angle: 0.5, power: 1.5 }), { angle: 0.5, power: 1 });
  assert.deepEqual(normalizeShotInput({ angle: -1.2, power: 0.001 }), { angle: -1.2, power: 0.02 });
  assert.deepEqual(normalizeShotInput({ angle: Number.NaN, power: Number.POSITIVE_INFINITY }), {
    angle: 0,
    power: 0.3,
  });

  const state = createPlayingMatch(3, 'p1');
  const shot = normalizeShotInput({ angle: 0.02, power: 0.58 });
  const clientSim = simulateFullShot(state.caps, 'p1', shot, state.physics);
  const serverRes = resolveSnookerShot(state, 'p1', shot);
  assert.deepEqual(clientSim.finalCaps, serverRes.simulation.finalCaps);
});
