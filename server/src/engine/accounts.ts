import type { Account } from '../types.js';
import { runApi } from './api-runner.js';
import { interpolate, type Vars } from './interpolate.js';

/**
 * Per-run sign-in cache for environment accounts (patient, doctor, admin, ...).
 *
 * Each account signs in at most once per run: once per browser for UI tests (the browser session is reused through
 * Playwright storage state) and once for API tests (extracted tokens/cookies are reused). Sites often rate-limit
 * sign-ins, so a failed sign-in is cached too and reported by every test that needs that account.
 */
export class AccountSessions {
  private readonly cache = new Map<string, Promise<unknown>>();

  /**
   * @param vars the run's variables (shared object: values extracted by hooks later are visible here)
   * @param secrets the run's secret list; tokens obtained by API sign-ins are added so they are masked in output
   */
  constructor(private readonly accounts: Account[], private readonly vars: Vars, private readonly secrets: string[]) {}

  get(name: string): Account {
    const account = this.accounts.find((a) => a.name === name);
    if (!account) {
      const known = this.accounts.map((a) => a.name).join(', ') || 'none';
      throw new Error(`Account "${name}" is not defined in this environment (accounts: ${known})`);
    }
    return account;
  }

  /** Run variables plus this account's fields as {{account.<field>}} ("<name>.<field>" variables). */
  varsFor(account: Account): Vars {
    const prefix = `${account.name}.`;
    const out: Vars = { ...this.vars, 'account.name': account.name };
    for (const [k, v] of Object.entries(this.vars)) if (k.startsWith(prefix)) out[`account.${k.slice(prefix.length)}`] = v;
    return out;
  }

  /** Create a value once per key and run (failures are cached as well). */
  once<T>(key: string, create: () => Promise<T>): Promise<T> {
    let p = this.cache.get(key) as Promise<T> | undefined;
    if (!p) {
      p = create();
      p.catch(() => undefined); // avoid unhandled rejections; callers await it
      this.cache.set(key, p);
    }
    return p;
  }

  /** Variables and headers for an API request made "as" an account. */
  api(name: string): Promise<{ vars: Vars; headers: Record<string, string> }> {
    return this.once(`api:${name}`, async () => {
      const account = this.get(name);
      if (!account.apiLogin && !Object.keys(account.apiHeaders).length) {
        throw new Error(`Account "${name}" has no API sign-in or API headers configured`);
      }
      const vars = this.varsFor(account);
      if (account.apiLogin) {
        const out = await runApi(account.apiLogin, vars);
        if (!out.passed) throw new Error(`API sign-in as "${name}" failed: ${out.error ?? `HTTP ${out.response?.status}`}`);
        for (const [k, v] of Object.entries(out.extracted)) {
          vars[`account.${k}`] = v;
          vars[`${name}.${k}`] = v;
          if (v) this.secrets.push(v);
        }
      }
      return { vars, headers: interpolate(account.apiHeaders, vars) };
    });
  }
}
