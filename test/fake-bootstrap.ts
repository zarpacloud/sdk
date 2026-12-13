// A test double of the runner's room worker bootstrap (zarpa-engine
// crates/zarpa-runner/runtime/worker.mjs, phase 1A + the 1B score/lobby
// additions): the same `room` object, the same per-handler batching into
// one `mutate` frame, `tickDone` after onTick even when the handler threw.
// It records the frames the bootstrap would send to the engine.
type Json = Record<string, any>;

function mergePatch(into: Json, patch: Json): Json {
  for (const k of ['public', 'private']) {
    if (Object.hasOwn(patch, k) && patch[k] && typeof patch[k] === 'object') {
      into[k] = Object.assign(Object.create(null), into[k] || {}, patch[k]);
    }
  }
  if (Object.hasOwn(patch, 'owner')) into.owner = patch.owner;
  if (Object.hasOwn(patch, 'observer')) into.observer = !!patch.observer;
  if (Object.hasOwn(patch, 'unset') && Array.isArray(patch.unset)) into.unset = [...(into.unset || []), ...patch.unset];
  return into;
}

export function fakeBootstrap(handlers: Json, opts: { withScore?: boolean } = { withScore: true }) {
  const frames: Json[] = [];
  const logs: string[] = [];
  const rooms = new Map<string, { api: Json; flush: (tickDone?: number) => void }>();
  // JSON round trip, as on the wire.
  const out = (f: Json) => frames.push(JSON.parse(JSON.stringify(f)));

  function roomApi(id: string) {
    let pending = { set: new Map<string, Json>(), del: [] as string[] };
    const api: Json = {
      id,
      set(entity: string, patch: Json) {
        pending.set.set(String(entity), mergePatch(pending.set.get(String(entity)) || Object.create(null), patch || {}));
      },
      delete(entity: string) {
        pending.set.delete(String(entity));
        pending.del.push(String(entity));
      },
      send(data: unknown, o: Json = {}) {
        out({ type: 'send', room: id, ...(o.to ? { to: o.to } : {}), data });
      },
      kick(member: string) {
        out({ type: 'kick', room: id, member });
      },
      close() {
        out({ type: 'close', room: id });
      },
    };
    if (opts.withScore) {
      api.score = (board: string, userId: string, score: number, metadata?: Json) =>
        out({ type: 'score', board, userId, score, ...(metadata ? { metadata } : {}) });
      api.lobby = (l: Json) => out({ type: 'lobby', room: id, ...l });
    }
    const flush = (tickDone?: number) => {
      if (pending.set.size || pending.del.length || tickDone !== undefined) {
        const frame: Json = { type: 'mutate', room: id };
        if (pending.set.size) frame.set = Object.fromEntries(pending.set);
        if (pending.del.length) frame.del = pending.del;
        if (tickDone !== undefined) frame.tickDone = tickDone;
        out(frame);
      }
      pending = { set: new Map(), del: [] };
    };
    return { api, flush };
  }

  async function run(name: string, room: { api: Json; flush: (t?: number) => void }, arg: unknown, tickDone?: number) {
    const fn = handlers[name];
    try {
      if (typeof fn === 'function') await fn(room.api, arg);
    } catch {
      logs.push(`zarpa worker: ${name} failed in room ${room.api.id}`);
    }
    room.flush(tickDone);
  }

  /** Delivers one engine frame, like the bootstrap's dispatch. */
  async function deliver(f: Json) {
    if (f.type === 'create') {
      const r = roomApi(f.room);
      rooms.set(f.room, r);
      return run('onCreate', r, { tickHz: f.tickHz });
    }
    const r = rooms.get(f.room);
    if (!r) return;
    switch (f.type) {
      case 'join':
        return run('onJoin', r, { member: f.member, userId: f.userId ?? null, meta: f.meta ?? {}, ticket: f.ticket ?? null });
      case 'leave':
        return run('onLeave', r, { member: f.member, reason: f.reason });
      case 'input':
        return run('onInput', r, { member: f.member, seq: f.seq, data: f.data });
      case 'tick':
        return run('onTick', r, { n: f.n, dtMs: f.dtMs }, f.n);
      case 'dispose':
        await run('onDispose', r, {});
        rooms.delete(f.room);
    }
  }

  return { frames, logs, deliver, take: () => frames.splice(0) };
}
