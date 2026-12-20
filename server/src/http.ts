import type { NextFunction, Request, Response } from 'express';
import { ZodError, type ZodType } from 'zod';

export class HttpError extends Error {
  constructor(public readonly status: number, message: string, public readonly details?: unknown) {
    super(message);
  }
}

export const notFound = (what = 'Resource'): HttpError => new HttpError(404, `${what} not found`);

/** Validate and coerce input with a zod schema, throwing a 400 on failure. */
export function parse<S extends ZodType>(schema: S, input: unknown): S['_output'] {
  const res = schema.safeParse(input);
  if (!res.success) {
    throw new HttpError(400, 'Validation failed', res.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return res.data;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID_RE.test(s);
export function uuidParam(req: Request, name = 'id'): string {
  const v = req.params[name];
  if (!isUuid(v)) throw notFound();
  return v;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, details: err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: 'Validation failed', details: err.issues });
    return;
  }
  const pgCode = (err as { code?: string }).code;
  if (pgCode === '23505') {
    res.status(409).json({ error: 'A record with that name already exists' });
    return;
  }
  if (pgCode === '23503') {
    res.status(400).json({ error: 'Referenced record does not exist' });
    return;
  }
  if ((err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Malformed JSON body' });
    return;
  }
  console.error('[http] unhandled error', err);
  res.status(500).json({ error: 'Internal server error' });
}
