// Input schema of a game: the kinds of input a member may send and their
// fields, in the exact JSON the engine's rule `inputSchema` accepts
// (zarpa-realtime authority/input.rs). The engine checks every input
// against it before the worker sees it; `checkInput` repeats the check in
// the worker (an older rule, a typo in the deployed rule) and narrows the
// type.
//
//   { "move": { "fields": { "x": {"type":"number","min":-500,"max":500}, "y": {"type":"number"} },
//               "move": {"x":"x","y":"y","maxSpeed":8} },
//     "play": { "fields": { "card": {"type":"string","maxLen":16,"enum":["giant"]} }, "cooldownMs": 500 } }
import { GameDefinitionError } from './errors.js';

export interface NumberOpts {
  min?: number;
  max?: number;
  optional?: boolean;
}
export interface StringOpts {
  /** 1-4096 characters (the engine's default is 256). */
  maxLen?: number;
  /** 1-64 allowed values. */
  enum?: readonly string[];
  optional?: boolean;
}

export type NumberField = { readonly type: 'number' } & Readonly<NumberOpts>;
export type IntField = { readonly type: 'int' } & Readonly<NumberOpts>;
export type StringField = { readonly type: 'string' } & Readonly<StringOpts>;
export type BoolField = { readonly type: 'bool'; readonly optional?: boolean };
export type Field = NumberField | IntField | StringField | BoolField;

/** The schema of one input kind. */
export interface InputKind<F extends Record<string, Field> = Record<string, Field>> {
  fields?: F;
  /** Minimum time between two inputs of this kind, 0-3 600 000 ms. */
  cooldownMs?: number;
  /** Movement check: `x`/`y` name required number fields; the engine refuses moves faster than `maxSpeed` units per second. */
  move?: { x: keyof F & string; y: keyof F & string; maxSpeed: number };
}

export type InputsSpec = Record<string, InputKind<Record<string, Field>>>;

type FieldValue<F> = F extends { type: 'number' | 'int' }
  ? number
  : F extends { type: 'bool' }
    ? boolean
    : F extends { type: 'string'; enum: readonly (infer E)[] }
      ? E
      : F extends { type: 'string' }
        ? string
        : never;
type IsOptional<F> = F extends { optional: true } ? true : false;
type FieldsValue<F> = { -readonly [K in keyof F as IsOptional<F[K]> extends true ? never : K]: FieldValue<F[K]> } & {
  -readonly [K in keyof F as IsOptional<F[K]> extends true ? K : never]?: FieldValue<F[K]>;
};
type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** The input objects a schema accepts: `{ t: kind, ...fields }`. */
export type InputOf<IS extends InputsSpec> = {
  [K in keyof IS & string]: Simplify<{ t: K } & FieldsValue<IS[K] extends { fields: infer F } ? F : {}>>;
}[keyof IS & string];

/** Typed field builders; each returns the field's JSON as the engine reads it. */
export const s = Object.freeze({
  /** A finite number, optionally within `[min, max]`. */
  number: <const O extends NumberOpts = {}>(o?: O) => ({ type: 'number', ...o }) as { readonly type: 'number' } & O,
  /** An integer, optionally within `[min, max]`. */
  int: <const O extends NumberOpts = {}>(o?: O) => ({ type: 'int', ...o }) as { readonly type: 'int' } & O,
  /** A string of at most `maxLen` characters, optionally one of `enum`. */
  string: <const O extends StringOpts = {}>(o?: O) => ({ type: 'string', ...o }) as { readonly type: 'string' } & O,
  /** A boolean. */
  bool: <const O extends { optional?: boolean } = {}>(o?: O) => ({ type: 'bool', ...o }) as { readonly type: 'bool' } & O,
});

// Engine limits (authority/input.rs).
const MAX_KINDS = 32;
const MAX_FIELDS = 16;
const MAX_STRING_LEN = 4096;
const MAX_ENUM = 64;
const MAX_NAME_LEN = 32;
const MAX_COOLDOWN_MS = 3_600_000;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (msg: string): never => {
  throw new GameDefinitionError(`Invalid inputs: ${msg}`);
};
const num = (v: unknown, what: string) => (v === undefined || (typeof v === 'number' && Number.isFinite(v)) ? v : fail(`${what} must be a number.`));
const int = (v: unknown, what: string) => (v === undefined || Number.isSafeInteger(v) ? v : fail(`${what} must be an integer.`));

function compileField(name: string, f: unknown): Json {
  if (!isObj(f)) return fail(`field "${name}" must be an object (use s.number(), s.int(), s.string() or s.bool()).`);
  const out: Json = { type: f.type };
  if (f.optional !== undefined && typeof f.optional !== 'boolean') fail(`optional of "${name}" must be a boolean.`);
  if (f.optional === true) out.optional = true;
  const allowed: Record<string, string[]> = {
    number: ['type', 'optional', 'min', 'max'],
    int: ['type', 'optional', 'min', 'max'],
    string: ['type', 'optional', 'maxLen', 'enum'],
    bool: ['type', 'optional'],
  };
  const keys = allowed[String(f.type)];
  if (!keys) return fail(`field "${name}" has an unknown type.`);
  for (const k of Object.keys(f)) if (f[k] !== undefined && !keys.includes(k)) fail(`field "${name}" has an unknown key "${k}".`);
  const check = f.type === 'int' ? int : num;
  for (const k of ['min', 'max'] as const) if (keys.includes(k) && check(f[k], `${k} of "${name}"`) !== undefined) out[k] = f[k];
  if (f.type === 'string') {
    if (f.maxLen !== undefined) {
      if (!Number.isSafeInteger(f.maxLen) || (f.maxLen as number) < 1 || (f.maxLen as number) > MAX_STRING_LEN) fail(`maxLen of "${name}" must be 1-4096.`);
      out.maxLen = f.maxLen;
    }
    if (f.enum !== undefined) {
      const e = f.enum;
      if (!Array.isArray(e) || e.length === 0 || e.length > MAX_ENUM || !e.every((v) => typeof v === 'string')) fail(`enum of "${name}" must list 1-64 strings.`);
      out.enum = [...(e as string[])];
    }
  }
  return out;
}

/** Validates `inputs` against the engine's rules and returns the rule's `inputSchema` JSON. */
export function compileInputs(inputs: unknown): Json {
  if (!isObj(inputs)) return fail('an object of input kinds is required.');
  const kinds = Object.keys(inputs);
  if (kinds.length > MAX_KINDS) fail('at most 32 input kinds.');
  const out: Json = {};
  for (const kind of kinds) {
    if (kind.length === 0 || kind.length > MAX_NAME_LEN) fail('input kinds are 1-32 characters.');
    const spec = inputs[kind];
    if (!isObj(spec)) return fail(`input "${kind}" must be an object.`);
    for (const k of Object.keys(spec)) if (spec[k] !== undefined && !['fields', 'cooldownMs', 'move'].includes(k)) fail(`input "${kind}" has an unknown key "${k}".`);
    const fields = spec.fields ?? {};
    if (!isObj(fields)) return fail(`fields of "${kind}" must be an object.`);
    const names = Object.keys(fields);
    if (names.length > MAX_FIELDS) fail(`at most 16 fields per input ("${kind}").`);
    const cf: Json = {};
    for (const name of names) {
      if (name.length === 0 || name.length > MAX_NAME_LEN || name === 't') fail('field names are 1-32 characters and not "t".');
      Object.defineProperty(cf, name, { value: compileField(name, fields[name]), enumerable: true });
    }
    const ck: Json = { fields: cf };
    if (spec.cooldownMs !== undefined) {
      const c = spec.cooldownMs;
      if (!Number.isSafeInteger(c) || (c as number) < 0 || (c as number) > MAX_COOLDOWN_MS) fail(`cooldownMs of "${kind}" must be 0-3600000.`);
      ck.cooldownMs = c;
    }
    if (spec.move !== undefined) {
      const m = spec.move;
      if (!isObj(m)) return fail(`move of "${kind}" must be an object.`);
      for (const axis of ['x', 'y'] as const) {
        const f = typeof m[axis] === 'string' ? (cf[m[axis] as string] as Json | undefined) : undefined;
        if (!f || !Object.hasOwn(cf, m[axis] as string) || (f.type !== 'number' && f.type !== 'int') || f.optional) {
          fail(`move ${axis} of "${kind}" must name a required number field.`);
        }
      }
      if (typeof m.maxSpeed !== 'number' || !Number.isFinite(m.maxSpeed) || m.maxSpeed <= 0) fail(`maxSpeed of "${kind}" must be above 0.`);
      ck.move = { x: m.x, y: m.y, maxSpeed: m.maxSpeed };
    }
    Object.defineProperty(out, kind, { value: ck, enumerable: true });
  }
  return out;
}

function fieldOk(f: Json, v: unknown): boolean {
  switch (f.type) {
    case 'number':
    case 'int':
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.type === 'int' && !Number.isSafeInteger(v))) return false;
      return (f.min === undefined || v >= (f.min as number)) && (f.max === undefined || v <= (f.max as number));
    case 'string': {
      if (typeof v !== 'string') return false;
      const max = (f.maxLen as number | undefined) ?? 256;
      // Counted in code points, like the engine (Rust chars).
      if ([...v].length > max) return false;
      return !Array.isArray(f.enum) || f.enum.includes(v);
    }
    case 'bool':
      return typeof v === 'boolean';
    default:
      return false;
  }
}

/** `data` when it passes the compiled schema, else null. Never throws. */
export function checkInput(schema: Json, data: unknown): Json | null {
  if (!isObj(data) || typeof data.t !== 'string' || !Object.hasOwn(schema, data.t)) return null;
  const kind = schema[data.t] as Json;
  const fields = kind.fields as Json;
  for (const k of Object.keys(data)) if (k !== 't' && !Object.hasOwn(fields, k)) return null;
  for (const name of Object.keys(fields)) {
    const f = fields[name] as Json;
    if (!Object.hasOwn(data, name)) {
      if (f.optional) continue;
      return null;
    }
    if (!fieldOk(f, data[name])) return null;
  }
  return data;
}
