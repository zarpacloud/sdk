// STUB: rooms ship with the engine's realtime rooms piece (E3). The types below
// are the planned API so templates can be written against it today; every call
// rejects with ZarpaUnavailableError('rooms') until then.
import { ZarpaUnavailableError } from './errors.js';

/** Anything shaped like an `appwrite` or `node-appwrite` `Client`. */
export interface ClientLike {
  config: { endpoint: string; project: string };
}

export interface RoomJoinOptions {
  /** Track who is in the room and emit `presence` events. */
  presence?: boolean;
}

export interface Room<M> {
  send(message: M): Promise<void>;
  on(event: 'message', cb: (message: M, from: string) => void): () => void;
  on(event: 'presence', cb: (members: string[]) => void): () => void;
  leave(): Promise<void>;
}

async function join<M>(_client: ClientLike, _roomId: string, _opts?: RoomJoinOptions): Promise<Room<M>> {
  throw new ZarpaUnavailableError('rooms');
}

export const rooms = { join };
