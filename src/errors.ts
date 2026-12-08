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

export type ZarpaFeature = 'rooms' | 'search';

/** Engine piece that brings each not-yet-shipped feature. */
const FEATURE_PIECE: Record<ZarpaFeature, string> = {
  rooms: 'realtime rooms (E3)',
  search: 'search (E4)',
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
