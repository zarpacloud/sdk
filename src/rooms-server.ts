// Server authority over live rooms (gap R1): a referee function or a match
// server acts on a room with a project key or a function's dynamic key.
// Server-only: exported from "@zarpa/sdk/server", never from the browser
// entry, because it runs with a key.
import type { RoomMember } from './rooms.js';
import { ZarpaRoomError } from './errors.js';

/** The part of a node-appwrite `Client` used here (`createServerClient(...).client`). */
export interface RoomsServerClientLike {
  config: { endpoint: string; project: string };
  call(method: string, url: URL, headers?: Record<string, string>, params?: Record<string, unknown>): Promise<unknown>;
}

/** A live room as `GET /v1/zarpa/rooms/<id>/live` returns it. */
export interface LiveRoom {
  $id: string;
  members: RoomMember[];
  version: number;
  stateBytes: number;
}

export interface RoomsServer {
  /** Members and state version (`rooms.read`). Rejects with 404 `room_not_found` when the room is not live. */
  live(roomId: string): Promise<LiveRoom>;
  /** Sends `data` to every member, or to `to` only; members see `from: {server: true}` (`rooms.write`). */
  send(roomId: string, data: unknown, opts?: { to?: string }): Promise<void>;
  /** Changes the state; members see `by: "server"`. Resolves with the new version; a stale `ifVersion` rejects with `ZarpaRoomError` 4409 (`rooms.write`). */
  setState(roomId: string, change: { set?: Record<string, unknown>; delete?: string[]; ifVersion?: number }): Promise<number>;
  /** Removes a member (`left {reason: "kicked"}`); its user may not rejoin for 60 s (`rooms.write`). */
  kick(roomId: string, memberId: string): Promise<void>;
  /** Closes the room: every member gets `left {reason: "closed"}` and the state is dropped (`rooms.write`). */
  close(roomId: string): Promise<void>;
}

const seg = (v: string): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 255) throw new ZarpaRoomError(1003, 'A room or member id is required.');
  return encodeURIComponent(v);
};

/**
 * Server helpers for live rooms. `client` is a node-appwrite `Client` with a
 * key (or the object `createServerClient` returns). The engine serves these
 * routes on the rooms replica only; elsewhere they answer 503.
 */
export function roomsServer(client: RoomsServerClientLike | { client: RoomsServerClientLike }): RoomsServer {
  const c = 'call' in client ? client : client.client;
  const url = (path: string) => new URL(`${c.config.endpoint}/zarpa/rooms/${path}`);
  // node-appwrite services add the project per call; the client only holds the key.
  const headers = (body: boolean): Record<string, string> => {
    const h: Record<string, string> = { 'X-Appwrite-Project': c.config.project, accept: 'application/json' };
    if (body) h['content-type'] = 'application/json';
    return h;
  };

  return Object.freeze({
    async live(roomId: string) {
      return (await c.call('GET', url(`${seg(roomId)}/live`), headers(false), {})) as LiveRoom;
    },
    async send(roomId: string, data: unknown, opts: { to?: string } = {}) {
      const body: Record<string, unknown> = { data };
      if (opts.to !== undefined) body.to = opts.to;
      await c.call('POST', url(`${seg(roomId)}/messages`), headers(true), body);
    },
    async setState(roomId: string, change: { set?: Record<string, unknown>; delete?: string[]; ifVersion?: number }) {
      const body: Record<string, unknown> = {};
      if (change.set !== undefined) body.set = change.set;
      if (change.delete !== undefined) body.delete = change.delete;
      if (change.ifVersion !== undefined) body.ifVersion = change.ifVersion;
      try {
        const r = (await c.call('PATCH', url(`${seg(roomId)}/state`), headers(true), body)) as { version: number };
        return r.version;
      } catch (e) {
        const err = e as { code?: number; type?: string; message?: string };
        if (err.code === 409 && err.type === 'room_state_conflict') {
          // "The room state is at version N, not the one given in ifVersion."
          const m = /version (\d+)/.exec(err.message ?? '');
          const opts: { room: string; version?: number } = { room: roomId };
          if (m) opts.version = Number(m[1]);
          throw new ZarpaRoomError(4409, err.message ?? 'Room state version conflict.', opts);
        }
        throw e;
      }
    },
    async kick(roomId: string, memberId: string) {
      await c.call('DELETE', url(`${seg(roomId)}/members/${seg(memberId)}`), headers(true), {});
    },
    async close(roomId: string) {
      await c.call('DELETE', url(`${seg(roomId)}/live`), headers(true), {});
    },
  });
}
