// Leaderboard reads over REST, with the caller's own credential (a session,
// a JWT or, on a server, a key). Writes are server-only: see
// `submitScore` in "@zarpa/sdk/server".
//   GET /v1/zarpa/leaderboards/{id}/scores?limit&offset&season
//   GET /v1/zarpa/leaderboards/{id}/scores/{userId}?around=N
import { clientOf, sender, seg, type EngineClientInput } from '../engine-call.js';
import { ZarpaConfigError } from '../errors.js';

export interface ScoreEntry {
  rank: number;
  userId: string;
  score: number;
  metadata?: Record<string, unknown>;
  updatedAt?: string;
}

export interface LeaderboardPage {
  /** Entries in the season. */
  total: number;
  season: number;
  scores: ScoreEntry[];
}

export interface LeaderboardOptions {
  /** 1-100 (the engine's default when absent). */
  limit?: number;
  offset?: number;
  /** A past season number (default: the current one). */
  season?: number;
}

export interface RankResult {
  season: number;
  /** null when the user has no score this season. */
  rank: number | null;
  score: number | null;
  /** The entries around the user (with `around`). */
  around: ScoreEntry[];
}

function nonNegInt(what: string, v: unknown, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
    throw new ZarpaConfigError(`${what} must be an integer from 0 to ${max}.`);
  }
  return v;
}

/** One page of a leaderboard, best first. */
export async function leaderboard(client: EngineClientInput, boardId: string, opts: LeaderboardOptions = {}): Promise<LeaderboardPage> {
  const c = clientOf(client, 'game.leaderboard');
  const params: Record<string, unknown> = {};
  if (opts.limit !== undefined) params.limit = nonNegInt('limit', opts.limit, 100);
  if (opts.offset !== undefined) params.offset = nonNegInt('offset', opts.offset, 1_000_000_000);
  if (opts.season !== undefined) params.season = nonNegInt('season', opts.season, Number.MAX_SAFE_INTEGER);
  const r = (await sender(c)('Leaderboard read failed', 'GET', `zarpa/leaderboards/${seg('boardId', boardId)}/scores`, params)) as LeaderboardPage;
  return { total: r.total ?? 0, season: r.season ?? 0, scores: Array.isArray(r.scores) ? r.scores : [] };
}

/** A user's rank and score this season, optionally with `around` entries on each side. */
export async function rank(client: EngineClientInput, boardId: string, userId: string, opts: { around?: number } = {}): Promise<RankResult> {
  const c = clientOf(client, 'game.rank');
  const params: Record<string, unknown> = {};
  if (opts.around !== undefined) params.around = nonNegInt('around', opts.around, 50);
  const path = `zarpa/leaderboards/${seg('boardId', boardId)}/scores/${seg('userId', userId)}`;
  const r = (await sender(c)('Leaderboard rank failed', 'GET', path, params)) as Partial<RankResult>;
  return {
    season: r.season ?? 0,
    rank: typeof r.rank === 'number' ? r.rank : null,
    score: typeof r.score === 'number' ? r.score : null,
    around: Array.isArray(r.around) ? r.around : [],
  };
}
