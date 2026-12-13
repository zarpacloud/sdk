// Helpers shared by the socket-level game commands (queues, lobbies, boards).
import { ZarpaRoomError } from '../errors.js';
import type { Json, RoomSocket, SocketListener } from '../rooms.js';

export const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
// Engine ids (custom ids) and the short names it accepts for regions, parties and prefixes.
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
const SHORT_RE = /^[A-Za-z0-9._-]+$/;

export function checkId(what: string, v: unknown): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new ZarpaRoomError(1003, `Invalid ${what}: a valid id is required.`);
  return v;
}

export function checkShort(what: string, v: unknown, max: number): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max || !SHORT_RE.test(v)) {
    throw new ZarpaRoomError(1003, `Invalid ${what}.`);
  }
  return v;
}

/** Sends one socket-level command and waits for its answer. */
export function command(socket: RoomSocket, type: string, data: Json): Promise<Json> {
  return new Promise((resolve, reject) => socket.post({ msg: { type, data }, op: { resolve, reject } }));
}

/** A listener that only keeps the socket open. */
export const holder = (): SocketListener => ({ onFrame() {}, onReconnected() {}, onDisconnected() {}, finish() {} });

