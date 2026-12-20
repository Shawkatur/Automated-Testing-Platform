import express, { type Request, type Response, type NextFunction } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { authenticate } from './auth/index.js';
import { config } from './config.js';
import { demoRouter } from './demo/app.js';
import { errorHandler, HttpError } from './http.js';
import { artifactStore, normalizeKey } from './storage/index.js';
import { authRouter } from './routes/auth.js';
import { ciRouter } from './routes/ci.js';
import { defectsRouter } from './routes/defects.js';
import { environmentsRouter } from './routes/environments.js';
import { runsRouter } from './routes/runs.js';
import { statsRouter } from './routes/stats.js';
import { casesRouter, suitesRouter } from './routes/suites.js';
import { tokensRouter, usersRouter } from './routes/users.js';
import { BROWSERS, CASE_TYPES, CATEGORIES, COMPARE_OPS, ROLES, VIEWPORTS } from './types.js';
import { VIEWPORT_PRESETS } from './engine/ui-runner.js';

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(express.json({ limit: '2mb' }));
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  app.get('/healthz', (_req, res) => { res.json({ status: 'ok' }); });
  app.use('/demo', demoRouter);

  app.use('/api/auth', authRouter);
  const api = express.Router();
  api.use(authenticate);
  api.get('/meta', (_req, res) => {
    res.json({ roles: ROLES, categories: CATEGORIES, caseTypes: CASE_TYPES, browsers: BROWSERS, viewports: VIEWPORTS, viewportPresets: VIEWPORT_PRESETS, compareOps: COMPARE_OPS });
  });
  api.use('/users', usersRouter);
  api.use('/tokens', tokensRouter);
  api.use('/environments', environmentsRouter);
  api.use('/suites', suitesRouter);
  api.use('/cases', casesRouter);
  api.use('/runs', runsRouter);
  api.use('/defects', defectsRouter);
  api.use('/stats', statsRouter);
  api.use('/ci', ciRouter);
  app.use('/api', api);
  app.use('/api', (_req: Request, _res: Response, next: NextFunction) => next(new HttpError(404, 'Not found')));

  // Screenshots / videos (auth via ?access_token= so they work in <img>/<video> tags)
  app.use('/artifacts', authenticate, async (req: Request, res: Response) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    let key: string;
    try { key = normalizeKey(decodeURIComponent(req.path)); } catch { throw new HttpError(404, 'Not found'); }
    const obj = await artifactStore().get(key);
    if (!obj) throw new HttpError(404, 'Not found');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (obj.localPath) return void res.sendFile(obj.localPath, { dotfiles: 'deny', cacheControl: false });
    res.type(obj.contentType).setHeader('Content-Length', String(obj.size));
    if (req.method === 'HEAD') return void res.end();
    obj.body().on('error', () => res.destroy()).pipe(res);
  });

  // Production: serve the built dashboard SPA
  if (existsSync(join(config.webDist, 'index.html'))) {
    app.use(express.static(config.webDist, { index: false, maxAge: '1h' }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
      res.sendFile(join(config.webDist, 'index.html'));
    });
  }

  app.use(errorHandler);
  return app;
}
