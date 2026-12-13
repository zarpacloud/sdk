// Errors of the worker SDK. Both mean a bug in the game code, never bad
// player input (inputs that do not pass the schema are dropped silently).
import { ZarpaConfigError, ZarpaError } from '../errors.js';

/** `defineGame` got a definition the engine would refuse (thrown at module load). */
export class GameDefinitionError extends ZarpaConfigError {
  constructor(message: string) {
    super(message);
    this.name = 'GameDefinitionError';
  }
}

/**
 * A `ctx` call the engine would refuse, thrown at the call site: the engine
 * applies a handler's entity changes whole or not at all, so one bad id or
 * position would otherwise drop every change of that handler silently.
 */
export class GameError extends ZarpaError {
  constructor(message: string) {
    super(message);
    this.name = 'GameError';
  }
}
