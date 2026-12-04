// The fix the engine attaches to an error: what to do next, in a shape a
// person, a CLI or an agent can act on. Browser-safe.
//
// The engine's error body is `{ message, code, type, version, fix? }`. The
// `appwrite` and `node-appwrite` SDKs keep that body as the raw text in
// `AppwriteException.response`; `fixOf` reads it back and checks it field by
// field, so a malformed or foreign body never reaches the app as a fix.

export type FixKind =
  | 'run'
  | 'edit_file'
  | 'set_variable'
  | 'wait_approval'
  | 'console'
  | 'upgrade_plan'
  | 'retry_after'
  | 'relogin';

export interface Fix {
  /** Stable snake_case id of the fix (for example `set_server_api_key`). */
  id: string;
  kind: FixKind;
  /** One line for a person. */
  summary: string;
  /**
   * A `zarpa` command to show the person (kind `run`). Only plain
   * `zarpa …` / `npx zarpa …` commands without shell syntax are kept; still
   * show it, never run it unseen.
   */
  command?: string;
  /** File to edit (kind `edit_file`): a relative path inside the project. */
  file?: string;
  /** Variables or other names involved (kind `set_variable`). */
  names?: string[];
  /** Page to open (kinds `console`, `upgrade_plan`): https on the engine's site (http only on localhost). */
  url?: string;
  /** The approval to wait for (kind `wait_approval`). */
  approvalId?: string;
  /** Seconds to wait before retrying (kind `retry_after`). */
  retryAfter?: number;
}

const KINDS: readonly FixKind[] = ['run', 'edit_file', 'set_variable', 'wait_approval', 'console', 'upgrade_plan', 'retry_after', 'relogin'];
const ID_RE = /^[a-z][a-z0-9_]{0,63}$/;
const STRING_FIELDS = ['command', 'file', 'url', 'approvalId'] as const;
// A plain zarpa command: no shell syntax at all.
const COMMAND_RE = /^(?:npx (?:-y )?)?zarpa(?: [A-Za-z0-9_./:=,@+-]+)*$/;
// A relative path inside the project; `..` segments are refused separately.
const FILE_RE = /^[A-Za-z0-9_.@+-][A-Za-z0-9_./@+-]*$/;
// Zarpa's own sites, accepted when the caller does not name its engine.
const KNOWN_SITES = ['zarpa.run'];
// Error bodies are small; anything bigger is not the engine's.
const MAX_BODY = 64 * 1024;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The engine body held by an error: `response` as JSON text or as an object. */
function bodyOf(err: unknown): Record<string, unknown> | null {
  if (!isObject(err) && !(err instanceof Error)) return null;
  const response = (err as { response?: unknown }).response;
  if (typeof response === 'string') {
    if (response.length === 0 || response.length > MAX_BODY) return null;
    try {
      const parsed: unknown = JSON.parse(response);
      return isObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isObject(response) ? response : null;
}

export interface FixOfOptions {
  /** The engine endpoint the error came from: fix URLs must be on its site (same last two labels). */
  endpoint?: string;
}

const isLoopback = (h: string) => h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]';

/** The last two labels of a host; an IP address is itself. */
function site(host: string): string {
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  return host.split('.').slice(-2).join('.');
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function safeUrl(raw: string, endpoint: string | undefined): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || raw.length > 2048) return false;
  const host = u.hostname.toLowerCase();
  const engine = endpoint ? hostOf(endpoint) : null;
  if (u.protocol === 'http:') {
    if (!(isLoopback(host) && engine && isLoopback(engine))) return false;
  } else if (u.protocol !== 'https:') {
    return false;
  }
  return engine ? site(host) === site(engine) : KNOWN_SITES.includes(site(host));
}

function safeFile(p: string): boolean {
  return p.length <= 255 && FILE_RE.test(p) && !p.split('/').some((seg) => seg === '..' || seg === '');
}

/** The validated fix, or null when `raw` is not exactly a fix. Unknown keys are dropped. */
function parseFix(raw: unknown, opts: FixOfOptions = {}): Fix | null {
  if (!isObject(raw)) return null;
  const { id, kind, summary } = raw;
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  if (typeof kind !== 'string' || !KINDS.includes(kind as FixKind)) return null;
  if (typeof summary !== 'string' || summary.trim().length === 0) return null;
  const fix: Fix = { id, kind: kind as FixKind, summary };
  for (const k of STRING_FIELDS) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return null;
    fix[k] = v;
  }
  if (raw.names !== undefined && raw.names !== null) {
    if (!Array.isArray(raw.names) || !raw.names.every((n) => typeof n === 'string')) return null;
    fix.names = [...raw.names];
  }
  if (raw.retryAfter !== undefined && raw.retryAfter !== null) {
    if (typeof raw.retryAfter !== 'number' || !Number.isSafeInteger(raw.retryAfter) || raw.retryAfter < 0) return null;
    fix.retryAfter = raw.retryAfter;
  }
  // Well-typed but unsafe content is dropped; the rest of the fix stays.
  if (fix.command !== undefined && !(fix.command.length <= 200 && COMMAND_RE.test(fix.command))) delete fix.command;
  if (fix.file !== undefined && !safeFile(fix.file)) delete fix.file;
  if (fix.url !== undefined && !safeUrl(fix.url, opts.endpoint)) delete fix.url;
  return fix;
}

/**
 * The fix the engine sent with an error, or `null`. Takes whatever a
 * `catch` gives: an `AppwriteException` from `appwrite` or `node-appwrite`
 * (any copy: it is matched by shape, not `instanceof`), a plain object with
 * a `response`, or a `ZarpaError` whose `cause` is one of those. Anything
 * malformed is `null`, never a partial fix. Content that is unsafe to act on
 * is dropped: a `url` that is not https on the engine's site (pass
 * `endpoint`; without it only Zarpa's own sites), a `file` outside the
 * project, a `command` that is not a plain `zarpa` command.
 */
export function fixOf(err: unknown, opts: FixOfOptions = {}): Fix | null {
  let body = bodyOf(err);
  if (!body && err instanceof Error && err.cause !== undefined && err.cause !== err) body = bodyOf(err.cause);
  return body ? parseFix(body.fix, opts) : null;
}
