import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

/** AES-256-GCM key derived from SECRETS_KEY. */
const key = createHash('sha256').update(config.secretsKey).digest();
const PREFIX = 'enc:v1:';

/** Encrypt a secret for storage: `enc:v1:<iv>.<tag>.<ciphertext>` (base64url). */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, enc].map((b) => b.toString('base64url')).join('.');
}

export function decryptSecret(stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  const [iv, tag, enc] = stored.slice(PREFIX.length).split('.').map((p) => Buffer.from(p, 'base64url'));
  if (!iv || !tag || !enc) throw new Error('Malformed encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export const randomToken = (bytes = 24): string => randomBytes(bytes).toString('base64url');

/**
 * Replace every occurrence of the given secret values with a mask, in strings nested anywhere in `value`
 * (object keys included). Works on the values themselves, not on their JSON text, so secrets containing
 * characters that JSON escapes (" \ control characters) are masked too.
 */
export function maskSecrets<T>(value: T, secrets: readonly string[]): T {
  // Longest first, so a secret that contains another one is masked whole.
  const active = [...new Set(secrets.filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  if (!active.length || value == null) return value;
  const mask = (s: string) => active.reduce((acc, sec) => acc.split(sec).join('••••••'), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mask(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [mask(k), walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}
