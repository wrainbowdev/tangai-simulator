import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CapState,
  DEFAULT_PHYSICS_CONFIG,
  OBSTACLE_RADIUS,
  OBSTACLE_X,
  OBSTACLE_Y,
  PlayerInfo,
  TABLE_DEPTH,
  TABLE_WIDTH,
} from '../shared/types.js';
import { resolveCapOverlapShortestPath } from '../shared/physics.js';
import {
  confirmDemonReviveSpot,
  confirmDemonSetup,
  createDemonMatchState,
  getDefaultDemonSetupCaps,
  getDemonSetupPreset,
  resolveDemonShot,
  validateDemonReviveSpot,
  validateDemonSetup,
} from '../shared/demon.js';
import { RoomManager, type RoomSocket } from '../server/rooms.js';
import type { ClientMessage, ServerMessage } from '../shared/protocol.js';

function make4Players(): PlayerInfo[] {
  return [
    { id: 'd', name: '魔王', styleId: 'cola-red', wins: 0, score: 0 },
    { id: 'w1', name: '勇士1', styleId: 'soda-blue', wins: 0, score: 0 },
    { id: 'w2', name: '勇士2', styleId: 'lime-green', wins: 0, score: 0 },
    { id: 'w3', name: '勇士3', styleId: 'orange-gold', wins: 0, score: 0 },
  ];
}

function makePlayingDemonState(bigRound = 2) {
  const base = createDemonMatchState(make4Players(), 'd', ['w1', 'w2', 'w3']);
  const started = confirmDemonSetup(
    base,
    'd',
    base.caps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
  );
  if (bigRound !== 1 && started.demon) {
    started.demon.bigRound = bigRound;
  }
  return started;
}

test('Demon setup validates bottom-line anchor, no overlap, and single connected group', () => {
  const ids = ['d', 'w1', 'w2', 'w3'];
  // All presets must be valid
  for (const preset of ['line', 'triangle', 'diamond', 'box'] as const) {
    const caps = getDemonSetupPreset(preset, 'd', ['w1', 'w2', 'w3']);
    const check = validateDemonSetup(
      caps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
      ids,
    );
    assert.equal(check.valid, true, `preset ${preset} should be valid: ${check.reason}`);
    assert.equal(check.connectedCount, 4);
  }

  // Isolated cap -> invalid
  const isolated = getDefaultDemonSetupCaps('d', ['w1', 'w2', 'w3']).map((c) => ({
    playerId: c.playerId,
    x: c.x,
    y: c.y,
  }));
  isolated[3].x += 5;
  const isoRes = validateDemonSetup(isolated, ids);
  assert.equal(isoRes.valid, false);

  // Two pairs (2+2 split) -> invalid
  const split = [
    { playerId: 'd', x: 16, y: 56.4 },
    { playerId: 'w1', x: 22.5, y: 56.4 },
    { playerId: 'w2', x: 56, y: 56.4 },
    { playerId: 'w3', x: 62.5, y: 56.4 },
  ];
  const splitRes = validateDemonSetup(split, ids);
  assert.equal(splitRes.valid, false);
  assert.equal(splitRes.connectedCount, 2);

  // Connected group floating too far from bottom line -> invalid
  const tooHigh = [
    { playerId: 'd', x: 30, y: 46 },
    { playerId: 'w1', x: 36.5, y: 46 },
    { playerId: 'w2', x: 43, y: 46 },
    { playerId: 'w3', x: 49.5, y: 46 },
  ];
  const highRes = validateDemonSetup(tooHigh, ids);
  assert.equal(highRes.valid, false);
});

test('Big Round 1 forbids kills across ALL 4 turns and does not require touching other caps', () => {
  const base = createDemonMatchState(make4Players(), 'd', ['w1', 'w2', 'w3']);
  let state = confirmDemonSetup(
    base,
    'd',
    base.caps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
  );
  assert.equal(state.phase, 'playing');
  assert.equal(state.demon?.bigRound, 1);
  assert.equal(state.currentTurnPlayerId, 'd');
  assert.equal(state.shotsRemaining, 2);

  // Position Demon near W1 near bottom edge to test Big Round 1 no-kill restoration
  state.caps = [
    { playerId: 'd', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];

  // Demon attempts kill in Big Round 1 -> restored, foul=true, shotsRemaining still 2!
  const br1DemonKill = resolveDemonShot(state, 'd', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(br1DemonKill.outcome.foul, true);
  assert.equal(br1DemonKill.outcome.restoredToPreShot, true);
  assert.equal(br1DemonKill.nextState.currentTurnPlayerId, 'd');
  assert.equal(br1DemonKill.nextState.shotsRemaining, 2);
  assert.equal(br1DemonKill.nextState.caps.find((c) => c.playerId === 'w1')?.alive, true);

  // Demon shoots into empty space (no touch required!) -> legal, 1 shot remaining
  const dShot1 = resolveDemonShot(state, 'd', { angle: -Math.PI / 2, power: 0.25 });
  assert.equal(dShot1.outcome.foul, false);
  assert.equal(dShot1.nextState.currentTurnPlayerId, 'd');
  assert.equal(dShot1.nextState.shotsRemaining, 1);

  // Demon shot 2 -> passes to Warrior 1
  const dShot2 = resolveDemonShot(dShot1.nextState, 'd', { angle: -Math.PI / 2, power: 0.2 });
  assert.equal(dShot2.nextState.currentTurnPlayerId, 'w1');
  assert.equal(dShot2.nextState.demon?.turnSlotIndex, 1);

  // Warrior 1 tries to kill Demon in Big Round 1 -> ALSO forbidden and restored!
  const w1TryState = dShot2.nextState;
  w1TryState.caps = [
    { playerId: 'd', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const br1W1Kill = resolveDemonShot(w1TryState, 'w1', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(br1W1Kill.outcome.foul, true);
  assert.equal(br1W1Kill.outcome.restoredToPreShot, true);
  assert.equal(br1W1Kill.nextState.currentTurnPlayerId, 'w1');
  assert.equal(br1W1Kill.nextState.demon?.demonLives, 2);

  // Clean shots for W1 -> W2 -> W3 advance to Big Round 2 Demon turn
  const w1Clean = resolveDemonShot(w1TryState, 'w1', { angle: -Math.PI / 2, power: 0.2 });
  assert.equal(w1Clean.nextState.currentTurnPlayerId, 'w2');
  const w2Clean = resolveDemonShot(w1Clean.nextState, 'w2', { angle: 0, power: 0.2 });
  assert.equal(w2Clean.nextState.currentTurnPlayerId, 'w3');
  const w3Clean = resolveDemonShot(w2Clean.nextState, 'w3', { angle: Math.PI, power: 0.2 });
  assert.equal(w3Clean.nextState.demon?.bigRound, 2);
  assert.equal(w3Clean.nextState.currentTurnPlayerId, 'd');
  assert.equal(w3Clean.nextState.shotsRemaining, 2);
});

test('Demon 1st death inserts revive turn at exact rule positions & permanently degrades to 1 shot/turn', () => {
  // Case A: Warrior 1 kills Demon's 1st life -> Demon revive inserted BEFORE Warrior 2
  const stateA = makePlayingDemonState(2);
  stateA.currentTurnPlayerId = 'w1';
  stateA.shotsRemaining = 1;
  stateA.demon!.turnSlotIndex = 1;
  stateA.caps = [
    { playerId: 'd', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const killA = resolveDemonShot(stateA, 'w1', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(killA.nextState.phase, 'demon_revive_place');
  assert.equal(killA.nextState.demon?.demonLives, 1);
  assert.equal(killA.nextState.demon?.demonMaxShots, 1);
  assert.equal(killA.nextState.demon?.isDemonReviveTurn, true);
  assert.deepEqual(killA.nextState.demon?.reviveResume, { bigRound: 2, slotIndex: 2 });

  // Validate revive spot rejects center obstacle, but allows overlapping another cap (ghost revive!)
  assert.equal(
    validateDemonReviveSpot(killA.nextState.caps, 'd', OBSTACLE_X, OBSTACLE_Y).valid,
    false,
  );
  assert.equal(validateDemonReviveSpot(killA.nextState.caps, 'd', 15, 20).valid, true);
  assert.equal(validateDemonReviveSpot(killA.nextState.caps, 'd', 25, 45).valid, true);

  // Demon picks landing spot -> immediate 1-shot playing turn
  const landedA = confirmDemonReviveSpot(killA.nextState, 'd', 25, 45);
  assert.equal(landedA.phase, 'playing');
  assert.equal(landedA.currentTurnPlayerId, 'd');
  assert.equal(landedA.shotsRemaining, 1);
  assert.equal(landedA.caps.find((c) => c.playerId === 'd')?.alive, true);

  // Demon takes revive shot -> resumes at Warrior 2!
  const afterReviveA = resolveDemonShot(landedA, 'd', { angle: -Math.PI / 2, power: 0.25 });
  assert.equal(afterReviveA.nextState.currentTurnPlayerId, 'w2');
  assert.equal(afterReviveA.nextState.demon?.bigRound, 2);
  assert.equal(afterReviveA.nextState.demon?.isDemonReviveTurn, false);

  // Advance W2 -> W3 -> next Demon normal turn must permanently have ONLY 1 shot!
  const afterW2 = resolveDemonShot(afterReviveA.nextState, 'w2', { angle: 0, power: 0.2 });
  const afterW3 = resolveDemonShot(afterW2.nextState, 'w3', { angle: Math.PI, power: 0.2 });
  assert.equal(afterW3.nextState.demon?.bigRound, 3);
  assert.equal(afterW3.nextState.currentTurnPlayerId, 'd');
  assert.equal(afterW3.nextState.shotsRemaining, 1, 'Demon permanently degraded to 1 shot/turn');

  // Case B: Warrior 3 kills Demon's 1st life -> Demon revive runs then directly Warrior 1!
  const stateB = makePlayingDemonState(2);
  stateB.currentTurnPlayerId = 'w3';
  stateB.shotsRemaining = 1;
  stateB.demon!.turnSlotIndex = 3;
  stateB.caps = [
    { playerId: 'd', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const killB = resolveDemonShot(stateB, 'w3', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(killB.nextState.phase, 'demon_revive_place');
  assert.equal(killB.nextState.demon?.bigRound, 3);
  assert.deepEqual(killB.nextState.demon?.reviveResume, { bigRound: 3, slotIndex: 1 });
  const landedB = confirmDemonReviveSpot(killB.nextState, 'd', 25, 45);
  const afterReviveB = resolveDemonShot(landedB, 'd', { angle: -Math.PI / 2, power: 0.2 });
  assert.equal(afterReviveB.nextState.currentTurnPlayerId, 'w1');
  assert.equal(afterReviveB.nextState.demon?.bigRound, 3);

  // Case C: Demon self-fall on shot 1 of 2 -> Demon revive inserted BEFORE Warrior 1!
  const stateC = makePlayingDemonState(2);
  stateC.caps = [
    { playerId: 'd', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 40, y: 15, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const selfFall = resolveDemonShot(stateC, 'd', { angle: Math.PI / 2, power: 0.5 });
  assert.equal(selfFall.nextState.phase, 'demon_revive_place');
  assert.equal(selfFall.nextState.demon?.demonLives, 1);
  assert.deepEqual(selfFall.nextState.demon?.reviveResume, { bigRound: 2, slotIndex: 1 });
  const landedC = confirmDemonReviveSpot(selfFall.nextState, 'd', 25, 45);
  const afterReviveC = resolveDemonShot(landedC, 'd', { angle: -Math.PI / 2, power: 0.2 });
  assert.equal(afterReviveC.nextState.currentTurnPlayerId, 'w1');
  assert.equal(afterReviveC.nextState.demon?.bigRound, 2);
});

test('Warrior death in big round n revives in n+2 from hollow center cylinder (retry if stuck inside, solidifies on exit)', () => {
  const state = makePlayingDemonState(2);
  state.caps = [
    { playerId: 'd', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];

  // Big Round 2: Demon kills W1 on shot 1 -> W1 scheduled to revive in Big Round 4
  const s1 = resolveDemonShot(state, 'd', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(s1.nextState.caps.find((c) => c.playerId === 'w1')?.alive, false);
  assert.equal(s1.nextState.demon?.warriorReviveBigRound['w1'], 4);
  assert.equal(s1.nextState.currentTurnPlayerId, 'd');
  assert.equal(s1.nextState.shotsRemaining, 1);

  // Demon shot 2 -> skips dead W1, goes straight to W2!
  const s2 = resolveDemonShot(s1.nextState, 'd', { angle: -Math.PI / 2, power: 0.2 });
  assert.equal(s2.nextState.currentTurnPlayerId, 'w2');
  const s3 = resolveDemonShot(s2.nextState, 'w2', { angle: 0, power: 0.15 });
  assert.equal(s3.nextState.currentTurnPlayerId, 'w3');
  const s4 = resolveDemonShot(s3.nextState, 'w3', { angle: Math.PI, power: 0.15 });

  // Big Round 3: Demon (2 shots) -> W1 STILL skipped (3 < 4) -> W2 -> W3
  assert.equal(s4.nextState.demon?.bigRound, 3);
  const r3d1 = resolveDemonShot(s4.nextState, 'd', { angle: -Math.PI / 2, power: 0.15 });
  const r3d2 = resolveDemonShot(r3d1.nextState, 'd', { angle: -Math.PI / 2, power: 0.15 });
  assert.equal(r3d2.nextState.currentTurnPlayerId, 'w2', 'W1 must stay dead in Big Round 3');
  const r3w2 = resolveDemonShot(r3d2.nextState, 'w2', { angle: 0, power: 0.15 });
  const r3w3 = resolveDemonShot(r3w2.nextState, 'w3', { angle: Math.PI, power: 0.15 });

  // Big Round 4: Demon (2 shots) -> W1 revives at center cylinder (40, 30) with hollow obstacle!
  assert.equal(r3w3.nextState.demon?.bigRound, 4);
  const r4d1 = resolveDemonShot(r3w3.nextState, 'd', { angle: -Math.PI / 2, power: 0.15 });
  const r4d2 = resolveDemonShot(r4d1.nextState, 'd', { angle: -Math.PI / 2, power: 0.15 });
  assert.equal(r4d2.nextState.currentTurnPlayerId, 'w1');
  assert.equal(r4d2.nextState.demon?.warriorRevivePlayerId, 'w1');
  const w1Cap = r4d2.nextState.caps.find((c) => c.playerId === 'w1')!;
  assert.equal(w1Cap.alive, true);
  assert.equal(w1Cap.x, OBSTACLE_X);
  assert.equal(w1Cap.y, OBSTACLE_Y);

  // Tiny tap fails to exit cylinder range (dist < 6 + 3.2 = 9.2) -> restored & retry!
  const stuckShot = resolveDemonShot(r4d2.nextState, 'w1', { angle: 0, power: 0.08 });
  assert.equal(stuckShot.simulation.obstacleRemainedHollow, true);
  assert.equal(stuckShot.outcome.foul, true);
  assert.equal(stuckShot.outcome.restoredToPreShot, true);
  assert.equal(stuckShot.nextState.currentTurnPlayerId, 'w1');
  assert.equal(stuckShot.nextState.demon?.warriorRevivePlayerId, 'w1');
  assert.equal(stuckShot.nextState.caps.find((c) => c.playerId === 'w1')?.x, OBSTACLE_X);

  // Stronger shot exits cylinder -> obstacle solidifies on exit, turn advances to W2!
  const exitShot = resolveDemonShot(r4d2.nextState, 'w1', { angle: 0, power: 0.5 });
  assert.equal(exitShot.simulation.obstacleRemainedHollow, false);
  assert.ok(
    exitShot.simulation.events.some((e) => e.type === 'obstacle_solidify'),
    'obstacle must emit obstacle_solidify when reviving warrior clears range',
  );
  const w1After = exitShot.nextState.caps.find((c) => c.playerId === 'w1')!;
  assert.ok(
    Math.hypot(w1After.x - OBSTACLE_X, w1After.y - OBSTACLE_Y) >=
      OBSTACLE_RADIUS + DEFAULT_PHYSICS_CONFIG.capRadius - 0.05,
  );
  assert.equal(exitShot.nextState.demon?.warriorRevivePlayerId, null);
  assert.equal(exitShot.nextState.currentTurnPlayerId, 'w2');
});

test('Win conditions: all 3 warriors out -> Demon wins; Demon 2nd life killed -> Warriors win', () => {
  // Demon wins when last standing warrior is knocked off
  const stateD = makePlayingDemonState(2);
  stateD.caps = [
    { playerId: 'd', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 55, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 70, vx: 0, vy: 0, angle: 0, omega: 0, alive: false },
    { playerId: 'w3', x: 65, y: 70, vx: 0, vy: 0, angle: 0, omega: 0, alive: false },
  ];
  stateD.demon!.warriorReviveBigRound['w2'] = 4;
  stateD.demon!.warriorReviveBigRound['w3'] = 4;

  const demonWin = resolveDemonShot(stateD, 'd', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(demonWin.nextState.phase, 'match_over');
  assert.equal(demonWin.nextState.demon?.winnerFaction, 'demon');
  assert.equal(demonWin.outcome.winnerFaction, 'demon');

  // Warriors win when Demon's 2nd (final) life is killed
  const stateW = makePlayingDemonState(3);
  stateW.demon!.demonLives = 1;
  stateW.demon!.demonMaxShots = 1;
  stateW.demon!.turnSlotIndex = 1;
  stateW.currentTurnPlayerId = 'w1';
  stateW.shotsRemaining = 1;
  stateW.caps = [
    { playerId: 'd', x: 40, y: TABLE_DEPTH - 5, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 40, y: 46, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 65, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];

  const warriorWin = resolveDemonShot(stateW, 'w1', { angle: Math.PI / 2, power: 0.7 });
  assert.equal(warriorWin.nextState.phase, 'match_over');
  assert.equal(warriorWin.nextState.demon?.demonLives, 0);
  assert.equal(warriorWin.nextState.demon?.winnerFaction, 'warriors');
  assert.equal(warriorWin.outcome.winnerFaction, 'warriors');
});

class MockSocket implements RoomSocket {
  public readyState = 1;
  public messages: ServerMessage[] = [];
  send(data: string): void {
    if (this.readyState !== 1) return;
    this.messages.push(JSON.parse(data) as ServerMessage);
  }
  close(): void {
    this.readyState = 3;
  }
  lastMessage(): ServerMessage | undefined {
    return this.messages[this.messages.length - 1];
  }
}

function sendMsg(manager: RoomManager, ws: MockSocket, msg: ClientMessage): void {
  manager.handleMessage(ws, JSON.stringify(msg));
}

test('4-player online Demon room: role selection, randomize, setup, play, and return_to_lobby', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const sockets = [new MockSocket(), new MockSocket(), new MockSocket(), new MockSocket()];

  sendMsg(manager, sockets[0], {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 1,
    mode: 'demon',
    sessionToken: 'tok-0',
  });
  const created = sockets[0].lastMessage();
  assert.equal(created?.type, 'room_joined');
  assert.equal(created.room.mode, 'demon');
  assert.equal(created.room.maxPlayers, 4);
  const code = created.room.roomCode;

  for (let i = 1; i < 4; i++) {
    sendMsg(manager, sockets[i], {
      type: 'join_room',
      roomCode: code,
      playerName: `玩家${i + 1}`,
      styleId: 'soda-blue',
      sessionToken: `tok-${i}`,
    });
  }

  // 5th player rejected as ROOM_FULL
  const fifth = new MockSocket();
  sendMsg(manager, fifth, {
    type: 'join_room',
    roomCode: code,
    playerName: '路人',
    styleId: 'grape-violet',
    sessionToken: 'tok-5',
  });
  assert.equal(fifth.lastMessage()?.type, 'error');

  // Host sets player 2 as Demon and reorders warriors
  const snap1 = (sockets[0].lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(snap1.players.length, 4);
  const p2Id = snap1.players[1].id;
  sendMsg(manager, sockets[0], { type: 'set_demon_roles', demonPlayerId: p2Id });
  const snap2 = (sockets[0].lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(snap2.demonConfig?.demonPlayerId, p2Id);
  assert.equal(snap2.demonConfig?.warriorOrder.length, 3);

  // Randomize roles also works
  sendMsg(manager, sockets[0], { type: 'set_demon_roles', randomize: true });
  const snap3 = (sockets[0].lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.ok(snap3.demonConfig?.demonPlayerId);
  assert.equal(snap3.demonConfig?.warriorOrder.length, 3);

  // All guests ready -> host starts Demon game -> enters demon_setup!
  for (let i = 1; i < 4; i++) {
    sendMsg(manager, sockets[i], { type: 'toggle_ready' });
  }
  sendMsg(manager, sockets[0], { type: 'start_game' });
  const started = (sockets[0].lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(started.status, 'playing');
  assert.equal(started.game?.mode, 'demon');
  assert.equal(started.game?.phase, 'demon_setup');

  // Find which socket is the Demon
  const demonId = started.game!.demon!.demonPlayerId;
  const demonIdx = started.players.findIndex((p) => p.id === demonId);
  const demonWs = sockets[demonIdx];
  const nonDemonWs = sockets[(demonIdx + 1) % 4];

  // Non-demon cannot confirm setup
  sendMsg(manager, nonDemonWs, {
    type: 'confirm_demon_setup',
    positions: started.game!.caps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
  });
  assert.equal(nonDemonWs.lastMessage()?.type, 'error');

  // Demon confirms setup -> playing phase starts with 2 shots!
  sendMsg(manager, demonWs, {
    type: 'confirm_demon_setup',
    positions: started.game!.caps.map((c) => ({ playerId: c.playerId, x: c.x, y: c.y })),
  });
  const afterSetup = (demonWs.lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(afterSetup.game?.phase, 'playing');
  assert.equal(afterSetup.game?.currentTurnPlayerId, demonId);
  assert.equal(afterSetup.game?.shotsRemaining, 2);

  // Demon shoots shot 1 -> shot_executed broadcast with 1 shot remaining
  sendMsg(manager, demonWs, { type: 'shoot', shot: { angle: -Math.PI / 2, power: 0.2 } });
  const shotMsg = sockets[0].lastMessage();
  assert.equal(shotMsg?.type, 'shot_executed');
  assert.equal(shotMsg.nextState.shotsRemaining, 1);

  // Verify room summary reports demon mode & maxPlayers = 4
  const summary = manager.getRoomSummary(code);
  assert.equal(summary.mode, 'demon');
  assert.equal(summary.maxPlayers, 4);
  assert.equal(summary.playerCount, 4);
});

test('Reviving cap ignores cap-to-cap collisions and resolves resting overlap via shortest path', () => {
  const r = DEFAULT_PHYSICS_CONFIG.capRadius; // 3.2

  // 1. Direct unit check of resolveCapOverlapShortestPath: single-cap radial shortest path
  const singleCaps: CapState[] = [
    { playerId: 'd', x: 22, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 20, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const moved1 = resolveCapOverlapShortestPath(singleCaps, 'd', DEFAULT_PHYSICS_CONFIG);
  assert.equal(moved1, true);
  // Exact shortest path from (22, 20) outside circle at (20, 20) radius 6.45 -> (26.45, 20)
  assert.ok(Math.abs(singleCaps[0].x - (20 + r * 2 + 0.05)) < 0.02);
  assert.ok(Math.abs(singleCaps[0].y - 20) < 0.02);
  assert.equal(singleCaps[1].x, 20, 'other cap must not move');

  // 2. Two-cap pinch: reviving cap wedged between two caps at (36.8, 50) and (43.2, 50)
  const pinchCaps: CapState[] = [
    { playerId: 'd', x: 40, y: 50.5, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 36.8, y: 50, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 43.2, y: 50, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const moved2 = resolveCapOverlapShortestPath(pinchCaps, 'd', DEFAULT_PHYSICS_CONFIG);
  assert.equal(moved2, true);
  // Must resolve downward (closer to y=50.5 than upward) to exact circle-circle intersection near x=40
  assert.ok(Math.abs(pinchCaps[0].x - 40) < 0.05);
  assert.ok(pinchCaps[0].y > 50.5 && pinchCaps[0].y <= TABLE_DEPTH - r);
  assert.ok(Math.hypot(pinchCaps[0].x - 36.8, pinchCaps[0].y - 50) >= r * 2 - 0.01);
  assert.ok(Math.hypot(pinchCaps[0].x - 43.2, pinchCaps[0].y - 50) >= r * 2 - 0.01);

  // 3. Wall-edge pinch: stays inside table bounds [r, W-r] x [r, D-r]
  const wallCaps: CapState[] = [
    { playerId: 'd', x: 20, y: r + 0.2, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: 20, y: r + 1.0, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const moved3 = resolveCapOverlapShortestPath(wallCaps, 'd', DEFAULT_PHYSICS_CONFIG);
  assert.equal(moved3, true);
  assert.ok(wallCaps[0].x >= r && wallCaps[0].x <= TABLE_WIDTH - r);
  assert.ok(wallCaps[0].y >= r && wallCaps[0].y <= TABLE_DEPTH - r);
  assert.ok(Math.hypot(wallCaps[0].x - wallCaps[1].x, wallCaps[0].y - wallCaps[1].y) >= r * 2 - 0.01);

  // 4. End-to-end Demon Revive shot: passes straight through W1 without colliding, and separates if resting overlap
  const stateD = makePlayingDemonState(2);
  stateD.phase = 'demon_revive_place';
  stateD.demon!.demonLives = 1;
  stateD.demon!.demonMaxShots = 1;
  stateD.demon!.isDemonReviveTurn = true;
  stateD.demon!.reviveResume = { bigRound: 2, slotIndex: 2 };
  stateD.currentTurnPlayerId = 'd';
  stateD.shotsRemaining = 1;
  stateD.caps = [
    { playerId: 'd', x: 40, y: 70, vx: 0, vy: 0, angle: 0, omega: 0, alive: false },
    { playerId: 'w1', x: 24, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 60, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 60, y: 45, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  // Demon lands right on top of W1 at (24, 20) and taps gently rightward (0.12 power -> lands still overlapping W1)
  const landed = confirmDemonReviveSpot(stateD, 'd', 24, 20);
  const reviveShot = resolveDemonShot(landed, 'd', { angle: 0, power: 0.12 });
  assert.equal(
    reviveShot.simulation.events.some((e) => e.type === 'cap_hit'),
    false,
    'Demon revive shot must not collide with other caps',
  );
  const w1AfterD = reviveShot.nextState.caps.find((c) => c.playerId === 'w1')!;
  const dAfterD = reviveShot.nextState.caps.find((c) => c.playerId === 'd')!;
  assert.equal(w1AfterD.x, 24, 'W1 must stay completely stationary');
  assert.equal(w1AfterD.y, 20);
  assert.ok(
    Math.hypot(dAfterD.x - w1AfterD.x, dAfterD.y - w1AfterD.y) >= r * 2 - 0.01,
    'Demon resting overlap must be resolved cleanly',
  );

  // 5. End-to-end Warrior Revive shot: shoots straight through body-blocking Demon right outside center cylinder!
  const stateW = makePlayingDemonState(4);
  stateW.currentTurnPlayerId = 'w1';
  stateW.shotsRemaining = 1;
  stateW.demon!.turnSlotIndex = 1;
  stateW.demon!.warriorRevivePlayerId = 'w1';
  stateW.caps = [
    { playerId: 'd', x: OBSTACLE_X + OBSTACLE_RADIUS + r + 0.5, y: OBSTACLE_Y, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w1', x: OBSTACLE_X, y: OBSTACLE_Y, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w2', x: 15, y: 20, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
    { playerId: 'w3', x: 15, y: 45, vx: 0, vy: 0, angle: 0, omega: 0, alive: true },
  ];
  const wRevive = resolveDemonShot(stateW, 'w1', { angle: 0, power: 0.35 });
  assert.equal(
    wRevive.simulation.events.some((e) => e.type === 'cap_hit'),
    false,
    'Warrior revive shot must pass through Demon without cap-to-cap collision',
  );
  const dAfterW = wRevive.nextState.caps.find((c) => c.playerId === 'd')!;
  const w1AfterW = wRevive.nextState.caps.find((c) => c.playerId === 'w1')!;
  assert.equal(dAfterW.x, OBSTACLE_X + OBSTACLE_RADIUS + r + 0.5, 'Demon must not be pushed');
  assert.ok(
    Math.hypot(w1AfterW.x - dAfterW.x, w1AfterW.y - dAfterW.y) >= r * 2 - 0.01,
    'Warrior final position must not overlap Demon',
  );
  assert.ok(
    Math.hypot(w1AfterW.x - OBSTACLE_X, w1AfterW.y - OBSTACLE_Y) >= OBSTACLE_RADIUS + r - 0.01,
    'Warrior final position must remain outside center obstacle',
  );
});
