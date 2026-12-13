// The browser-safe game client, exported from "@zarpa/sdk" as `game`. The
// game logic runs in the project's room worker (written with
// "@zarpa/sdk/game"); this side only sends intents and renders the world.
import { leaderboard, rank } from './boards.js';
import { lobbies, watchBoard } from './lobby.js';
import { joinMatch } from './match.js';
import { queue } from './queue.js';

export const game = Object.freeze({
  /** Joins a game room: `game.join(client, roomId, { ticket?, meta?, predict? })` → `Match`. */
  join: joinMatch,
  /** Matchmaking: `game.queue(client, queueId, { region?, party? })` → `{ promise, cancel(), status }`. */
  queue,
  /** Live rooms of listed rules: `game.lobbies(client, { prefix? })`. */
  lobbies,
  /** Live top of a leaderboard: `game.watchBoard(client, boardId, cb)` → unsubscribe. */
  watchBoard,
  /** One page of a leaderboard (REST). */
  leaderboard,
  /** A user's rank, optionally with neighbours (REST). */
  rank,
});

export type { LeaderboardOptions, LeaderboardPage, RankResult, ScoreEntry } from './boards.js';
export type { BoardEntry, BoardTop, Lobby, WatchOptions } from './lobby.js';
export type { Matched, QueueHandle, QueueOptions, QueueStatus } from './queue.js';
export type { InputData, InputRejection, Match, MatchJoinOptions } from './types.js';
export type { EntityFields, PendingInput, PredictFn, WorldChange, WorldFrame } from './world.js';
