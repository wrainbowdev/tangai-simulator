import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager, type RoomSocket } from '../server/rooms.js';
import type { ClientMessage, ServerMessage } from '../shared/protocol.js';

class MockSocket implements RoomSocket {
  public readyState = 1;
  public messages: ServerMessage[] = [];
  public closed = false;

  send(data: string): void {
    if (this.readyState !== 1) return;
    this.messages.push(JSON.parse(data) as ServerMessage);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  lastMessage(): ServerMessage | undefined {
    return this.messages[this.messages.length - 1];
  }
}

function sendMsg(manager: RoomManager, ws: MockSocket, msg: ClientMessage): void {
  manager.handleMessage(ws, JSON.stringify(msg));
}

test('duplicate join_room on the same socket never creates ghost reconnecting players', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();
  const guestWs = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });
  const hostJoined = hostWs.lastMessage();
  assert.equal(hostJoined?.type, 'room_joined');
  const roomCode = hostJoined.room.roomCode;

  // Simulate accidental 4x join_room clicks sent over the same WebSocket (even without sessionToken)
  for (let i = 0; i < 4; i++) {
    sendMsg(manager, guestWs, {
      type: 'join_room',
      roomCode,
      playerName: '微信好友',
      styleId: 'soda-blue',
    });
  }

  const latest = hostWs.lastMessage();
  assert.equal(latest?.type, 'room_updated');
  assert.equal(latest.room.players.length, 2);
  assert.equal(
    latest.room.players.every((p) => p.connected),
    true,
    'all players should remain connected with zero reconnecting ghosts',
  );

  // 3rd player is rejected because room is strictly 1v1 (max 2 players)
  const thirdWs = new MockSocket();
  sendMsg(manager, thirdWs, {
    type: 'join_room',
    roomCode,
    playerName: '路人甲',
    styleId: 'lime-green',
    sessionToken: 'third-tok',
  });
  const fullErr = thirdWs.lastMessage();
  assert.equal(fullErr?.type, 'error');
  assert.equal(fullErr.code, 'ROOM_FULL');

  // Guest readies up and host starts game -> should succeed!
  sendMsg(manager, guestWs, { type: 'toggle_ready' });
  sendMsg(manager, hostWs, { type: 'start_game' });
  const started = hostWs.lastMessage();
  assert.equal(started?.type, 'room_updated');
  assert.equal(started.room.status, 'playing');
  assert.equal(started.room.players.length, 2);
});

test('join_room with same sessionToken across new socket rebinds cleanly without ghosts', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();
  const guestWs1 = new MockSocket();
  const guestWs2 = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });
  const roomCode = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_joined' }>).room.roomCode;

  sendMsg(manager, guestWs1, {
    type: 'join_room',
    roomCode,
    playerName: '微信好友',
    styleId: 'soda-blue',
    sessionToken: 'guest-tok-1',
  });
  sendMsg(manager, guestWs2, {
    type: 'join_room',
    roomCode,
    playerName: '微信好友',
    styleId: 'soda-blue',
    sessionToken: 'guest-tok-1',
  });

  assert.equal(guestWs1.closed, true);
  manager.handleDisconnect(guestWs1);

  const latest = hostWs.lastMessage();
  assert.equal(latest?.type, 'room_updated');
  assert.equal(latest.room.players.length, 2);
  assert.equal(latest.room.players[1].connected, true);
});

test('WeChat reopen with resumeToken reclaims disconnected seat without hijacking live tabs', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();
  const guestWs1 = new MockSocket();
  const guestWs2 = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });
  const roomCode = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_joined' }>).room.roomCode;

  // Multi-tab test: second tab sends host's token as resumeToken while host is STILL connected -> joins as P2, NOT hijacking host
  sendMsg(manager, guestWs1, {
    type: 'join_room',
    roomCode,
    playerName: '微信玩家',
    styleId: 'soda-blue',
    sessionToken: 'wx-old-tok',
    resumeToken: 'host-tok',
  });
  assert.equal(hostWs.closed, false);
  let snapshot = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(snapshot.players.length, 2);

  // Guest disconnects (closes WeChat WebView)
  manager.handleDisconnect(guestWs1);
  snapshot = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(snapshot.players[1].connected, false);

  // Guest reopens link in WeChat (new sessionStorage token, localStorage resumeToken = wx-old-tok)
  sendMsg(manager, guestWs2, {
    type: 'join_room',
    roomCode,
    playerName: '微信玩家',
    styleId: 'soda-blue',
    sessionToken: 'wx-new-tok',
    resumeToken: 'wx-old-tok',
  });

  snapshot = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_updated' }>).room;
  assert.equal(snapshot.players.length, 2, 'should reclaim disconnected seat instead of rejecting as ROOM_FULL');
  assert.equal(snapshot.players[1].connected, true);
});

test('duplicate create_room on same socket stays idempotent', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });
  const firstCode = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_joined' }>).room.roomCode;

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });

  assert.equal(manager.getStats().rooms, 1);
  const secondJoined = hostWs.messages.filter((m) => m.type === 'room_joined').at(-1);
  assert.equal(secondJoined?.type, 'room_joined');
  assert.equal(secondJoined.room.roomCode, firstCode);
});

test('host can kick offline guest and lobby auto-evicts offline guest after 20s', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();
  const guestWs = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 3,
    sessionToken: 'host-tok',
  });
  const roomCode = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_joined' }>).room.roomCode;

  sendMsg(manager, guestWs, {
    type: 'join_room',
    roomCode,
    playerName: '玩家A',
    styleId: 'soda-blue',
    sessionToken: 'g1-tok',
  });

  // Guest disconnects -> start_game blocked with PLAYER_OFFLINE
  manager.handleDisconnect(guestWs);
  sendMsg(manager, hostWs, { type: 'start_game' });
  const err = hostWs.lastMessage();
  assert.equal(err?.type, 'error');
  assert.equal(err.code, 'PLAYER_OFFLINE');

  // Host kicks offline guest -> back to 1 player
  const guestId = (guestWs.messages.find((m) => m.type === 'room_joined') as Extract<
    ServerMessage,
    { type: 'room_joined' }
  >).playerId;
  sendMsg(manager, hostWs, { type: 'kick_player', playerId: guestId });
  assert.equal(manager.getRoomSummary(roomCode).playerCount, 1);

  // New guest joins & disconnects -> cleanupStale after 21s evicts guest while keeping host
  const guest2Ws = new MockSocket();
  sendMsg(manager, guest2Ws, {
    type: 'join_room',
    roomCode,
    playerName: '玩家B',
    styleId: 'lime-green',
    sessionToken: 'g2-tok',
  });
  manager.handleDisconnect(guest2Ws);
  manager.cleanupStale(Date.now() + 21_000);
  const summary = manager.getRoomSummary(roomCode);
  assert.equal(summary.exists, true);
  assert.equal(summary.playerCount, 1);
});

test('online emoji broadcast and foul_decision / forfeit_resnooker flow work end-to-end', () => {
  const manager = new RoomManager({ autoCleanup: false });
  const hostWs = new MockSocket();
  const guestWs = new MockSocket();

  sendMsg(manager, hostWs, {
    type: 'create_room',
    playerName: '房主',
    styleId: 'cola-red',
    boX: 1,
    sessionToken: 'host-tok',
  });
  const roomCode = (hostWs.lastMessage() as Extract<ServerMessage, { type: 'room_joined' }>).room.roomCode;

  sendMsg(manager, guestWs, {
    type: 'join_room',
    roomCode,
    playerName: '对手',
    styleId: 'soda-blue',
    sessionToken: 'guest-tok',
  });
  sendMsg(manager, guestWs, { type: 'toggle_ready' });
  sendMsg(manager, hostWs, { type: 'start_game' });
  const startedMsg = hostWs.lastMessage();
  assert.equal(startedMsg?.type, 'room_updated');
  assert.equal(startedMsg.room.game?.phase, 'rps');
  const hostId = startedMsg.room.players[0].id;
  const guestId = startedMsg.room.players[1].id;

  // Shooting during RPS is ignored until RPS resolves
  const guestCountBeforeShot = guestWs.messages.length;
  sendMsg(manager, hostWs, { type: 'shoot', shot: { angle: 0, power: 0.52 } });
  assert.equal(guestWs.messages.length, guestCountBeforeShot);

  // Host picks rock -> host sees own choice, guest sees hidden choice
  sendMsg(manager, hostWs, { type: 'rps_choice', choice: 'rock' });
  const hostRps1 = hostWs.lastMessage();
  const guestRps1 = guestWs.lastMessage();
  assert.equal(hostRps1?.type, 'room_updated');
  assert.equal(guestRps1?.type, 'room_updated');
  assert.equal(hostRps1.room.game?.rps?.choices[hostId], 'rock');
  assert.equal(guestRps1.room.game?.rps?.choices[hostId], undefined);
  assert.deepEqual(guestRps1.room.game?.rps?.submittedPlayerIds, [hostId]);

  // Guest also picks rock -> draw -> stays in rps round 2
  sendMsg(manager, guestWs, { type: 'rps_choice', choice: 'rock' });
  const afterDraw = hostWs.lastMessage();
  assert.equal(afterDraw?.type, 'room_updated');
  assert.equal(afterDraw.room.game?.phase, 'rps');
  assert.equal(afterDraw.room.game?.rps?.round, 2);
  assert.equal(afterDraw.room.game?.rps?.lastResult?.winnerId, null);

  // Round 2: Host picks paper, Guest picks rock -> Host wins RPS and enters playing as starter
  sendMsg(manager, hostWs, { type: 'rps_choice', choice: 'paper' });
  sendMsg(manager, guestWs, { type: 'rps_choice', choice: 'rock' });
  const afterRpsWin = guestWs.lastMessage();
  assert.equal(afterRpsWin?.type, 'room_updated');
  assert.equal(afterRpsWin.room.game?.phase, 'playing');
  assert.equal(afterRpsWin.room.game?.currentTurnPlayerId, hostId);
  assert.equal(afterRpsWin.room.game?.openingStarterPlayerId, hostId);
  assert.equal(afterRpsWin.room.game?.rps?.lastResult?.choices[hostId], 'paper');
  assert.equal(afterRpsWin.room.game?.rps?.lastResult?.choices[guestId], 'rock');

  // Host sends emoji -> both sockets receive emoji_broadcast
  sendMsg(manager, hostWs, { type: 'send_emoji', emojiId: 'fire' });
  const hostEmoji = hostWs.lastMessage();
  const guestEmoji = guestWs.lastMessage();
  assert.equal(hostEmoji?.type, 'emoji_broadcast');
  assert.equal(guestEmoji?.type, 'emoji_broadcast');
  assert.equal(guestEmoji.reaction.emojiId, 'fire');

  // Host makes legal opening touch (caps at (20,42) and (60,42), angle 0, power 0.52)
  sendMsg(manager, hostWs, { type: 'shoot', shot: { angle: 0, power: 0.52 } });
  const shot1 = guestWs.lastMessage();
  assert.equal(shot1?.type, 'shot_executed');
  assert.equal(shot1.outcome.foul, false);
  assert.equal(shot1.nextState.isOpeningShot, false);

  // Guest deliberately misses upward -> enters foul_decision, host +1 pt
  sendMsg(manager, guestWs, { type: 'shoot', shot: { angle: -Math.PI / 2, power: 0.3 } });
  const shot2 = hostWs.lastMessage();
  assert.equal(shot2?.type, 'shot_executed');
  assert.equal(shot2.nextState.phase, 'foul_decision');
  assert.equal(shot2.nextState.players[0].score, 1);

  // Host chooses RESET -> guest enters resnooker mode
  sendMsg(manager, hostWs, { type: 'foul_decision', decision: 'reset' });
  const afterReset = guestWs.lastMessage();
  assert.equal(afterReset?.type, 'room_updated');
  assert.equal(afterReset.room.game?.inResnooker, true);

  // Guest chooses FORFEIT -> host gets +5 pts (total 6) & table resets to opening
  sendMsg(manager, guestWs, { type: 'forfeit_resnooker' });
  const afterForfeit = hostWs.lastMessage();
  assert.equal(afterForfeit?.type, 'room_updated');
  assert.equal(afterForfeit.room.game?.players[0].score, 6);
  assert.equal(afterForfeit.room.game?.isOpeningShot, true);
  assert.equal(afterForfeit.room.game?.inResnooker, false);
});
