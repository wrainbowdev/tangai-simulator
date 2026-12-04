import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomManager, type RoomSocket } from '../server/rooms.js';
import { MATCHMAKING_BO, type ServerMessage } from '../shared/protocol.js';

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

function queue(manager: RoomManager, socket: QueueSocket, playerName: string): void {
  manager.handleMessage(socket, JSON.stringify({
    type: 'join_matchmaking',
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
