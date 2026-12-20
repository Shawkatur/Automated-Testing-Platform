import { Router, type Request } from 'express';
import { db } from '../db/index.js';
import { DEMO_PAGE } from './page.js';

/**
 * A small, deliberately simple "system under test" bundled with the platform so the
 * sample suites work out of the box. It is NOT part of the platform API and has its own fake auth.
 */
export const demoRouter = Router();

const DEMO_USERS: Record<string, string> = { 'demo@example.com': 'demo123' };
const tokenFor = (email: string) => `demo_${Buffer.from(email).toString('base64url')}`;
function userFrom(req: Request): string | null {
  const m = /^Bearer demo_([\w-]+)$/.exec(req.headers.authorization ?? '');
  if (!m) return null;
  const email = Buffer.from(m[1]!, 'base64url').toString();
  return email in DEMO_USERS ? email : null;
}
const toTodo = (r: { id: number; title: string; done: boolean; created_at: Date }) => ({ id: r.id, title: r.title, done: r.done, createdAt: r.created_at });

demoRouter.get('/', (_req, res) => { res.type('html').send(DEMO_PAGE); });

demoRouter.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'tasknest-demo', uptimeSeconds: Math.round(process.uptime()) });
});

demoRouter.post('/api/login', (req, res) => {
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
  if (!email || !password || DEMO_USERS[email] !== password) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }
  res.json({ token: tokenFor(email), user: { email } });
});

/** Endpoint with an intentional random 40% failure rate - demonstrates retries & flaky-test detection. */
demoRouter.get('/api/flaky', (_req, res) => {
  if (Math.random() < 0.4) res.status(503).json({ error: 'Upstream temporarily unavailable' });
  else res.json({ status: 'ok' });
});

/** Endpoint with configurable latency - demonstrates latency assertions. */
demoRouter.get('/api/slow', async (req, res) => {
  const ms = Math.min(Number(req.query.ms) || 500, 10_000);
  await new Promise((r) => setTimeout(r, ms));
  res.json({ delayedMs: ms });
});

demoRouter.use('/api/todos', (req, res, next) => {
  const user = userFrom(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  res.locals.user = user;
  next();
});

demoRouter.get('/api/todos', async (_req, res) => {
  const rows = await db().query<{ id: number; title: string; done: boolean; created_at: Date }>(
    'SELECT * FROM demo_todos WHERE owner = $1 ORDER BY id DESC LIMIT 100', [res.locals.user],
  );
  res.json({ items: rows.map(toTodo), total: rows.length });
});

demoRouter.post('/api/todos', async (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!title) {
    res.status(400).json({ error: 'Title is required' });
    return;
  }
  if (title.length > 200) {
    res.status(400).json({ error: 'Title is too long' });
    return;
  }
  const [row] = await db().query<{ id: number; title: string; done: boolean; created_at: Date }>(
    'INSERT INTO demo_todos (title, owner) VALUES ($1, $2) RETURNING *', [title, res.locals.user],
  );
  res.status(201).json(toTodo(row!));
});

demoRouter.get('/api/todos/:id', async (req, res) => {
  const [row] = await db().query<{ id: number; title: string; done: boolean; created_at: Date }>(
    'SELECT * FROM demo_todos WHERE id = $1 AND owner = $2', [Number(req.params.id) || 0, res.locals.user],
  );
  if (!row) {
    res.status(404).json({ error: 'Todo not found' });
    return;
  }
  res.json(toTodo(row));
});

demoRouter.put('/api/todos/:id', async (req, res) => {
  const { title, done } = (req.body ?? {}) as { title?: string; done?: boolean };
  const [row] = await db().query<{ id: number; title: string; done: boolean; created_at: Date }>(
    'UPDATE demo_todos SET title = COALESCE($3, title), done = COALESCE($4, done) WHERE id = $1 AND owner = $2 RETURNING *',
    [Number(req.params.id) || 0, res.locals.user, typeof title === 'string' && title.trim() ? title.trim() : null, typeof done === 'boolean' ? done : null],
  );
  if (!row) {
    res.status(404).json({ error: 'Todo not found' });
    return;
  }
  res.json(toTodo(row));
});

demoRouter.delete('/api/todos/:id', async (req, res) => {
  const rows = await db().query('DELETE FROM demo_todos WHERE id = $1 AND owner = $2 RETURNING id', [Number(req.params.id) || 0, res.locals.user]);
  if (!rows.length) {
    res.status(404).json({ error: 'Todo not found' });
    return;
  }
  res.status(204).end();
});
