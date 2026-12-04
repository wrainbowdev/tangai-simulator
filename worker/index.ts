import { RoomManager, type RoomSocket } from '../server/rooms.js';

interface DurableObjectStorageLike {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface FetcherLike {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ROOM_HUB: DurableObjectNamespaceLike;
  ASSETS: FetcherLike;
}

interface WorkersWebSocket {
  readonly readyState: number;
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

declare const WebSocketPair: {
  new (): { 0: WorkersWebSocket; 1: WorkersWebSocket };
};

class WorkerRoomSocket implements RoomSocket {
  private closed = false;

  constructor(private readonly ws: WorkersWebSocket) {}

  get readyState(): number {
    if (this.closed) return 3;
    return typeof this.ws.readyState === 'number' ? this.ws.readyState : 1;
  }

  send(data: string): void {
    if (this.closed) return;
    this.ws.send(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close(code, reason);
    } catch {
      // ignore close errors
    }
  }

  markClosed(): void {
    this.closed = true;
  }
}

export class RoomHub {
  private readonly roomManager = new RoomManager({ autoCleanup: false });
  private lastCleanupAt = 0;

  constructor(private readonly state: DurableObjectStateLike) {}

  private maybeCleanupAndSchedule(): void {
    const now = Date.now();
    if (now - this.lastCleanupAt >= 10_000) {
      this.lastCleanupAt = now;
      this.roomManager.cleanupStale();
    }
    const { rooms, matchmakingPlayers } = this.roomManager.getStats();
    if (rooms > 0 || matchmakingPlayers > 0) {
      this.state.storage
        .getAlarm()
        .then((existing) => {
          if (existing === null) {
            return this.state.storage.setAlarm(Date.now() + 10_000);
          }
        })
        .catch(() => {
          // ignore alarm scheduling errors
        });
    }
  }

  async alarm(): Promise<void> {
    this.lastCleanupAt = Date.now();
    this.roomManager.cleanupStale();
    const { rooms, matchmakingPlayers } = this.roomManager.getStats();
    if (rooms > 0 || matchmakingPlayers > 0) {
      await this.state.storage.setAlarm(Date.now() + 10_000);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      this.roomManager.cleanupStale();
      return new Response(
        JSON.stringify({
          ok: true,
          name: 'Tangai Simulator',
          runtime: 'cloudflare-workers',
          ...this.roomManager.getStats(),
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,8})$/);
    if (roomMatch) {
      this.roomManager.cleanupStale();
      return new Response(
        JSON.stringify(this.roomManager.getRoomSummary(roomMatch[1])),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    if (url.pathname === '/ws') {
      const upgradeHeader = request.headers.get('Upgrade');
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const socket = new WorkerRoomSocket(server);

      server.addEventListener('message', (event: { data: unknown }) => {
        const raw = event.data;
        const text =
          typeof raw === 'string'
            ? raw
            : raw instanceof ArrayBuffer
              ? new TextDecoder().decode(raw)
              : String(raw);
        this.roomManager.handleMessage(socket, text);
        this.maybeCleanupAndSchedule();
      });

      server.addEventListener('close', () => {
        socket.markClosed();
        this.roomManager.handleDisconnect(socket);
        this.maybeCleanupAndSchedule();
      });

      server.addEventListener('error', () => {
        socket.markClosed();
        this.roomManager.handleDisconnect(socket);
        this.maybeCleanupAndSchedule();
      });

      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit & { webSocket: WorkersWebSocket });
    }

    return new Response('Not Found', { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) {
      const id = env.ROOM_HUB.idFromName('global-lobby');
      const stub = env.ROOM_HUB.get(id);
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
