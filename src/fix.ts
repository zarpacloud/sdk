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
  /** Command to run (kind `run`). */
  command?: string;
  /** File to edit (kind `edit_file`). */
  file?: string;
  /** Variables or other names involved (kind `set_variable`). */
  names?: string[];
  /** Page to open (kinds `console`, `upgrade_plan`). */
  url?: string;
  /** The approval to wait for (kind `wait_approval`). */
  approvalId?: string;
  /** Seconds to wait before retrying (kind `retry_after`). */
  retryAfter?: number;
}

const KINDS: readonly FixKind[] = ['run', 'edit_file', 'set_variable', 'wait_approval', 'console', 'upgrade_plan', 'retry_after', 'relogin'];
const ID_RE = /^[a-z][a-z0-9_]{0,63}$/;
const STRING_FIELDS = ['command', 'file', 'url', 'approvalId'] as const;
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

/** The validated fix, or null when `raw` is not exactly a fix. Unknown keys are dropped. */
function parseFix(raw: unknown): Fix | null {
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
  return fix;
}

/**
 * The fix the engine sent with an error, or `null`. Takes whatever a
 * `catch` gives: an `AppwriteException` from `appwrite` or `node-appwrite`
 * (any copy: it is matched by shape, not `instanceof`), a plain object with
 * a `response`, or a `ZarpaError` whose `cause` is one of those. Anything
 * malformed is `null`, never a partial fix.
 */
export function fixOf(err: unknown): Fix | null {
  let body = bodyOf(err);
  if (!body && err instanceof Error && err.cause !== undefined && err.cause !== err) body = bodyOf(err.cause);
  return body ? parseFix(body.fix) : null;
}
