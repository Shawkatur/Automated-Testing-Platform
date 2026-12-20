import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContextOptions, Page } from 'playwright';
import type { BrowserName, UiDefinition, UiStep, ViewportName } from '../types.js';
import { artifactUrl, type ArtifactStore } from '../storage/index.js';
import type { Account } from '../types.js';
import type { AccountSessions } from './accounts.js';
import { resolveUrl } from './api-runner.js';
import { interpolate, type Vars } from './interpolate.js';

export const VIEWPORT_PRESETS: Record<ViewportName, { width: number; height: number; mobile: boolean }> = {
  desktop: { width: 1440, height: 900, mobile: false },
  tablet: { width: 820, height: 1180, mobile: true },
  mobile: { width: 390, height: 844, mobile: true },
};

/** Lazily launches and shares one browser process per engine for the lifetime of a run. */
export class BrowserPool {
  private readonly browsers = new Map<BrowserName, Promise<Browser>>();

  get(name: BrowserName): Promise<Browser> {
    let p = this.browsers.get(name);
    if (!p) {
      p = import('playwright').then((pw) => pw[name].launch({ headless: true }));
      p.catch(() => this.browsers.delete(name));
      this.browsers.set(name, p);
    }
    return p;
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.browsers.values()].map(async (p) => (await p).close()));
    this.browsers.clear();
  }
}

export interface UiArtifact { kind: 'screenshot' | 'video'; name: string; path: string }

export interface UiOutcome {
  passed: boolean;
  error?: string;
  stack?: string;
  artifacts: UiArtifact[];
  logs: string[];
  finalUrl?: string;
}

function describe(step: UiStep): string {
  const { action, ...rest } = step;
  const args = Object.entries(rest).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  return `${action}${args ? ` ${args}` : ''}`;
}

async function poll(check: () => Promise<string | null>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = 'condition not met';
  while (Date.now() < deadline) {
    lastError = await check().catch((e: Error) => e.message);
    if (lastError === null) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(lastError ?? 'timed out');
}

interface StepEnv {
  baseUrl: string;
  timeout: number;
  shot: (name: string) => Promise<void>;
  /** Values captured by "extract" steps; later steps resolve {{name}} against them. */
  flowVars: Vars;
  /** Runs an account's sign-in steps in the current page ("login" step). */
  login?: (account: string) => Promise<void>;
}

async function executeStep(page: Page, step: UiStep, env: StepEnv): Promise<void> {
  const { baseUrl, timeout, shot, flowVars } = env;
  switch (step.action) {
    case 'goto': await page.goto(resolveUrl(step.url, baseUrl), { waitUntil: 'load', timeout: timeout * 2 }); return;
    case 'click': await page.locator(step.selector).first().click({ timeout }); return;
    case 'fill': await page.locator(step.selector).first().fill(step.value, { timeout }); return;
    case 'select': await page.locator(step.selector).first().selectOption(step.value, { timeout }); return;
    case 'check': await page.locator(step.selector).first().check({ timeout }); return;
    case 'hover': await page.locator(step.selector).first().hover({ timeout }); return;
    case 'press':
      if (step.selector) await page.locator(step.selector).first().press(step.key, { timeout });
      else await page.keyboard.press(step.key);
      return;
    case 'waitFor': await page.locator(step.selector).first().waitFor({ state: step.state, timeout }); return;
    case 'wait': await page.waitForTimeout(step.ms); return;
    case 'expectVisible':
      await page.locator(step.selector).first().waitFor({ state: 'visible', timeout }).catch(() => {
        throw new Error(`Expected "${step.selector}" to be visible`);
      });
      return;
    case 'expectHidden':
      await page.locator(step.selector).first().waitFor({ state: 'hidden', timeout }).catch(() => {
        throw new Error(`Expected "${step.selector}" to be hidden`);
      });
      return;
    case 'expectText':
      await poll(async () => {
        const loc = page.locator(step.selector).first();
        if (!(await loc.count())) return `Element "${step.selector}" not found`;
        const text = ((await loc.innerText()) ?? '').trim();
        const ok = step.exact ? text === step.text : text.includes(step.text);
        return ok ? null : `Expected "${step.selector}" to ${step.exact ? 'equal' : 'contain'} "${step.text}" but found "${text.slice(0, 200)}"`;
      }, timeout);
      return;
    case 'expectCount':
      await poll(async () => {
        const n = await page.locator(step.selector).count();
        return n === step.count ? null : `Expected ${step.count} element(s) matching "${step.selector}" but found ${n}`;
      }, timeout);
      return;
    case 'expectUrl':
      await poll(async () => (page.url().includes(step.contains) ? null : `Expected URL to contain "${step.contains}" but was "${page.url()}"`), timeout);
      return;
    case 'expectTitle':
      await poll(async () => {
        const t = await page.title();
        return t.includes(step.contains) ? null : `Expected title to contain "${step.contains}" but was "${t}"`;
      }, timeout);
      return;
    case 'expectNoHorizontalScroll': {
      // Runs in the browser; passed as a string so the server needs no DOM typings.
      const { scroll, client } = await page.evaluate<{ scroll: number; client: number }>(
        '({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })',
      );
      if (scroll > client + 1) throw new Error(`Page overflows horizontally: content is ${scroll}px wide in a ${client}px viewport`);
      return;
    }
    case 'screenshot': await shot(step.name); return;
    case 'extract': {
      const re = step.pattern ? new RegExp(step.pattern) : null;
      let value = '';
      await poll(async () => {
        const loc = page.locator(step.selector).first();
        if (!(await loc.count())) return `Element "${step.selector}" not found`;
        const text = ((await loc.innerText()) ?? '').trim();
        if (!re) { value = text; return null; }
        const m = re.exec(text);
        if (!m) return `"${step.selector}" text does not match /${step.pattern}/: "${text.replace(/\s+/g, ' ').slice(0, 200)}"`;
        value = m[1] ?? m[0];
        return null;
      }, timeout);
      flowVars[step.var] = value;
      return;
    }
    case 'login':
      if (!env.login) throw new Error('"login" cannot be used inside an account\'s own sign-in steps');
      await env.login(step.as);
      return;
  }
}

/** Run steps in order; returns the first failure (message prefixed with the step label). */
async function runSteps(page: Page, steps: UiStep[], env: StepEnv, log: (l: string) => void, labelPrefix = ''): Promise<Error | undefined> {
  for (const [i, rawStep] of steps.entries()) {
    const step = Object.keys(env.flowVars).length ? interpolate(rawStep, env.flowVars) : rawStep;
    const label = `${labelPrefix}step ${i + 1}/${steps.length}: ${describe(step)}`;
    const t0 = Date.now();
    try {
      await executeStep(page, step, env);
      log(`✓ ${label} (${Date.now() - t0}ms)`);
    } catch (err) {
      const error = err as Error;
      error.message = `${label} failed - ${error.message.split('\n')[0]}`;
      log(`✗ ${error.message}`);
      return error;
    }
  }
  return undefined;
}

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/** Sign an account in through its browser steps in a throwaway context and capture the session (cookies + storage). */
async function signInSession(browser: Browser, account: Account, sessions: AccountSessions, baseUrl: string, log: (l: string) => void): Promise<StorageState> {
  if (!account.uiLogin) throw new Error(`Account "${account.name}" has no browser sign-in steps`);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const steps = interpolate(account.uiLogin.steps, sessions.varsFor(account));
    const noShot = async () => undefined;
    const err = await runSteps(page, steps, { baseUrl, timeout: account.uiLogin.timeoutMs, shot: noShot, flowVars: {} }, log, `sign-in as ${account.name} · `);
    if (err) throw err;
    return await context.storageState();
  } finally {
    await context.close();
  }
}

export interface UiRunContext {
  pool: BrowserPool;
  /** Environment accounts and the run's sign-in cache (loginAs / login step). */
  sessions?: AccountSessions;
  browser: BrowserName;
  viewport: ViewportName;
  vars: Vars;
  /** Artifact storage and the key prefix for this attempt's files (e.g. `runs/<runId>/<resultId>-1`). */
  store: ArtifactStore;
  artifactPrefix: string;
  recordVideo: 'off' | 'on-failure' | 'always';
  log: (line: string) => void;
}

/** Run a UI/E2E flow in a fresh browser context; captures a screenshot + video on failure. */
export async function runUi(rawDef: UiDefinition, ctx: UiRunContext): Promise<UiOutcome> {
  const def = interpolate(rawDef, ctx.vars);
  const baseUrl = ctx.vars.baseUrl ?? '';
  const preset = VIEWPORT_PRESETS[ctx.viewport];
  const artifacts: UiArtifact[] = [];
  const logs: string[] = [];
  const log = (l: string) => { logs.push(l); ctx.log(l); };

  let browser: Browser;
  try {
    browser = await ctx.pool.get(ctx.browser);
  } catch (err) {
    const msg = (err as Error).message.split('\n')[0] ?? '';
    return { passed: false, error: `Could not launch ${ctx.browser}: ${msg}. Run "npm run browsers:install".`, artifacts, logs };
  }

  // Playwright can only record video to local disk: record to a temp dir, then upload to the artifact store.
  const videoDir = ctx.recordVideo !== 'off' ? await mkdtemp(join(tmpdir(), 'qh-video-')) : undefined;
  const options: BrowserContextOptions = {
    viewport: { width: preset.width, height: preset.height },
    // isMobile/hasTouch are not supported by Firefox
    ...(preset.mobile && ctx.browser !== 'firefox' ? { isMobile: true, hasTouch: true } : {}),
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: Math.min(preset.width, 1280), height: Math.min(preset.height, 800) } } } : {}),
  };
  // loginAs: start from the account's session (signed in once per run and browser, then reused).
  if (def.loginAs) {
    const sessions = ctx.sessions;
    const name = def.loginAs;
    try {
      if (!sessions) throw new Error('no environment accounts available');
      const account = sessions.get(name);
      options.storageState = await sessions.once(`ui:${name}:${ctx.browser}`, () => signInSession(browser, account, sessions, baseUrl, log));
      log(`signed in as "${name}" (session reused for this run)`);
    } catch (err) {
      if (videoDir) await rm(videoDir, { recursive: true, force: true });
      const msg = (err as Error).message.split('\n')[0];
      return { passed: false, error: `Sign-in as "${name}" failed: ${msg}`, stack: (err as Error).stack, artifacts, logs };
    }
  }
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') { consoleErrors.push(m.text()); log(`[console.error] ${m.text()}`); } });
  page.on('pageerror', (e) => { consoleErrors.push(e.message); log(`[pageerror] ${e.message}`); });

  const shot = async (name: string) => {
    const key = `${ctx.artifactPrefix}/${name.replace(/[^\w-]+/g, '_')}-${Date.now()}.png`;
    await ctx.store.put(key, await page.screenshot({ fullPage: true }), 'image/png');
    artifacts.push({ kind: 'screenshot', name, path: artifactUrl(key) });
  };

  const login = async (name: string) => {
    if (!ctx.sessions) throw new Error('no environment accounts available');
    const account = ctx.sessions.get(name);
    if (!account.uiLogin) throw new Error(`Account "${name}" has no browser sign-in steps`);
    const steps = interpolate(account.uiLogin.steps, ctx.sessions.varsFor(account));
    const err = await runSteps(page, steps, { baseUrl, timeout: account.uiLogin.timeoutMs, shot, flowVars: {} }, log, `sign-in as ${name} · `);
    if (err) throw err;
  };
  let error = await runSteps(page, def.steps, { baseUrl, timeout: def.timeoutMs, shot, flowVars: {}, login }, log);
  if (!error && def.failOnConsoleError && consoleErrors.length) {
    error = new Error(`Page logged ${consoleErrors.length} console error(s): ${consoleErrors[0]}`);
  }

  const finalUrl = page.url();
  if (error) await shot('failure').catch(() => undefined);
  const video = page.video();
  await context.close();
  if (video && videoDir) {
    const videoPath = await video.path().catch(() => undefined);
    const keep = ctx.recordVideo === 'always' || (ctx.recordVideo === 'on-failure' && error);
    if (videoPath && keep) {
      const key = `${ctx.artifactPrefix}/${videoPath.split(/[\\/]/).pop()}`;
      try {
        await ctx.store.putFile(key, videoPath, 'video/webm');
        artifacts.push({ kind: 'video', name: 'recording', path: artifactUrl(key) });
      } catch (err) {
        log(`[artifacts] could not store video: ${(err as Error).message}`);
      }
    }
  }
  if (videoDir) await rm(videoDir, { recursive: true, force: true });
  return { passed: !error, error: error?.message, stack: error?.stack, artifacts, logs, finalUrl };
}
