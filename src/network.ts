import type { ClientMessage, ServerMessage } from '../shared/protocol.js';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export interface NetworkHandlers {
  onStatusChange: (status: ConnectionStatus) => void;
  onMessage: (msg: ServerMessage) => void;
}

const SESSION_ROOM_KEY = 'tgs_room_code';
const SESSION_TOKEN_KEY = 'tgs_session_token';
const TAB_CLIENT_TOKEN_KEY = 'tgs_client_token';
const LAST_ROOM_SESSION_KEY = 'tgs_last_room_session';
const RESUME_TOKEN_TTL_MS = 15 * 60 * 1000;

function generateClientToken(): string {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fall through
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 14)}`;
}

function isRoomInitMessage(msg: ClientMessage): boolean {
  return (
    msg.type === 'create_room' ||
    msg.type === 'join_room' ||
    msg.type === 'join_matchmaking' ||
    msg.type === 'join_demon_matchmaking' ||
    msg.type === 'reconnect_room'
  );
}

export class NetworkClient {
  private ws: WebSocket | null = null;
  private handlers: NetworkHandlers;
  private status: ConnectionStatus = 'disconnected';
  private pendingQueue: ClientMessage[] = [];
  private pingTimer: number | null = null;
  private pongTimeout: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private lastReceivedAt = 0;
  private shouldStayConnected = false;

  // Stable per-tab client token so duplicate join/create clicks are always idempotent
  private clientToken: string;

  // Stored for seamless WeChat visibility-switch reconnection
  private activeRoomCode: string | null = null;
  private activeSessionToken: string | null = null;

  constructor(handlers: NetworkHandlers) {
    this.handlers = handlers;
    this.clientToken = this.loadOrCreateClientToken();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.shouldStayConnected) {
        this.ensureConnectedAndRejoin();
      }
    });
    window.addEventListener('pageshow', () => {
      if (this.shouldStayConnected) {
        this.ensureConnectedAndRejoin();
      }
    });
  }

  private loadOrCreateClientToken(): string {
    try {
      const existing =
        sessionStorage.getItem(TAB_CLIENT_TOKEN_KEY) ||
        sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (existing) {
        sessionStorage.setItem(TAB_CLIENT_TOKEN_KEY, existing);
        return existing;
      }
      const created = generateClientToken();
      sessionStorage.setItem(TAB_CLIENT_TOKEN_KEY, created);
      return created;
    } catch {
      return generateClientToken();
    }
  }

  public getClientToken(): string {
    return this.clientToken;
  }

  public getResumeTokenForRoom(roomCode: string): string | undefined {
    const normalized = roomCode.trim().toUpperCase();
    if (!normalized) return undefined;
    try {
      const raw = localStorage.getItem(LAST_ROOM_SESSION_KEY);
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as {
        roomCode?: string;
        sessionToken?: string;
        savedAt?: number;
      };
      if (
        parsed.roomCode === normalized &&
        typeof parsed.sessionToken === 'string' &&
        parsed.sessionToken &&
        parsed.sessionToken !== this.clientToken &&
        typeof parsed.savedAt === 'number' &&
        Date.now() - parsed.savedAt < RESUME_TOKEN_TTL_MS
      ) {
        return parsed.sessionToken;
      }
    } catch {
      // ignore storage errors
    }
    return undefined;
  }

  public clearLastRoomSession(): void {
    try {
      localStorage.removeItem(LAST_ROOM_SESSION_KEY);
    } catch {
      // ignore
    }
  }

  public setSession(roomCode: string | null, sessionToken: string | null): void {
    this.activeRoomCode = roomCode;
    this.activeSessionToken = sessionToken;
    try {
      if (roomCode && sessionToken) {
        this.clientToken = sessionToken;
        sessionStorage.setItem(TAB_CLIENT_TOKEN_KEY, sessionToken);
        sessionStorage.setItem(SESSION_ROOM_KEY, roomCode);
        sessionStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
        localStorage.setItem(
          LAST_ROOM_SESSION_KEY,
          JSON.stringify({
            roomCode: roomCode.trim().toUpperCase(),
            sessionToken,
            savedAt: Date.now(),
          }),
        );
      } else {
        sessionStorage.removeItem(SESSION_ROOM_KEY);
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }

  public getSavedSession(): { roomCode: string; sessionToken: string } | null {
    try {
      const roomCode = sessionStorage.getItem(SESSION_ROOM_KEY);
      const sessionToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (roomCode && sessionToken) return { roomCode, sessionToken };
    } catch {
      // ignore
    }
    return null;
  }

  private getWsUrl(): string {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.handlers.onStatusChange(next);
  }

  public connect(): void {
    this.shouldStayConnected = true;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.setStatus('connecting');
    const ws = new WebSocket(this.getWsUrl());
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this.lastReceivedAt = Date.now();
      this.setStatus('connected');
      this.startHeartbeat();

      // Resume the active room only when no room entry request is queued.
      const hasRoomInit = this.pendingQueue.some((m) => isRoomInitMessage(m));
      if (!hasRoomInit && this.activeRoomCode && this.activeSessionToken) {
        this.sendRaw({
          type: 'reconnect_room',
          roomCode: this.activeRoomCode,
          sessionToken: this.activeSessionToken,
        });
      }

      while (this.pendingQueue.length > 0) {
        const msg = this.pendingQueue.shift()!;
        this.sendRaw(msg);
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastReceivedAt = Date.now();
      this.clearPongTimeout();
      try {
        const msg = JSON.parse(String(ev.data)) as ServerMessage;
        if (msg.type === 'pong') return;
        this.handlers.onMessage(msg);
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.stopHeartbeat();
      this.clearPongTimeout();
      this.ws = null;
      if (this.shouldStayConnected && this.activeRoomCode) {
        this.setStatus('disconnected');
        this.scheduleReconnect();
      } else {
        // Failed before joining a room: drop stale queued init requests so retries stay clean
        this.pendingQueue = this.pendingQueue.filter((m) => !isRoomInitMessage(m));
        this.shouldStayConnected = false;
        this.setStatus('disconnected');
      }
    };

    ws.onerror = () => {
      // onclose will handle cleanup/retry
    };
  }

  private ensureConnectedAndRejoin(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
      return;
    }
    // Probe half-open sockets that may have died while WeChat was backgrounded
    this.sendRaw({ type: 'ping' });
    this.armPongTimeout(5000);
  }

  private armPongTimeout(ms: number): void {
    this.clearPongTimeout();
    this.pongTimeout = window.setTimeout(() => {
      this.pongTimeout = null;
      if (this.ws && this.shouldStayConnected) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
      }
    }, ms);
  }

  private clearPongTimeout(): void {
    if (this.pongTimeout !== null) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delays = [600, 1200, 2000];
    const delay = delays[Math.min(this.reconnectAttempts, delays.length - 1)];
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldStayConnected) {
        this.connect();
      }
    }, delay);
  }

  /**
   * Actively probe an open socket (or reconnect if closed) when waiting on a
   * critical server reply such as `shot_executed` over flaky mobile cellular.
   */
  public probeConnection(timeoutMs = 3000): void {
    if (!this.shouldStayConnected) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
      return;
    }
    this.sendRaw({ type: 'ping' });
    this.armPongTimeout(timeoutMs);
  }

  /**
   * Wake up an idle 4G/5G radio (RRC_CONNECTED) and verify socket liveness
   * right when the player begins charging, before the shot is released.
   */
  public warmUpIfIdle(idleMs = 6000): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pongTimeout !== null) return;
    if (Date.now() - this.lastReceivedAt < idleMs) return;
    this.sendRaw({ type: 'ping' });
    this.armPongTimeout(4500);
  }

  /**
   * Send ephemeral preview frames (aim_update, setup preview) only when the
   * socket is open and uncongested so they never block critical `shoot` frames.
   */
  public sendVolatile(msg: ClientMessage, maxBufferedBytes = 512): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.ws.bufferedAmount > maxBufferedBytes) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      this.sendRaw({ type: 'ping' });
      this.armPongTimeout(8000);
    }, 15_000);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendRaw(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  public send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return;
    }
    if (isRoomInitMessage(msg)) {
      // Keep only the latest room entry request while connecting.
      this.pendingQueue = this.pendingQueue.filter((m) => !isRoomInitMessage(m));
    }
    this.pendingQueue.push(msg);
    this.connect();
  }

  public disconnect(clearResume = true): void {
    this.shouldStayConnected = false;
    this.reconnectAttempts = 0;
    this.setSession(null, null);
    if (clearResume) {
      this.clearLastRoomSession();
    }
    this.pendingQueue = [];
    this.stopHeartbeat();
    this.clearPongTimeout();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close();
      } catch {
        // ignore
      }
    }
    this.setStatus('disconnected');
  }
}
