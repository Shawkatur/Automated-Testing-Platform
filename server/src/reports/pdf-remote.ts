import { randomUUID } from 'node:crypto';
import { KEYS, newRedisConnection, redis } from '../redis.js';

const PDF_TIMEOUT_S = 60;

export interface PdfJob { id: string; html: string }
export type PdfReply = { ok: true; pdf: string } | { ok: false; error: string };

/** Ask a Playwright worker to render HTML to PDF and wait for the reply (request/reply over Redis lists). */
export async function renderPdfViaWorker(html: string): Promise<Buffer> {
  const job: PdfJob = { id: randomUUID(), html };
  const resultKey = KEYS.pdfResult(job.id);
  const conn = newRedisConnection();
  try {
    await redis().lpush(KEYS.pdfJobs, JSON.stringify(job));
    const reply = await conn.brpop(resultKey, PDF_TIMEOUT_S);
    if (!reply) {
      await redis().lrem(KEYS.pdfJobs, 1, JSON.stringify(job)).catch(() => undefined);
      throw new Error(`no Playwright worker rendered the PDF within ${PDF_TIMEOUT_S}s - is the worker running?`);
    }
    const parsed = JSON.parse(reply[1]) as PdfReply;
    if (!parsed.ok) throw new Error(parsed.error);
    return Buffer.from(parsed.pdf, 'base64');
  } finally {
    conn.disconnect();
  }
}
