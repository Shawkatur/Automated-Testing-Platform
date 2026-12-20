import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { config } from '../config.js';

/**
 * Where failure screenshots, videos and other run artifacts live.
 *
 * Keys are relative, slash-separated paths such as `runs/<runId>/<resultId>-1/failure-123.png`.
 * The database stores them as URLs (`/artifacts/<key>`) and the API serves them via `GET /artifacts/<key>`,
 * so the storage backend can change without touching stored results.
 *
 * Only a local-filesystem driver exists today. To add S3 or Cloudflare R2 (S3-compatible), implement this
 * interface with @aws-sdk/client-s3 (R2: set `endpoint` to https://<account>.r2.cloudflarestorage.com),
 * register it in createArtifactStore() and select it with ARTIFACT_STORAGE.
 */
export interface ArtifactStore {
  readonly driver: string;
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  /** Upload a file that exists on local disk (e.g. a Playwright video), then the caller may delete it. */
  putFile(key: string, filePath: string, contentType?: string): Promise<void>;
  /** Returns null when the object does not exist. */
  get(key: string): Promise<StoredObject | null>;
  getBuffer(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
}

export interface StoredObject {
  body: () => Readable;
  size: number;
  contentType: string;
  /** Set by drivers that keep files on local disk, so the HTTP layer can serve them with Range support. */
  localPath?: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webm': 'video/webm', '.mp4': 'video/mp4',
  '.pdf': 'application/pdf', '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8',
};
export const contentTypeFor = (key: string): string => CONTENT_TYPES[extname(key).toLowerCase()] ?? 'application/octet-stream';

/** Validate and normalise a key; throws on traversal attempts or absolute paths. */
export function normalizeKey(key: string): string {
  const parts = key.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || p.includes('\0') || p.startsWith('.'))) throw new Error(`Invalid artifact key: ${key}`);
  return parts.join('/');
}

export const ARTIFACT_URL_PREFIX = '/artifacts/';
export const artifactUrl = (key: string): string => `${ARTIFACT_URL_PREFIX}${normalizeKey(key)}`;
/** `/artifacts/<key>` → `<key>`, or null for anything else. */
export function keyFromUrl(url: string): string | null {
  if (!url.startsWith(ARTIFACT_URL_PREFIX)) return null;
  try { return normalizeKey(decodeURIComponent(url.slice(ARTIFACT_URL_PREFIX.length))); } catch { return null; }
}

export class LocalArtifactStore implements ArtifactStore {
  readonly driver = 'local';
  constructor(private readonly root: string) {}

  private path(key: string): string {
    const file = resolve(this.root, normalizeKey(key));
    if (!file.startsWith(this.root + sep)) throw new Error(`Invalid artifact key: ${key}`);
    return file;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
  }

  async putFile(key: string, filePath: string): Promise<void> {
    const file = this.path(key);
    await mkdir(dirname(file), { recursive: true });
    await copyFile(filePath, file);
  }

  async get(key: string): Promise<StoredObject | null> {
    const file = this.path(key);
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) return null;
    return { body: () => createReadStream(file), size: st.size, contentType: contentTypeFor(key), localPath: file };
  }

  async getBuffer(key: string): Promise<Buffer | null> {
    return readFile(this.path(key)).catch(() => null);
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}

let store: ArtifactStore | undefined;

export function createArtifactStore(driver = config.artifactStorage): ArtifactStore {
  switch (driver) {
    case 'local': return new LocalArtifactStore(config.artifactsDir);
    // case 's3': case 'r2': return new S3ArtifactStore({ bucket, region, endpoint, credentials });
    default: throw new Error(`Unknown ARTIFACT_STORAGE "${driver}" (supported: local)`);
  }
}

export function artifactStore(): ArtifactStore {
  store ??= createArtifactStore();
  return store;
}
