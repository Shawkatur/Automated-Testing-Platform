import { Router } from 'express';
import { z } from 'zod';
import { authenticate, hashPassword, signSession, verifyPassword } from '../auth/index.js';
import { db } from '../db/index.js';
import { HttpError, parse } from '../http.js';

export const authRouter = Router();

// Very small in-memory brute-force guard: 10 failed attempts per email+IP per 15 minutes.
const failures = new Map<string, { count: number; until: number }>();

authRouter.post('/login', async (req, res) => {
  const { email, password } = parse(z.object({ email: z.string().email(), password: z.string().min(1) }), req.body);
  const key = `${email.toLowerCase()}|${req.ip}`;
  const f = failures.get(key);
  if (f && f.count >= 10 && f.until > Date.now()) throw new HttpError(429, 'Too many failed attempts - try again later');

  const [user] = await db().query<{ id: string; email: string; name: string; role: string; password_hash: string }>(
    'SELECT id, email, name, role, password_hash FROM users WHERE lower(email) = lower($1)', [email],
  );
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    failures.set(key, { count: (f && f.until > Date.now() ? f.count : 0) + 1, until: Date.now() + 15 * 60_000 });
    throw new HttpError(401, 'Invalid email or password');
  }
  failures.delete(key);
  res.json({ token: signSession(user), user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});

authRouter.get('/me', authenticate, (req, res) => {
  res.json({ user: req.user });
});

authRouter.post('/password', authenticate, async (req, res) => {
  const { currentPassword, newPassword } = parse(z.object({ currentPassword: z.string(), newPassword: z.string().min(8) }), req.body);
  const [row] = await db().query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [req.user!.id]);
  if (!row || !(await verifyPassword(currentPassword, row.password_hash))) throw new HttpError(400, 'Current password is incorrect');
  await db().query('UPDATE users SET password_hash = $2 WHERE id = $1', [req.user!.id, await hashPassword(newPassword)]);
  res.status(204).end();
});
