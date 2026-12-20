import { Router } from 'express';
import { z } from 'zod';
import { adminOnly, createApiToken, hashPassword } from '../auth/index.js';
import { db } from '../db/index.js';
import { HttpError, notFound, parse, uuidParam } from '../http.js';
import { ROLES } from '../types.js';

export const usersRouter = Router();

usersRouter.get('/', adminOnly, async (_req, res) => {
  res.json(await db().query('SELECT id, email, name, role, created_at FROM users ORDER BY created_at'));
});

usersRouter.post('/', adminOnly, async (req, res) => {
  const body = parse(z.object({ email: z.string().email(), name: z.string().min(1), role: z.enum(ROLES), password: z.string().min(8) }), req.body);
  const [user] = await db().query(
    'INSERT INTO users (email, name, role, password_hash) VALUES (lower($1), $2, $3, $4) RETURNING id, email, name, role, created_at',
    [body.email, body.name, body.role, await hashPassword(body.password)],
  );
  res.status(201).json(user);
});

usersRouter.patch('/:id', adminOnly, async (req, res) => {
  const id = uuidParam(req);
  const body = parse(z.object({ name: z.string().min(1).optional(), role: z.enum(ROLES).optional(), password: z.string().min(8).optional() }), req.body);
  if (id === req.user!.id && body.role && body.role !== 'admin') throw new HttpError(400, 'You cannot remove your own admin role');
  const [user] = await db().query(
    `UPDATE users SET name = COALESCE($2, name), role = COALESCE($3, role), password_hash = COALESCE($4, password_hash)
      WHERE id = $1 RETURNING id, email, name, role, created_at`,
    [id, body.name ?? null, body.role ?? null, body.password ? await hashPassword(body.password) : null],
  );
  if (!user) throw notFound('User');
  res.json(user);
});

usersRouter.delete('/:id', adminOnly, async (req, res) => {
  const id = uuidParam(req);
  if (id === req.user!.id) throw new HttpError(400, 'You cannot delete yourself');
  await db().query('DELETE FROM users WHERE id = $1', [id]);
  res.status(204).end();
});

// ---- API tokens (for CI) ----------------------------------------------------
export const tokensRouter = Router();

tokensRouter.get('/', async (req, res) => {
  const all = req.user!.role === 'admin';
  res.json(await db().query(
    `SELECT t.id, t.name, t.prefix, t.created_at, t.last_used_at, u.email AS owner
       FROM api_tokens t JOIN users u ON u.id = t.user_id
      WHERE $1::boolean OR t.user_id = $2 ORDER BY t.created_at DESC`,
    [all, req.user!.id],
  ));
});

tokensRouter.post('/', async (req, res) => {
  if (req.user!.role === 'viewer') throw new HttpError(403, 'Viewers cannot create API tokens');
  if (req.user!.via === 'api_token') throw new HttpError(403, 'API tokens cannot mint new tokens');
  const { name } = parse(z.object({ name: z.string().min(1).max(100) }), req.body);
  const { id, token } = await createApiToken(req.user!.id, name);
  res.status(201).json({ id, name, token, note: 'Store this token now - it will not be shown again.' });
});

tokensRouter.delete('/:id', async (req, res) => {
  const id = uuidParam(req);
  await db().query('DELETE FROM api_tokens WHERE id = $1 AND ($2::boolean OR user_id = $3)', [id, req.user!.role === 'admin', req.user!.id]);
  res.status(204).end();
});
