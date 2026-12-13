// A tiny event emitter: a listener's bug is reported, never thrown into the
// protocol loop that emitted the event.
import { report } from '../rooms.js';

type Listener = (...args: any[]) => void;

export class Emitter {
  #listeners = new Map<string, Set<Listener>>();

  on(event: string, cb: Listener): () => void {
    let set = this.#listeners.get(event);
    if (!set) this.#listeners.set(event, (set = new Set()));
    set.add(cb);
    return () => void set.delete(cb);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of [...(this.#listeners.get(event) ?? [])]) {
      try {
        cb(...args);
      } catch (e) {
        report(e);
      }
    }
  }
}
