import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { Redis } from 'ioredis';
import { resolveCredential } from './auth/index.js';
import { KEYS, newRedisConnection, redis, redisEnabled } from './redis.js';

export type RealtimeEvent =
  | { type: 'run.updated'; run: Record<string, unknown> }
  | { type: 'result.updated'; runId: string; result: Record<string, unknown> }
  | { type: 'log'; runId: string; entry: { ts: string; level: string; message: string } };

let wss: WebSocketServer | undefined;

/** Attach the live-streaming WebSocket endpoint (`/ws?access_token=...`). */
export function attachRealtime(server: Server): void {
  wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return void socket.destroy();
    const token = url.searchParams.get('access_token') ?? '';
    resolveCredential(token).then((user) => {
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return void socket.destroy();
      }
      wss!.handleUpgrade(req, socket, head, (ws) => {
        const alive = { v: true };
        ws.on('pong', () => { alive.v = true; });
        const ping = setInterval(() => {
          if (!alive.v) return ws.terminate();
          alive.v = false;
          ws.ping();
        }, 30_000);
        ws.on('close', () => clearInterval(ping));
        ws.send(JSON.stringify({ type: 'hello', user: { name: user.name, role: user.role } }));
      });
    }).catch(() => socket.destroy());
  });
}

/**
 * Broadcast an event to every connected dashboard. Clients filter by runId.
 * With Redis configured the event is published instead, so events emitted by Playwright workers (and by any API
 * replica) reach the dashboards connected to every API process through startRealtimeRelay().
 */
export function broadcast(event: RealtimeEvent): void {
  const data = JSON.stringify(event);
  if (redisEnabled()) {
    redis().publish(KEYS.events, data).catch((err: Error) => console.error('[realtime] publish failed:', err.message));
    return;
  }
  deliver(data);
}

function deliver(data: string): void {
  if (!wss) return;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(data);
  }
}

let relay: Redis | undefined;

/** API side of Redis mode: forward published events to this process's WebSocket clients. */
export async function startRealtimeRelay(): Promise<void> {
  relay = newRedisConnection();
  relay.on('message', (_channel: string, message: string) => deliver(message));
  await relay.subscribe(KEYS.events);
}

export function closeRealtime(): void {
  relay?.disconnect();
  relay = undefined;
  for (const c of wss?.clients ?? []) c.terminate();
  wss?.close();
  wss = undefined;
}
