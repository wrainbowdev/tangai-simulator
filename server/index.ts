import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { RoomManager } from './rooms.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve built frontend directory (works in both dev `server/index.ts` and built `dist-server/server/index.js`)
const PROJECT_ROOT = fs.existsSync(path.resolve(__dirname, '../package.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '../..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const roomManager = new RoomManager();

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function serveStaticFile(res: http.ServerResponse, filePath: string): boolean {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(urlObj.pathname);

  if (pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      name: 'Tangai Simulator',
      ...roomManager.getStats(),
    });
    return;
  }

  const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,8})$/);
  if (roomMatch) {
    sendJson(res, 200, roomManager.getRoomSummary(roomMatch[1]));
    return;
  }

  // Serve built static frontend in production
  if (fs.existsSync(DIST_DIR)) {
    const safeRelPath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const targetPath = path.join(
      DIST_DIR,
      safeRelPath === '/' || safeRelPath === '\\' ? 'index.html' : safeRelPath,
    );
    if (targetPath.startsWith(DIST_DIR) && serveStaticFile(res, targetPath)) {
      return;
    }
    // SPA fallback
    const indexHtml = path.join(DIST_DIR, 'index.html');
    if (serveStaticFile(res, indexHtml)) {
      return;
    }
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Tangai Simulator WebSocket Server is running. Start Vite dev server or build frontend first.');
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  let isAlive = true;

  ws.on('pong', () => {
    isAlive = true;
  });

  ws.on('message', (data) => {
    isAlive = true;
    const text = typeof data === 'string' ? data : data.toString('utf-8');
    roomManager.handleMessage(ws, text);
  });

  ws.on('close', () => {
    roomManager.handleDisconnect(ws);
  });

  ws.on('error', () => {
    roomManager.handleDisconnect(ws);
  });

  const pingInterval = setInterval(() => {
    if (!isAlive) {
      clearInterval(pingInterval);
      ws.terminate();
      return;
    }
    isAlive = false;
    try {
      ws.ping();
    } catch {
      clearInterval(pingInterval);
    }
  }, 25_000);

  ws.on('close', () => clearInterval(pingInterval));
});

server.listen(PORT, HOST, () => {
  console.log(`[Tangai Simulator] Server listening on http://${HOST}:${PORT}`);
  console.log(`[Tangai Simulator] WebSocket endpoint ws://${HOST}:${PORT}/ws`);
});
