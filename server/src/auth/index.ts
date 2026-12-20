import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { randomToken, sha256 } from '../crypto.js';
import { HttpError } from '../http.js';
import type { AuthUser, Role } from '../types.js';

export const API_TOKEN_PREFIX = 'qht_';

export const hashPassword = (pw: string): Promise<string> => bcrypt.hash(pw, 10);
export const verifyPassword = (pw: string, hash: string): Promise<boolean> => bcrypt.compare(pw, hash);

export function signSession(user: { id: string }): string {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: '12h' });
}

/** Create a CI/API token. The plain token is only returned once; only its hash is stored. */
export async function createApiToken(userId: string, name: string): Promise<{ id: string; token: string }> {
  const token = API_TOKEN_PREFIX + randomToken(24);
  const [row] = await db().query<{ id: string }>(
    'INSERT INTO api_tokens (name, token_hash, prefix, user_id) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, sha256(token), token.slice(0, 8), userId],
  );
  return { id: row!.id, token };
}

type UserRow = { id: string; email: string; name: string; role: Role };

/** Resolve a bearer credential (session JWT or API token) into a user. */
export async function resolveCredential(credential: string): Promise<AuthUser | null> {
  if (credential.startsWith(API_TOKEN_PREFIX)) {
    const [row] = await db().query<UserRow & { token_id: string }>(
      `SELECT u.id, u.email, u.name, u.role, t.id AS token_id
         FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`,
      [sha256(credential)],
    );
    if (!row) return null;
    void db().query('UPDATE api_tokens SET last_used_at = now() WHERE id = $1', [row.token_id]).catch(() => undefined);
    return { id: row.id, email: row.email, name: row.name, role: row.role, via: 'api_token' };
  }
  try {
    const payload = jwt.verify(credential, config.jwtSecret) as { sub?: string };
    if (!payload.sub) return null;
    const [row] = await db().query<UserRow>('SELECT id, email, name, role FROM users WHERE id = $1', [payload.sub]);
    return row ? { ...row, via: 'session' } : null;
  } catch {
    return null;
  }
}

export function extractCredential(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  // Query-string token: used by <img>/<video> artifact URLs, report downloads and the WebSocket handshake.
  const q = req.query.access_token;
  return typeof q === 'string' && q ? q : undefined;
}

/** Require any authenticated user. */
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const credential = extractCredential(req);
  const user = credential ? await resolveCredential(credential) : null;
  if (!user) throw new HttpError(401, 'Authentication required');
  req.user = user;
  next();
}

/**
 * Role-based access control.
 *  - viewer:      read-only access to everything (secret values are never returned to anyone)
 *  - qa_engineer: + manage suites, cases, environments, runs, defects and own API tokens
 *  - admin:       + manage users and every API token, delete environments
 */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw new HttpError(401, 'Authentication required');
    if (!roles.includes(req.user.role)) throw new HttpError(403, `Requires role: ${roles.join(' or ')}`);
    next();
  };
}

export const canWrite = requireRole('admin', 'qa_engineer');
export const adminOnly = requireRole('admin');
