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
   * `zarpa …` / `npx @zarpa/cli …` commands without shell syntax are kept; still
   * show it, never run it unseen.
   */
  command?: string;
  /** File to edit (kind `edit_file`): a relative path inside the project. */
  file?: string;
  /** Variables or other names involved (kind `set_variable`). */
  names?: string[];
  /** Page to open (kinds `console`, `upgrade_plan`): on the exact origin of `endpoint` or `consoleUrl`. */
  url?: string;
  /** The approval to wait for (kind `wait_approval`). */
  approvalId?: string;
  /** Seconds to wait before retrying (kind `retry_after`). */
  retryAfter?: number;
}

const KINDS: readonly FixKind[] = ['run', 'edit_file', 'set_variable', 'wait_approval', 'console', 'upgrade_plan', 'retry_after', 'relogin'];
const ID_RE = /^[a-z][a-z0-9_]{0,63}$/;
const STRING_FIELDS = ['command', 'file', 'url', 'approvalId'] as const;
// A plain zarpa command: no shell syntax at all. Through npx only the scoped
// package: the unscoped npm name `zarpa` is not Zarpa's, so `npx zarpa` could
// run someone else's code.
const COMMAND_RE = /^(?:zarpa|npx (?:-y )?@zarpa\/cli)(?: [A-Za-z0-9_./:=,@+-]+)*$/;
// A relative path inside the project; `..` segments are refused separately.
const FILE_RE = /^[A-Za-z0-9_.@+-][A-Za-z0-9_./@+-]*$/;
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
  /** The engine endpoint the error came from: a fix URL on its exact origin is kept. */
  endpoint?: string;
  /** The console the app trusts (`https://console.example.com`): a fix URL on its exact origin is kept. */
  consoleUrl?: string;
}

const isLoopback = (h: string) => h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]';

function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** https (http only on localhost), no user info, and exactly the engine's or the console's origin. */
function safeUrl(raw: string, opts: FixOfOptions): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || raw.length > 2048) return false;
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname.toLowerCase())))) return false;
  const allowed = [originOf(opts.endpoint), originOf(opts.consoleUrl)].filter((o): o is string => o !== null && o !== 'null');
  return allowed.includes(u.origin);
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
  if (fix.url !== undefined && !safeUrl(fix.url, opts)) delete fix.url;
  return fix;
}

/**
 * The fix the engine sent with an error, or `null`. Takes whatever a
 * `catch` gives: an `AppwriteException` from `appwrite` or `node-appwrite`
 * (any copy: it is matched by shape, not `instanceof`), a plain object with
 * a `response`, or a `ZarpaError` whose `cause` is one of those. Anything
 * malformed is `null`, never a partial fix. Content that is unsafe to act on
 * is dropped: a `url` that is not on the exact origin of `endpoint` or
 * `consoleUrl` (none given: no URL is kept), a `file` outside the
 * project, a `command` that is not a plain `zarpa` command.
 */
export function fixOf(err: unknown, opts: FixOfOptions = {}): Fix | null {
  let body = bodyOf(err);
  if (!body && err instanceof Error && err.cause !== undefined && err.cause !== err) body = bodyOf(err.cause);
  return body ? parseFix(body.fix, opts) : null;
}
