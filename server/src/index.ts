import { createServer } from 'node:http';
import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb, initDb } from './db/index.js';
import { recoverRuns, runQueue } from './engine/queue.js';
import { attachRealtime, closeRealtime, startRealtimeRelay } from './realtime.js';
import { closeRedis, redisEnabled } from './redis.js';
import { ensureAdmin, seedDemo, warnDefaultPasswords } from './seed.js';

async function main(): Promise<void> {
  const database = await initDb();
  console.log(`[db] connected using ${database.driver}${database.driver === 'pglite' ? ` (${config.pgliteDir})` : ''}`);
  await ensureAdmin();
  await seedDemo();
  await warnDefaultPasswords();

  const server = createServer(createApp());
  attachRealtime(server);
  if (redisEnabled()) await startRealtimeRelay();
  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  console.log(`[http] QualityHub API listening on port ${config.port}, public URL ${config.publicUrl} (API /api, WebSocket /ws, demo app /demo)`);
  if (redisEnabled()) console.log('[queue] Redis mode - runs are executed by Playwright workers (npm run worker)');
  else await recoverRuns();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[http] ${signal} received - shutting down`);
    closeRealtime();
    server.close();
    await Promise.race([runQueue.idle(), new Promise((r) => setTimeout(r, 10_000))]);
    await closeRedis();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
