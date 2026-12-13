// "@zarpa/sdk/game": write the room worker of a Zarpa game. The module runs
// inside the project's worker (Node 22 or Bun, in the runner); it holds no
// keys and uses no Node APIs, so its types can also be imported from client
// code (`import type`) to type `game.join` inputs.
//
//   import { defineGame, s } from '@zarpa/sdk/game';
//   export default defineGame({
//     inputs: { move: { fields: { x: s.number(), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 8 } } },
//     onJoin(ctx, p) { ctx.entity(p.memberId).set({ owner: p.memberId, observer: true, public: { x: 0, y: 0 } }); },
//     onInput: { move(ctx, i, p) { ctx.entity(p.memberId).set({ public: { x: i.x, y: i.y } }); } },
//   });
export { defineGame } from './worker/define.js';
export type { GameDefinition, GameModule, TickInfo } from './worker/define.js';
export { s, checkInput, compileInputs } from './worker/schema.js';
export type { BoolField, Field, InputKind, InputOf, InputsSpec, IntField, NumberField, StringField } from './worker/schema.js';
export type { EntityHandle, EntityPatch, EntityRecord, GameContext, Player, WorkerRoom } from './worker/context.js';
export { aoi, distance, nearest, within } from './worker/aoi.js';
export type { Point } from './worker/aoi.js';
export { validate, clamp, inRange, isFiniteNumber } from './worker/validate.js';
export type { Cooldowns } from './worker/validate.js';
export { GameDefinitionError, GameError } from './worker/errors.js';
