/** Base class for every error this package throws on purpose. */
export class ZarpaError extends Error {
  /** HTTP status when the error came from the engine. */
  readonly status: number | undefined;
  /** Appwrite error type (for example `user_jwt_invalid`) when the engine sent one. */
  readonly type: string | undefined;

  constructor(message: string, opts: { status?: number; type?: string; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'ZarpaError';
    this.status = opts.status;
    this.type = opts.type;
  }
}

/** Missing or unsafe configuration. Messages name the variable to fix. */
export class ZarpaConfigError extends ZarpaError {
  constructor(message: string) {
    super(message);
    this.name = 'ZarpaConfigError';
  }
}

export type ZarpaFeature = 'search';

/** Engine piece that brings each not-yet-shipped feature (customer words, no internal names). */
const FEATURE_PIECE: Record<ZarpaFeature, string> = {
  search: 'server-side embeddings',
};

/** A feature whose engine side has not shipped yet. */
export class ZarpaUnavailableError extends ZarpaError {
  readonly feature: ZarpaFeature;

  constructor(feature: ZarpaFeature) {
    super(`Zarpa ${feature} is not available yet: it arrives with the engine's ${FEATURE_PIECE[feature]}.`);
    this.name = 'ZarpaUnavailableError';
    this.feature = feature;
  }
}

/**
 * Codes the SDK itself uses on a {@link ZarpaRoomError}. They are negative so
 * they never collide with the engine's codes (1003, 1013, 4403, 4404, 4409,
 * 4413, 4429).
 */
export const RoomErrorCode = {
  /** No answer within the timeout (10 s by default). */
  TIMEOUT: -1,
  /** The connection dropped before the answer came; the command may or may not have been applied. */
  DISCONNECTED: -2,
  /** The outbound queue is full while the connection is down. */
  QUEUE_FULL: -3,
  /** The room was left (by `leave()`, a `left` frame or a 1008 close). */
  LEFT: -4,
  /** A matchmaking queue found no match before the queue's `timeoutSeconds`. */
  QUEUE_TIMEOUT: -5,
  /** The caller cancelled (a matchmaking queue). */
  CANCELLED: -6,
} as const;

/** A room command the engine (or the SDK, with a negative code) refused. */
export class ZarpaRoomError extends ZarpaError {
  /** Engine code (`4403`, `4409`, ...) or a negative {@link RoomErrorCode}. */
  readonly code: number;
  /** The room the error is about, when known. */
  readonly room: string | undefined;
  /** The room state's current version (code 4409 only). */
  readonly version: number | undefined;

  constructor(code: number, message: string, opts: { room?: string; version?: number } = {}) {
    super(message);
    this.name = 'ZarpaRoomError';
    this.code = code;
    this.room = opts.room;
    this.version = opts.version;
  }
}
