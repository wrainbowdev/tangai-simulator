import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomManager, type RoomSocket } from '../server/rooms.js';
import { MATCHMAKING_BO, type ServerMessage } from '../shared/protocol.js';
import type { GameMode } from '../shared/types.js';

class QueueSocket implements RoomSocket {
  readyState = 1;
  messages: ServerMessage[] = [];

  send(data: string): void {
    this.messages.push(JSON.parse(data) as ServerMessage);
  }

  close(): void {
    this.readyState = 3;
  }
}

function queue(
  manager: RoomManager,
  socket: QueueSocket,
  playerName: string,
  mode: GameMode = 'snooker',
): void {
  manager.handleMessage(socket, JSON.stringify({
    type: mode === 'demon' ? 'join_demon_matchmaking' : 'join_matchmaking',
    playerName,
    styleId: 'cola-red',
  }));
}

test('matchmaking reports the queue and starts a shared game with two distinct sockets', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const first = new QueueSocket();
  const second = new QueueSocket();

  queue(manager, first, '甲');
  queue(manager, first, '甲');
  assert.deepEqual(first.messages.at(-1), {
    type: 'matchmaking_status',
    playerCount: 1,
    maxPlayers: 2,
  });
  assert.equal(manager.getStats().rooms, 0);

  queue(manager, second, '乙');
  const match = first.messages.at(-1);
  const opponent = second.messages.at(-1);
  assert.ok(match?.type === 'room_joined');
  assert.ok(opponent?.type === 'room_joined');
  assert.deepEqual(match.room, opponent.room);
  assert.notEqual(match.playerId, opponent.playerId);
  assert.notEqual(match.sessionToken, opponent.sessionToken);
  assert.equal(match.room.status, 'playing');
  assert.equal(match.room.boX, MATCHMAKING_BO);
  assert.equal(match.room.game?.phase, 'rps');
  assert.equal(match.room.game?.rps?.round, 1);
  assert.deepEqual(match.room.players.map((player) => player.name), ['甲', '乙']);
  assert.equal(new Set(match.room.players.map((player) => player.styleId)).size, 2);
  assert.equal(manager.getStats().matchmakingPlayers, 0);

  manager.handleMessage(first, JSON.stringify({ type: 'cancel_matchmaking' }));
  assert.equal(first.messages.at(-1), match);

  first.close();
  manager.handleDisconnect(first);
  const resumed = new QueueSocket();
  manager.handleMessage(resumed, JSON.stringify({
    type: 'reconnect_room',
    roomCode: match.room.roomCode,
    sessionToken: match.sessionToken,
  }));
  const resumedMatch = resumed.messages.find((message) => message.type === 'room_joined');
  assert.equal(resumedMatch?.playerId, match.playerId);
});

test('leaving, closing or timing out removes the player from matchmaking', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const cancelled = new QueueSocket();
  const disconnected = new QueueSocket();
  const halfOpen = new QueueSocket();
  const remaining = new QueueSocket();

  queue(manager, cancelled, '取消');
  manager.handleMessage(cancelled, JSON.stringify({ type: 'cancel_matchmaking' }));
  assert.equal(manager.getStats().matchmakingPlayers, 0);
  assert.deepEqual(cancelled.messages.at(-1), { type: 'matchmaking_cancelled' });

  queue(manager, disconnected, '断线');
  disconnected.close();
  manager.handleDisconnect(disconnected);
  assert.equal(manager.getStats().matchmakingPlayers, 0);

  queue(manager, halfOpen, '超时');
  manager.cleanupStale(Date.now() + 51_000);
  assert.equal(manager.getStats().matchmakingPlayers, 0);
  const timeout = halfOpen.messages.at(-1);
  assert.equal(timeout?.type === 'error' && timeout.code, 'MATCHMAKING_TIMEOUT');

  queue(manager, remaining, '新玩家');
  assert.equal(remaining.messages.at(-1)?.type, 'matchmaking_status');
  assert.equal(manager.getStats().rooms, 0);
});

test('Demon quick match waits for four players without consuming the duel queue', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const duel = new QueueSocket();
  const demonPlayers = Array.from({ length: 4 }, () => new QueueSocket());
  queue(manager, duel, 'Duel player');

  for (const [index, socket] of demonPlayers.slice(0, 3).entries()) {
    queue(manager, socket, `Demon player ${index}`, 'demon');
    assert.deepEqual(demonPlayers[0].messages.at(-1), {
      type: 'matchmaking_status',
      playerCount: index + 1,
      maxPlayers: 4,
    });
    assert.equal(manager.getStats().rooms, 0);
  }
  queue(manager, demonPlayers[1], 'Demon player 1', 'demon');
  assert.equal(manager.getStats().matchmakingPlayers, 4);

  queue(manager, demonPlayers[3], 'Demon player 3', 'demon');
  const assignments = demonPlayers.map((socket) => socket.messages.at(-1));
  const first = assignments[0];
  assert.ok(first?.type === 'room_joined');
  assert.equal(first.room.mode, 'demon');
  assert.equal(first.room.status, 'playing');
  assert.equal(first.room.maxPlayers, 4);
  assert.equal(first.room.players.length, 4);
  assert.equal(new Set(first.room.players.map((player) => player.styleId)).size, 4);
  assert.equal(first.room.game?.phase, 'demon_setup');
  assert.equal(first.room.game.rps, undefined);
  const demon = first.room.game.demon;
  assert.ok(demon);
  assert.equal(first.room.game.currentTurnPlayerId, demon.demonPlayerId);
  assert.equal(demon.warriorOrder.length, 3);

  const ids = [];
  const tokens = [];
  for (const assignment of assignments) {
    assert.ok(assignment?.type === 'room_joined');
    assert.deepEqual(assignment.room, first.room);
    ids.push(assignment.playerId);
    tokens.push(assignment.sessionToken);
  }
  assert.deepEqual(new Set(ids), new Set([demon.demonPlayerId, ...demon.warriorOrder]));
  assert.equal(new Set(tokens).size, 4);
  assert.equal(manager.getStats().matchmakingPlayers, 1);
  assert.deepEqual(duel.messages.at(-1), { type: 'matchmaking_status', playerCount: 1, maxPlayers: 2 });

  // If cancellation crosses the assignment, the new room takes precedence.
  manager.handleMessage(demonPlayers[0], JSON.stringify({ type: 'cancel_matchmaking' }));
  assert.equal(demonPlayers[0].messages.at(-1), first);
  demonPlayers[0].close();
  manager.handleDisconnect(demonPlayers[0]);
  const resume = new QueueSocket();
  manager.handleMessage(resume, JSON.stringify({
    type: 'reconnect_room',
    roomCode: first.room.roomCode,
    sessionToken: first.sessionToken,
  }));
  const rejoined = resume.messages.find((message) => message.type === 'room_joined');
  assert.ok(rejoined);
  assert.equal(rejoined.playerId, first.playerId);
  assert.equal(rejoined.room.game?.demon?.demonPlayerId, demon.demonPlayerId);
  assert.deepEqual(rejoined.room.game?.demon?.warriorOrder, demon.warriorOrder);

  const currentDemon = ids.indexOf(demon.demonPlayerId);
  manager.handleMessage(currentDemon === 0 ? resume : demonPlayers[currentDemon], JSON.stringify({
    type: 'confirm_demon_setup',
    positions: first.room.game.caps.map(({ playerId, x, y }) => ({ playerId, x, y })),
  }));
  const active = resume.messages.at(-1);
  assert.ok(active?.type === 'room_updated');
  assert.equal(active.room.game?.phase, 'playing');
  assert.equal(active.room.game?.currentTurnPlayerId, demon.demonPlayerId);

  const duelOpponent = new QueueSocket();
  queue(manager, duelOpponent, 'Duel opponent');
  const duelMatch = duel.messages.at(-1);
  assert.ok(duelMatch?.type === 'room_joined');
  assert.equal(duelMatch.room.mode, 'snooker');
  assert.equal(duelMatch.room.game?.phase, 'rps');
});

test('Demon waiting count drops on cancel, disconnect, mode switch and timeout', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const duel = new QueueSocket();
  const control = new QueueSocket();
  const leave = new QueueSocket();
  const waiting = (count: number) => {
    assert.deepEqual(control.messages.at(-1), {
      type: 'matchmaking_status',
      playerCount: count,
      maxPlayers: 4,
    });
  };
  queue(manager, control, 'Waiting', 'demon');
  queue(manager, leave, 'Leaving', 'demon');
  waiting(2);
  manager.handleMessage(leave, JSON.stringify({ type: 'cancel_matchmaking' }));
  assert.deepEqual(leave.messages.at(-1), { type: 'matchmaking_cancelled' });
  waiting(1);

  queue(manager, leave, 'Leaving', 'demon');
  leave.close();
  manager.handleDisconnect(leave);
  waiting(1);

  queue(manager, duel, 'Switching', 'demon');
  waiting(2);
  queue(manager, duel, 'Switched');
  waiting(1);
  assert.equal(manager.getStats().matchmakingPlayers, 2);
  assert.deepEqual(duel.messages.at(-1), { type: 'matchmaking_status', playerCount: 1, maxPlayers: 2 });

  manager.cleanupStale(Date.now() + 51_000);
  assert.equal(manager.getStats().matchmakingPlayers, 0);
  const timeout = control.messages.at(-1);
  assert.equal(timeout?.type === 'error' && timeout.code, 'MATCHMAKING_TIMEOUT');
});
