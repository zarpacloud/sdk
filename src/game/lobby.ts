// The lobby listing and live leaderboards on the rooms socket (engine 1B):
//   lobbies {prefix?, ref} -> response{to:"lobbies", lobbies:[...]}
//   watch {board, ref} -> response{to:"watch"}, then board {board, season, top} now and on change
//   unwatch {board}
// The engine drops a connection's watches when it closes: after a reconnect
// this client watches again.
import { RoomErrorCode, ZarpaRoomError } from '../errors.js';
import { report, socketFor, type ClientLike, type Json, type RoomSocket, type SocketListener, type SocketOptions } from '../rooms.js';
import { checkId, checkShort, command, holder, isObj } from './socket-util.js';

export interface Lobby {
  room: string;
  members: number;
  maxMembers: number;
  open: boolean;
  /** Public listing data the game published (≤ 1 KiB). */
  meta: Record<string, unknown>;
}

/** Live rooms of listed rules this user may read, optionally filtered by id prefix. */
export async function lobbies(client: ClientLike, opts: SocketOptions & { prefix?: string } = {}): Promise<Lobby[]> {
  const data: Json = {};
  if (opts.prefix !== undefined) data.prefix = checkShort('prefix', opts.prefix, 36);
  const socket = socketFor(client, opts, 'game.lobbies');
  const hold = holder();
  socket.attach(hold);
  try {
    const d = await command(socket, 'lobbies', data);
    const list = Array.isArray(d.lobbies) ? d.lobbies : [];
    return list.filter(isObj).map((l) => ({
      room: typeof l.room === 'string' ? l.room : '',
      members: typeof l.members === 'number' ? l.members : 0,
      maxMembers: typeof l.maxMembers === 'number' ? l.maxMembers : 0,
      open: l.open === true,
      meta: isObj(l.meta) ? l.meta : {},
    }));
  } finally {
    socket.detach(hold);
  }
}

// ------------------------------------------------------------ leaderboards --

export interface BoardEntry {
  rank: number;
  userId: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface BoardTop {
  board: string;
  season: number;
  top: BoardEntry[];
}

export interface WatchOptions extends SocketOptions {
  /** A refused watch (no read permission, too many boards) or a closed socket. The watch is over. */
  onError?: (error: ZarpaRoomError) => void;
}

function toEntries(v: unknown): BoardEntry[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).map((e) => {
    const out: BoardEntry = {
      rank: typeof e.rank === 'number' ? e.rank : 0,
      userId: typeof e.userId === 'string' ? e.userId : '',
      score: typeof e.score === 'number' ? e.score : 0,
    };
    if (isObj(e.metadata)) out.metadata = e.metadata;
    return out;
  });
}

/** One board watched on one socket, shared by every callback (one `watch` / `unwatch` pair). */
class BoardWatch implements SocketListener {
  readonly cbs = new Set<{ cb: (top: BoardTop) => void; onError: ((e: ZarpaRoomError) => void) | undefined }>();
  // Re-watch after a reconnect only when the engine had (or may have had)
  // the watch: a frame still waiting in the socket's queue goes out by itself.
  #resend = false;
  #acked = false;
  // The newest top, for callbacks added after it came.
  last: BoardTop | null = null;

  constructor(
    readonly socket: RoomSocket,
    readonly board: string,
    readonly registry: Map<string, BoardWatch>,
  ) {}

  start(): void {
    this.socket.attach(this);
    this.#send();
  }

  #send(): void {
    command(this.socket, 'watch', { board: this.board }).then(
      () => {
        this.#acked = true;
      },
      (err: ZarpaRoomError) => {
        if (err.code === RoomErrorCode.DISCONNECTED) this.#resend = this.registry.get(this.board) === this;
        else this.finish(err.message, err.code);
      },
    );
  }

  remove(entry: { cb: (top: BoardTop) => void }): void {
    for (const e of this.cbs) if (e === entry) this.cbs.delete(e);
    if (this.cbs.size > 0 || this.registry.get(this.board) !== this) return;
    this.registry.delete(this.board);
    const unwatch = { type: 'unwatch', data: { board: this.board } };
    if (this.socket.ready) this.socket.fire(unwatch);
    // Behind a watch frame still waiting in the socket's queue; after a drop the engine already forgot the watch.
    else if (!this.#resend) this.socket.post({ msg: unwatch, op: { resolve() {}, reject() {} } });
    this.socket.detach(this);
  }

  onFrame(type: string, d: Json): void {
    if (type !== 'board' || d.board !== this.board) return;
    const top: BoardTop = { board: this.board, season: typeof d.season === 'number' ? d.season : 0, top: toEntries(d.top) };
    this.last = top;
    for (const { cb } of [...this.cbs]) {
      try {
        cb(top);
      } catch (e) {
        report(e);
      }
    }
  }

  onDisconnected(): void {
    if (this.#acked) this.#resend = true;
    this.#acked = false;
  }

  onReconnected(): void {
    if (!this.#resend) return;
    this.#resend = false;
    this.#send();
  }

  finish(reason: string, code: number): void {
    if (this.registry.get(this.board) === this) this.registry.delete(this.board);
    this.socket.detach(this);
    const err = new ZarpaRoomError(code, reason);
    const all = [...this.cbs];
    this.cbs.clear();
    for (const { onError } of all) onError?.(err);
  }
}

const watches = new WeakMap<RoomSocket, Map<string, BoardWatch>>();

/** Calls `cb` with the board's top entries now and whenever they change; returns the unsubscribe. */
export function watchBoard(client: ClientLike, boardId: string, cb: (top: BoardTop) => void, opts: WatchOptions = {}): () => void {
  checkId('board', boardId);
  if (typeof cb !== 'function') throw new ZarpaRoomError(1003, 'A callback is required.');
  const socket = socketFor(client, opts, 'game.watchBoard');
  let registry = watches.get(socket);
  if (!registry) watches.set(socket, (registry = new Map()));
  let w = registry.get(boardId);
  const entry = { cb, onError: opts.onError };
  if (!w) {
    w = new BoardWatch(socket, boardId, registry);
    registry.set(boardId, w);
    w.cbs.add(entry);
    w.start();
  } else {
    w.cbs.add(entry);
    const { last } = w;
    const watch = w;
    if (last) {
      queueMicrotask(() => {
        if (!watch.cbs.has(entry)) return;
        try {
          cb(last);
        } catch (e) {
          report(e);
        }
      });
    }
  }
  const watch = w;
  return () => watch.remove(entry);
}
