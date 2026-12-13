// Matchmaking queues on the rooms socket. They share the socket of the
// client's rooms (one per endpoint, project and credential).
//
// Wire (engine phase 1B):
//   queue {queue, region?, party?, ref} -> response{to:"queue", status:"queued"}
//   then matched {queue, room, ticket, team, players} | queue {queue, status:"timeout"}
//   unqueue {queue}
// The engine drops a connection from every queue when it closes: after a
// reconnect this client queues again.
import { RoomErrorCode, ZarpaRoomError } from '../errors.js';
import { socketFor, type ClientLike, type Json, type RoomSocket, type SocketListener, type SocketOptions } from '../rooms.js';
import { checkId, checkShort, command } from './socket-util.js';

export interface QueueOptions extends SocketOptions {
  /** Only match players of this region (1-32 chars: letters, digits, `.`, `_`, `-`). */
  region?: string;
  /** A party id your server created (`createParty`): the party is matched together. */
  party?: string;
}

/** A match found by the queue. Join it with `game.join(client, room, { ticket })`. */
export interface Matched {
  queue: string;
  room: string;
  /** Single-use room ticket, valid about 60 s. A bearer credential: do not log or store it. */
  ticket: string;
  /** The team index the matchmaker chose (null when the engine sent none). */
  team: number | null;
  /** How many players the match has. */
  players: number;
}

export type QueueStatus = 'queued' | 'waiting' | 'matched' | 'cancelled' | 'failed';

export interface QueueHandle {
  /** Resolves when matched; rejects with a {@link ZarpaRoomError}: `QUEUE_TIMEOUT`, `CANCELLED` (also when a party member left) or an engine code. */
  readonly promise: Promise<Matched>;
  readonly status: QueueStatus;
  /** Leaves the queue; `promise` rejects with `CANCELLED`. */
  cancel(): Promise<void>;
}

class QueueImpl implements QueueHandle, SocketListener {
  readonly promise: Promise<Matched>;
  // Private: the socket holds the client's credential and the frame may hold a party id.
  #socket: RoomSocket;
  #queue: string;
  #frame: Json;
  #status: QueueStatus = 'waiting';
  #resolve!: (m: Matched) => void;
  #reject!: (e: ZarpaRoomError) => void;
  // The engine had (or may have had) this connection queued when it dropped:
  // queue again after the reconnect. A frame still waiting in the socket's
  // own queue is sent by the socket itself and must not be sent twice.
  #resend = false;

  constructor(socket: RoomSocket, queue: string, frame: Json) {
    this.#socket = socket;
    this.#queue = queue;
    this.#frame = frame;
    this.promise = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
  }

  get status(): QueueStatus {
    return this.#status;
  }

  get #open(): boolean {
    return this.#status === 'waiting' || this.#status === 'queued';
  }

  toJSON(): Json {
    return { queue: this.#queue, status: this.#status };
  }

  start(): void {
    this.#socket.attach(this);
    this.#send();
  }

  #send(): void {
    command(this.#socket, 'queue', { ...this.#frame }).then(
      () => {
        if (this.#status === 'waiting') this.#status = 'queued';
      },
      (err: ZarpaRoomError) => {
        // Written, then the connection dropped: queue again on the reconnect. Anything else ends the wait.
        if (err.code === RoomErrorCode.DISCONNECTED) this.#resend = this.#open;
        else this.#end('failed', err);
      },
    );
  }

  #end(status: QueueStatus, err: ZarpaRoomError | null, matched?: Matched): void {
    if (!this.#open) return;
    this.#status = status;
    this.#socket.detach(this);
    if (matched) this.#resolve(matched);
    else this.#reject(err!);
  }

  async cancel(): Promise<void> {
    if (!this.#open) return;
    const unqueue = { type: 'unqueue', data: { queue: this.#queue } };
    if (this.#socket.ready) {
      // Fire and forget: the engine handles frames in order.
      this.#socket.fire(unqueue);
    } else if (!this.#resend) {
      // A queue frame may still wait in the socket's queue (sent when it reconnects, if a room keeps it open):
      // queue the unqueue behind it. Its answer is not needed. After a drop the engine already left the queue.
      this.#socket.post({ msg: unqueue, op: { resolve() {}, reject() {} } });
    }
    this.#end('cancelled', new ZarpaRoomError(RoomErrorCode.CANCELLED, 'The queue was cancelled.'));
  }

  onFrame(type: string, d: Json): void {
    if (d.queue !== this.#queue || !this.#open) return;
    if (type === 'matched' && typeof d.room === 'string' && typeof d.ticket === 'string') {
      this.#end('matched', null, {
        queue: this.#queue,
        room: d.room,
        ticket: d.ticket,
        team: typeof d.team === 'number' ? d.team : null,
        players: typeof d.players === 'number' ? d.players : 0,
      });
    } else if (type === 'queue' && d.status === 'timeout') {
      this.#end('failed', new ZarpaRoomError(RoomErrorCode.QUEUE_TIMEOUT, 'No match was found in time.'));
    } else if (type === 'queue' && d.status === 'cancelled') {
      // A party member left the queue: the whole party is out.
      this.#end('cancelled', new ZarpaRoomError(RoomErrorCode.CANCELLED, 'The party left the queue.'));
    }
  }

  onDisconnected(): void {
    if (!this.#open) return;
    if (this.#status === 'queued') this.#resend = true;
    this.#status = 'waiting';
  }

  onReconnected(): void {
    if (this.#open && this.#resend) {
      this.#resend = false;
      this.#send();
    }
  }

  finish(reason: string, code: number): void {
    this.#end('failed', new ZarpaRoomError(code, reason));
  }
}

/** Joins a matchmaking queue. Skill, team and room are decided by the engine; this only asks to play. */
export function queue(client: ClientLike, queueId: string, opts: QueueOptions = {}): QueueHandle {
  const frame: Json = { queue: checkId('queue', queueId) };
  if (opts.region !== undefined) frame.region = checkShort('region', opts.region, 32);
  if (opts.party !== undefined) frame.party = checkShort('party', opts.party, 64);
  const q = new QueueImpl(socketFor(client, opts, 'game.queue'), queueId, frame);
  q.start();
  return q;
}

