// defineGame against a stand-in of the runner's worker bootstrap: the
// handler contract, per-handler batching, hidden information, input checks
// and the inputSchema the engine rule accepts.
import { describe, expect, test, vi } from 'vitest';
import { defineGame, GameDefinitionError, GameError, s, type InputOf } from '../src/worker.js';
import { fakeBootstrap } from './fake-bootstrap.js';

const A = 'm_000000000000000a';
const B = 'm_000000000000000b';

const inputs = {
  move: { fields: { x: s.number({ min: -500, max: 500 }), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 8 } },
  play: { fields: { card: s.string({ maxLen: 16, enum: ['giant'] }), lane: s.int({ min: 0, max: 2 }) }, cooldownMs: 500 },
} as const;

/** A small card game: hands are private, counts public. */
function cards(extra: Partial<Parameters<typeof defineGame<typeof inputs, { deck: string[] }>>[0]> = {}) {
  return defineGame({
    inputs,
    setup: () => ({ deck: ['giant', 'giant', 'giant'] }),
    onJoin(ctx, p) {
      const hand = ctx.state.deck.splice(0, 1);
      ctx.entity(p.memberId).set({ owner: p.memberId, public: { cards: hand.length, team: p.ticket?.team ?? null }, private: { hand } });
    },
    onInput: {
      play(ctx, input, p) {
        ctx.entity(p.memberId).set({ public: { played: input.card, lane: input.lane } });
      },
    },
    ...extra,
  });
}

describe('inputSchema', () => {
  test('matches_the_engine_format_of_input_rs', () => {
    expect(cards().inputSchema).toEqual({
      move: { fields: { x: { type: 'number', min: -500, max: 500 }, y: { type: 'number' } }, move: { x: 'x', y: 'y', maxSpeed: 8 } },
      play: { fields: { card: { type: 'string', maxLen: 16, enum: ['giant'] }, lane: { type: 'int', min: 0, max: 2 } }, cooldownMs: 500 },
    });
    expect(defineGame({ inputs: { ping: {}, tag: { fields: { on: s.bool({ optional: true }) } } } }).inputSchema).toEqual({
      ping: { fields: {} },
      tag: { fields: { on: { type: 'bool', optional: true } } },
    });
  });

  test.each([
    ['a "t" field', { a: { fields: { t: s.number() } } }],
    ['a move on an optional field', { a: { fields: { x: s.number({ optional: true }), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 1 } } }],
    ['a move on a string field', { a: { fields: { x: s.string(), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 1 } } }],
    ['maxSpeed 0', { a: { fields: { x: s.number(), y: s.number() }, move: { x: 'x', y: 'y', maxSpeed: 0 } } }],
    ['maxLen 0', { a: { fields: { n: s.string({ maxLen: 0 }) } } }],
    ['an empty enum', { a: { fields: { n: s.string({ enum: [] }) } } }],
    ['a fractional int bound', { a: { fields: { n: s.int({ min: 0.5 }) } } }],
    ['a long cooldown', { a: { cooldownMs: 3_600_001 } }],
    ['an unknown key', { a: { fields: {}, rate: 1 } }],
    ['33 kinds', Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, {}]))],
    ['17 fields', { a: { fields: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, s.bool()])) } }],
  ])('refuses %s at definition time', (_name, bad) => {
    expect(() => defineGame({ inputs: bad as never })).toThrow(GameDefinitionError);
  });

  test('refuses_a_per_kind_handler_for_an_unknown_kind', () => {
    expect(() => defineGame({ inputs: { a: {} }, onInput: { b() {} } as never })).toThrow(/onInput.b/);
  });
});

describe('handlers through the bootstrap contract', () => {
  test('hidden_information_goes_only_in_private_and_the_grant_is_the_trusted_ticket', async () => {
    const w = fakeBootstrap(cards() as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A, userId: 'u1', meta: { team: 'cheater' }, ticket: { team: 1 } });
    expect(w.take()).toEqual([
      { type: 'mutate', room: 'r1', set: { [A]: { owner: A, public: { cards: 1, team: 1 }, private: { hand: ['giant'] } } } },
    ]);
  });

  test('state_is_per_room', async () => {
    const w = fakeBootstrap(cards() as never);
    for (const room of ['r1', 'r2']) await w.deliver({ type: 'create', room, tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A });
    await w.deliver({ type: 'join', room: 'r1', member: B });
    await w.deliver({ type: 'join', room: 'r2', member: A });
    const hands = w.take().map((f) => f.set[Object.keys(f.set)[0]!].private.hand.length);
    expect(hands).toEqual([1, 1, 1]); // r2 has its own deck
  });

  test('inputs_that_fail_the_schema_or_come_from_strangers_never_reach_game_code', async () => {
    const play = vi.fn();
    const w = fakeBootstrap(defineGame({ inputs, onInput: { play } }) as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A });
    const bad = [
      null,
      'giant',
      { t: 'nope' },
      { t: 'play', card: 'giant' },
      { t: 'play', card: 'giant', lane: 3 },
      { t: 'play', card: 'giant', lane: 1.5 },
      { t: 'play', card: 'dragon', lane: 1 },
      { t: 'play', card: 'giant', lane: 1, extra: true },
      JSON.parse('{"t":"play","card":"giant","lane":1,"__proto__":{"x":1}}'),
      { t: 'toString' },
    ];
    for (const data of bad) await w.deliver({ type: 'input', room: 'r1', member: A, seq: 1, data });
    await w.deliver({ type: 'input', room: 'r1', member: B, seq: 1, data: { t: 'play', card: 'giant', lane: 1 } });
    expect(play).not.toHaveBeenCalled();
    await w.deliver({ type: 'input', room: 'r1', member: A, seq: 2, data: { t: 'play', card: 'giant', lane: 1 } });
    expect(play).toHaveBeenCalledOnce();
    expect(play.mock.calls[0]!.slice(1)).toEqual([{ t: 'play', card: 'giant', lane: 1 }, expect.objectContaining({ memberId: A }), 2]);
    expect(w.logs).toEqual([]);
  });

  test('changes_of_one_handler_leave_as_one_mutate_in_engine_order', async () => {
    const w = fakeBootstrap(
      defineGame({
        inputs: { go: {} },
        async onInput(ctx) {
          ctx.entity('a').set({ public: { hp: 10, x: 1, y: 1 } });
          await Promise.resolve();
          ctx.entity('a').set({ public: { hp: 9 }, unset: ['x'] });
          ctx.entity('b').set({ public: { k: 1 } });
          ctx.entity('b').delete();
          ctx.entity('c').delete();
          ctx.entity('c').set({ public: { fresh: true } });
        },
      }) as never,
    );
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A });
    await w.deliver({ type: 'input', room: 'r1', member: A, seq: 1, data: { t: 'go' } });
    // `unset` after a set drops the earlier value (the engine applies unset before fields).
    expect(w.take()).toEqual([
      { type: 'mutate', room: 'r1', set: { a: { public: { hp: 9, y: 1 }, unset: ['x'] }, c: { public: { fresh: true } } }, del: ['b', 'c'] },
    ]);
  });

  test('tick_answers_with_tickDone_even_when_the_handler_throws_and_onError_hears_it', async () => {
    const onError = vi.fn();
    const w = fakeBootstrap(
      defineGame({
        inputs: {},
        onTick(ctx, t) {
          ctx.entity('clock').set({ public: { n: t.n, dt: t.dt } });
          if (t.n === 2) throw new Error('boom');
        },
        onError,
      }) as never,
    );
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'tick', room: 'r1', n: 1, dtMs: 50 });
    await w.deliver({ type: 'tick', room: 'r1', n: 2, dtMs: 50 });
    expect(w.take()).toEqual([
      { type: 'mutate', room: 'r1', set: { clock: { public: { n: 1, dt: 0.05 } } }, tickDone: 1 },
      { type: 'mutate', room: 'r1', set: { clock: { public: { n: 2, dt: 0.05 } } }, tickDone: 2 },
    ]);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { handler: 'onTick', roomId: 'r1' });
  });

  test('without_onError_the_bootstrap_logs_the_handler_name_only', async () => {
    const w = fakeBootstrap(defineGame({ inputs: {}, onCreate() { throw new Error('secret player data'); } }) as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    expect(w.logs).toEqual(['zarpa worker: onCreate failed in room r1']);
  });

  test('ctx_refuses_what_the_engine_would_refuse_at_the_call_site', async () => {
    const errors: unknown[] = [];
    const attempt = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        errors.push(e);
      }
    };
    const w = fakeBootstrap(
      defineGame({
        inputs: {},
        onCreate(ctx) {
          attempt(() => ctx.entity('$bad'));
          attempt(() => ctx.entity('a/b'));
          attempt(() => ctx.entity('e').set({ public: { $owner: 'x' } }));
          attempt(() => ctx.entity('e').set({ public: { x: Infinity, y: 0 } }));
          attempt(() => ctx.entity('e').set({ owner: 'u1' }));
          attempt(() => ctx.send({}, { to: 'u1' }));
          attempt(() => ctx.score('../elo', 'u1', 1));
          attempt(() => ctx.score('elo', 'u1', NaN));
          attempt(() => ctx.lobby({ meta: { blob: 'x'.repeat(2000) } }));
          ctx.entity('ok').set({ public: { x: 1, y: 2 } });
        },
      }) as never,
    );
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    expect(errors).toHaveLength(9);
    expect(errors.every((e) => e instanceof GameError)).toBe(true);
    expect(w.take()).toEqual([{ type: 'mutate', room: 'r1', set: { ok: { public: { x: 1, y: 2 } } } }]);
  });

  test('room_actions_score_lobby_send_kick_close', async () => {
    const results: boolean[] = [];
    const def = defineGame({
      inputs: {},
      onJoin(ctx, p) {
        ctx.send({ hello: p.memberId }, { to: p.memberId });
        results.push(ctx.lobby({ meta: { mode: 'duel' }, open: false }));
        results.push(ctx.score('elo', p.userId ?? '', 1520, { wins: 3 }));
        ctx.kick(p.memberId);
        ctx.close();
      },
    });
    const w = fakeBootstrap(def as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A, userId: 'u1' });
    expect(w.take()).toEqual([
      { type: 'send', room: 'r1', to: A, data: { hello: A } },
      { type: 'lobby', room: 'r1', meta: { mode: 'duel' }, open: false },
      { type: 'score', board: 'elo', userId: 'u1', score: 1520, metadata: { wins: 3 } },
      { type: 'kick', room: 'r1', member: A },
      { type: 'close', room: 'r1' },
    ]);
    // A 1A runner without score/lobby: feature-detected, nothing thrown.
    const old = fakeBootstrap(def as never, { withScore: false });
    await old.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await old.deliver({ type: 'join', room: 'r1', member: A, userId: 'u1' });
    expect(results).toEqual([true, true, false, false]);
  });

  test('leave_and_dispose_forget_players_and_rooms', async () => {
    const sizes: number[] = [];
    const left = vi.fn((ctx: { players: ReadonlyMap<string, unknown> }, _p: unknown, _reason: string) => void sizes.push(ctx.players.size));
    const disposed = vi.fn();
    const w = fakeBootstrap(defineGame({ inputs: {}, onLeave: left, onDispose: disposed }) as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A });
    await w.deliver({ type: 'leave', room: 'r1', member: A, reason: 'left' });
    await w.deliver({ type: 'leave', room: 'r1', member: A, reason: 'left' });
    expect(left).toHaveBeenCalledOnce();
    expect(left.mock.calls[0]![2]).toBe('left');
    expect(sizes).toEqual([1]); // still there during onLeave
    await w.deliver({ type: 'dispose', room: 'r1' });
    expect(disposed).toHaveBeenCalledOnce();
  });

  test('a_kind_named_like_a_prototype_method_without_a_handler_is_dropped', async () => {
    const go = vi.fn();
    const mod = defineGame({ inputs: { toString: {}, go: {} }, onInput: { go } as never });
    const w = fakeBootstrap(mod as never);
    await w.deliver({ type: 'create', room: 'r1', tickHz: 20 });
    await w.deliver({ type: 'join', room: 'r1', member: A });
    await w.deliver({ type: 'input', room: 'r1', member: A, seq: 1, data: { t: 'toString' } });
    expect(w.logs).toEqual([]);
    expect(go).not.toHaveBeenCalled();
  });

  test('malformed_calls_are_dropped_without_throwing', async () => {
    const mod = cards();
    await expect(mod.onJoin(null as never, null as never)).resolves.toBeUndefined();
    await expect(mod.onInput({ id: 'r9', set() {} } as never, { member: A, seq: 1, data: {} })).resolves.toBeUndefined();
    await expect(mod.onTick(undefined as never, undefined as never)).resolves.toBeUndefined();
  });
});

// Type-level: InputOf gives the client the exact input union.
type CardInput = InputOf<typeof inputs>;
const ok: CardInput[] = [
  { t: 'move', x: 1, y: 2 },
  { t: 'play', card: 'giant', lane: 0 },
];
// @ts-expect-error: not a card of the enum
const bad: CardInput = { t: 'play', card: 'dragon', lane: 0 };
void ok;
void bad;
