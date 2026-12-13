// Run claims: "run this job once" for apps that may run in more than one
// container at a time (a new deployment starting while the old one still
// serves, or an extra container under load). Each scheduled run claims
// (job name, minute) with the engine; only the first claim wins.
// Server-only: it reads the app's identity from the environment.
import type { EnvLike } from './config.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';
// Used inside function bodies only, so the import cycle with server.ts is harmless.
import { APP_IDENTITY_HEADER, appIdentity } from './server.js';

/** The engine's endpoint for the app's own calls (set by the engine in apps with a server). */
export const APP_ENDPOINT_ENV = 'APPWRITE_SITE_API_ENDPOINT';
const PROJECT_ENV = 'APPWRITE_SITE_PROJECT_ID';
const NAME_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const CLAIM_TIMEOUT_MS = 10_000;

export interface ClaimOptions {
  /** The run's slot (truncated to the minute by the engine); default now. */
  slot?: Date;
  /** Where the identity and endpoint are read from; default `process.env`. */
  env?: EnvLike;
  /** The fetch to use; default the global one. */
  fetch?: typeof fetch;
}

/**
 * Claims one run of job `name` for its minute. `true`: this container runs
 * it; `false`: another container already claimed it. Outside Zarpa (no
 * `ZARPA_APP_IDENTITY`, e.g. local development) every claim is `true`.
 * A failed claim throws: callers decide whether to skip (the safe choice
 * for payments) or run anyway.
 */
export async function claimRun(name: string, opts: ClaimOptions = {}): Promise<boolean> {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new ZarpaConfigError('claimRun: name must be 1-64 characters of A-Z, a-z, 0-9, ".", "_", ":" or "-".');
  }
  const env = opts.env ?? (typeof process === 'undefined' ? {} : process.env);
  const identity = appIdentity(env);
  if (identity === undefined) return true;
  const endpoint = env[APP_ENDPOINT_ENV]?.trim().replace(/\/+$/, '');
  if (!endpoint) throw new ZarpaConfigError(`claimRun: ${APP_ENDPOINT_ENV} is not set.`);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    [APP_IDENTITY_HEADER]: identity,
  };
  const project = env[PROJECT_ENV]?.trim();
  if (project) headers['X-Appwrite-Project'] = project;
  const body: Record<string, string> = { name };
  if (opts.slot) body.slot = opts.slot.toISOString();
  // A hung engine must not hold the job forever.
  const res = await (opts.fetch ?? fetch)(`${endpoint}/apps/claims`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
  });
  const out = (await res.json().catch(() => ({}))) as { claimed?: unknown; type?: unknown; message?: unknown };
  if (!res.ok || typeof out.claimed !== 'boolean') {
    throw new ZarpaError(`claimRun: ${typeof out.message === 'string' && out.message ? out.message : 'claim failed'}`, {
      status: res.status,
      ...(typeof out.type === 'string' ? { type: out.type } : {}),
    });
  }
  return out.claimed;
}

/** What `Bun.cron` returns (Bun >= 1.3.11). */
export interface CronJob {
  stop(): void;
}

export interface CronOptions extends Omit<ClaimOptions, 'slot'> {
  /** Called when the claim or the job fails; the run is skipped on a failed claim. Default `console.error`. */
  onError?: (err: unknown) => void;
}

type BunCron = (schedule: string, fn: () => unknown) => CronJob;

/**
 * `Bun.cron(schedule, fn)` that runs `fn` in one container only: each
 * firing claims (name, minute) first and skips when another container has
 * it, or when the claim fails. Needs Bun (1.3.11 or later); on Node, call
 * {@link claimRun} from your own scheduler.
 */
export function cron(schedule: string, name: string, fn: () => unknown, opts: CronOptions = {}): CronJob {
  const bunCron = (globalThis as { Bun?: { cron?: BunCron } }).Bun?.cron;
  if (typeof bunCron !== 'function') {
    throw new ZarpaConfigError('cron needs Bun 1.3.11 or later (Bun.cron); on Node, call claimRun from your scheduler.');
  }
  if (!NAME_RE.test(name)) {
    throw new ZarpaConfigError('cron: name must be 1-64 characters of A-Z, a-z, 0-9, ".", "_", ":" or "-".');
  }
  const report = opts.onError ?? ((e: unknown) => console.error(`zarpa cron ${name}:`, e));
  return bunCron(schedule, async () => {
    // The firing's own minute, rounded (a timer may fire a few ms early or
    // late around :00): every container claims the same slot whatever the
    // clock of the engine replica that answers.
    const slot = new Date(Math.round(Date.now() / 60_000) * 60_000);
    try {
      if (await claimRun(name, { ...opts, slot })) await fn();
    } catch (e) {
      report(e);
    }
  });
}

