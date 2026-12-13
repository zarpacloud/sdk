// Server-side game helpers (phase 1B), with a project key (`rooms.write`) or
// a function's dynamic key: room tickets, leaderboard scores and
// matchmaking parties. Server-only: exported from "@zarpa/sdk/server",
// never from the browser entry. Users and guests can never call these
// routes; the engine refuses them without a key.
//   POST /v1/zarpa/rooms/{roomId}/tickets {userId?, grant?, ttlSeconds?} -> {ticket, expiresAt}
//   POST /v1/zarpa/leaderboards/{id}/scores {userId, score, metadata?} -> {score}
//   POST /v1/zarpa/matchmaking/parties {queue, userIds} -> {partyId, expiresAt}
import { clientOf, sender, seg, type EngineClientInput } from './engine-call.js';
import { ZarpaConfigError } from './errors.js';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
const MAX_SMALL_JSON = 1024;

function id(what: string, v: unknown): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new ZarpaConfigError(`${what} must be a valid id.`);
  return v;
}

function userId(what: string, v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 36) throw new ZarpaConfigError(`${what} must be a user id.`);
  return v;
}

function small(what: string, v: unknown): Json {
  if (!isObj(v) || JSON.stringify(v).length > MAX_SMALL_JSON) throw new ZarpaConfigError(`${what} must be an object of at most 1 KiB as JSON.`);
  return v;
}

export interface RoomTicketOptions {
  /** The only user who may use the ticket (recommended). Without it, any connection may. */
  userId?: string;
  /** What the game worker receives as the player's `ticket` (team, seat, rating…): trusted, ≤ 1 KiB. */
  grant?: Record<string, unknown>;
  /** 1-300 seconds (the engine's default is 60). */
  ttlSeconds?: number;
}

export interface RoomTicket {
  /** `zrt_…`: admits one entry to this room. A bearer credential: hand it to that user only, never log it. */
  ticket: string;
  expiresAt: string;
}

/** Issues a single-use ticket to join `roomId` (for rules with `ticketRequired`, or to pass a trusted grant). */
export async function issueRoomTicket(client: EngineClientInput, roomId: string, opts: RoomTicketOptions = {}): Promise<RoomTicket> {
  const c = clientOf(client, 'issueRoomTicket');
  const body: Json = {};
  if (opts.userId !== undefined) body.userId = userId('userId', opts.userId);
  if (opts.grant !== undefined) body.grant = small('grant', opts.grant);
  if (opts.ttlSeconds !== undefined) {
    const t = opts.ttlSeconds;
    if (!Number.isInteger(t) || t < 1 || t > 300) throw new ZarpaConfigError('ttlSeconds must be an integer from 1 to 300.');
    body.ttlSeconds = t;
  }
  return (await sender(c)('Room ticket failed', 'POST', `zarpa/rooms/${seg('roomId', id('roomId', roomId))}/tickets`, body)) as RoomTicket;
}

export interface ScoreInput {
  userId: string;
  score: number;
  /** Shown with the entry (≤ 1 KiB). */
  metadata?: Record<string, unknown>;
}

/** Records a score; the board's operator (best, latest, sum) decides what is kept. Resolves with the user's score now. */
export async function submitScore(client: EngineClientInput, boardId: string, input: ScoreInput): Promise<{ score: number }> {
  const c = clientOf(client, 'submitScore');
  if (!isObj(input)) throw new ZarpaConfigError('submitScore needs { userId, score }.');
  const body: Json = { userId: userId('userId', input.userId) };
  if (typeof input.score !== 'number' || !Number.isFinite(input.score)) throw new ZarpaConfigError('score must be a finite number.');
  body.score = input.score;
  if (input.metadata !== undefined) body.metadata = small('metadata', input.metadata);
  return (await sender(c)('Score failed', 'POST', `zarpa/leaderboards/${seg('boardId', id('boardId', boardId))}/scores`, body)) as { score: number };
}

export interface Party {
  /** Each member queues with `game.queue(client, queue, { party: partyId })`; valid 10 minutes. */
  partyId: string;
  expiresAt: string;
}

/** Creates a party for `queue`: its members are matched together and never split. */
export async function createParty(client: EngineClientInput, input: { queue: string; userIds: string[] }): Promise<Party> {
  const c = clientOf(client, 'createParty');
  if (!isObj(input) || !Array.isArray(input.userIds) || input.userIds.length === 0 || input.userIds.length > 100) {
    throw new ZarpaConfigError('createParty needs { queue, userIds } with 1-100 user ids.');
  }
  const userIds = input.userIds.map((u) => userId('userIds[]', u));
  if (new Set(userIds).size !== userIds.length) throw new ZarpaConfigError('userIds must not repeat.');
  return (await sender(c)('Party failed', 'POST', 'zarpa/matchmaking/parties', { queue: id('queue', input.queue), userIds })) as Party;
}
