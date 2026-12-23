// The engines a session's kernel can run on: Bun (the default, worker/program.ts
// over frame.ts) or psychoscript (worker/psycho-program.ts, the same frames and
// host as Bun, its cells in a psychoscript session). The model never knows
// which: both are a `Workers` service (service.ts). Luau, the third until
// 2026-12-13, is retired: a config or a store that still names it reads, and the
// session runs on the default and is told so once (`Engines.announce`).
import { Context, Effect, Layer, Option, Schema } from "effect"
import type { SnapshotBinding } from "./frame.ts"
import { Snapshots, Workers } from "./service.ts"

export const Engine = Schema.Literals(["bun", "psychoscript"])
export type Engine = typeof Engine.Type

/** The engine a session takes when nothing names one, and the one a retired engine's sessions get. */
export const DEFAULT_ENGINE: Engine = "bun"

/** Luau: retired, its place taken by psychoscript. A config or a stored session naming it still reads. */
export const RETIRED = "luau"

/** What a config or the store may name: an engine, or the retired one. */
export const Named = Schema.Literals(["bun", RETIRED, "psychoscript"])
export type Named = typeof Named.Type

/** The engine that runs what `named` names: itself, or the default for the retired one. */
export const settle = (named: Named): Engine => {
  if (named === RETIRED) return DEFAULT_ENGINE
  return named
}

const SPOKEN: Record<Engine, string> = { bun: "Bun (TypeScript)", psychoscript: "psychoscript" }

/** The one notice a session that was on Luau gets: that Luau was retired, and the engine it has now. */
export const retiredNotice = (engine: Engine) => `[Luau was retired; this session's kernel now runs on ${SPOKEN[engine]}]`

/**
 * Each session's engine. A session takes its agent's engine (`byAgent`, else `fallback`) the first time the plugin
 * sees it (its first request or its first kernel call, whichever comes first), and keeps it: an agent switched later
 * does not move it, so the description the session froze and its worker never disagree. A subagent is its own
 * session with its own agent.
 */
export interface Engines {
  /** The engine `session` has, or takes now from `agent`. */
  readonly pick: (session: string, agent: string) => Engine
  /** The engine `session` has; the fallback for a session not seen yet. */
  readonly of: (session: string) => Engine
  /** Forgets a deleted session. */
  readonly forget: (session: string) => void
  /**
   * `pick`, remembered over restarts: a session the store says ran on an engine keeps it, though its agent's engine
   * changed meanwhile; any other session picks now, and the store keeps what it picked.
   */
  readonly fix: (session: string, agent: string) => Effect.Effect<Engine>
  /**
   * The retired engine's notice for `session`, once: when the config or the store named Luau for it. Each later
   * call, and every session that was never on Luau, has none. For a session the store keeps on Luau, the notice given
   * is written down (`TOLD_PREFIX`) before it is answered, so no restart tells it again.
   */
  readonly announce: (session: string) => Effect.Effect<Option.Option<string>>
  /**
   * Whether the store keeps `session` on Luau: its `kernel-engine:` and `kernel:` rows stay as Luau wrote them, so an
   * earlier version reads the session as Luau's still, and what it binds now is kept beside them (opencode/snapshots.ts
   * `MOVED_PREFIX`).
   */
  readonly moved: (session: string) => boolean
}

/** Where each session's engine is kept over restarts: the plugin's storage, by session. */
export interface EngineStore {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: string) => Effect.Effect<void>
}

/** The storage key of a session's engine. */
export const ENGINE_PREFIX = "kernel-engine:"

/**
 * The storage key of the engine a session the store keeps on Luau runs on now, written as its notice is given: the
 * notice's mark, and the engine it keeps over restarts. Its `kernel-engine:` row still says Luau, never rewritten.
 */
export const TOLD_PREFIX = "kernel-luau-told:"

const decodeEngine = Schema.decodeUnknownOption(Engine)

const decodeNamed = Schema.decodeUnknownOption(Named)

export const enginesOf = (fallback: Named, byAgent: Readonly<Record<string, Named>>, store?: EngineStore): Engines => {
  const fixed = new Map<string, Engine>()
  // The sessions owed the retired engine's notice, until it is given.
  const owed = new Set<string>()
  // The sessions the store keeps on Luau (`moved`).
  const movedSet = new Set<string>()
  const of = (session: string) => Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => settle(fallback))
  const pick = (session: string, agent: string) =>
    Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => {
      const named = Option.liftPredicate(agent, (name) => Object.hasOwn(byAgent, name)).pipe(
        Option.flatMap((name) => Option.fromUndefinedOr(byAgent[name])),
        Option.getOrElse(() => fallback),
      )
      if (named === RETIRED) owed.add(session)
      const engine = settle(named)
      fixed.set(session, engine)
      return engine
    })
  const read = (kept: EngineStore, key: string) =>
    kept.get(key).pipe(
      Effect.map(Option.some),
      Effect.catchCause(() => Effect.succeed(Option.none())),
    )
  /** Keeps `engine` for `session`, unless a call that read the store beside this one kept one first. */
  const keep = (session: string, engine: Engine) => Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => (fixed.set(session, engine), engine))
  /**
   * A session the store keeps on Luau: the engine its notice was given on (`TOLD_PREFIX`), told already; else, owed
   * the notice, the pick. Its `kernel-engine:` row is never written: it says Luau, as an earlier version reads it.
   */
  const fromRetired = (kept: EngineStore, session: string, agent: string): Effect.Effect<Engine> =>
    read(kept, TOLD_PREFIX + session).pipe(
      Effect.map((told) => {
        movedSet.add(session)
        return Option.match(Option.flatMap(told, decodeEngine), {
          onSome: (engine) => keep(session, engine),
          onNone: () => {
            if (!fixed.has(session)) owed.add(session)
            return pick(session, agent)
          },
        })
      }),
    )
  /** The engine `kept` holds for `session`; the retired one's own way (`fromRetired`); else the pick, which it then keeps. */
  const fromStore = (kept: EngineStore, session: string, agent: string): Effect.Effect<Engine> =>
    read(kept, ENGINE_PREFIX + session).pipe(
      Effect.flatMap((stored) => {
        const named = Option.flatMap(stored, decodeNamed)
        if (Option.contains(named, RETIRED)) return fromRetired(kept, session, agent)
        return Option.match(named, {
          onSome: (engine) => Effect.sync(() => keep(session, settle(engine))),
          onNone: () => {
            const engine = pick(session, agent)
            return kept.set(ENGINE_PREFIX + session, engine).pipe(Effect.as(engine))
          },
        })
      }),
    )
  const fix = (session: string, agent: string): Effect.Effect<Engine> =>
    Option.match(Option.filter(Option.fromUndefinedOr(store), () => !fixed.has(session)), {
      onNone: () => Effect.sync(() => pick(session, agent)),
      onSome: (kept) => fromStore(kept, session, agent),
    })
  // The owed mark is taken at once (one cell of the session gets the notice, however many end together); the told
  // mark is written before the notice is answered: a restart after it never tells again, one before it tells then.
  const announce = (session: string): Effect.Effect<Option.Option<string>> => Effect.suspend(() => tell(session))
  const tell = (session: string): Effect.Effect<Option.Option<string>> => {
    if (!owed.delete(session)) return Effect.succeedNone
    const notice = Option.some(retiredNotice(of(session)))
    return Option.match(Option.filter(Option.fromUndefinedOr(store), () => movedSet.has(session)), {
      onNone: () => Effect.succeed(notice),
      onSome: (kept) => kept.set(TOLD_PREFIX + session, of(session)).pipe(Effect.as(notice)),
    })
  }
  return {
    fix,
    pick,
    of,
    announce,
    moved: (session) => movedSet.has(session),
    forget: (session) => void (fixed.delete(session), owed.delete(session), movedSet.delete(session)),
  }
}

/** The sessions' engines, as the plugin fixed them: what the routed workers and snapshots read. */
export class SessionEngines extends Context.Service<SessionEngines, Engines>()("dotfiles-opencode/kernel/SessionEngines") {}

/**
 * One service routed per session: each call goes to the instance of the session's engine. `layers` gives the
 * instance of each engine in use; a session whose engine has none (never, once the options are checked) gets the
 * fallback's.
 */
const routed = <I, S, R>(
  tag: Context.Service<I, S>,
  layers: Partial<Record<Engine, Layer.Layer<I, never, R>>>,
  route: (instances: (session: string) => S) => S,
): Layer.Layer<I, never, SessionEngines | R> =>
  Layer.effect(
    tag,
    Effect.gen(function* () {
      const engines = yield* SessionEngines
      const built = new Map<Engine, S>()
      for (const engine of Engine.literals)
        for (const layer of Option.toArray(Option.fromUndefinedOr(layers[engine]))) built.set(engine, Context.get(yield* Layer.build(layer), tag))
      const first = built.values().next().value!
      return route((session) => Option.getOrElse(Option.fromUndefinedOr(built.get(engines.of(session))), () => first))
    }),
  )

/** The session workers, each session's on its own engine. */
export const routedWorkers = <R = never>(layers: Partial<Record<Engine, Layer.Layer<Workers, never, R>>>) =>
  routed(Workers, layers, (of) =>
    Workers.of({
      alive: (session) => of(session).alive(session),
      start: (session, directory) => of(session).start(session, directory),
      evaluate: (session, cell) => of(session).evaluate(session, cell),
      snapshot: (session, waitMs, final) => of(session).snapshot(session, waitMs, final),
      restore: (session, bindings, waitMs) => of(session).restore(session, bindings, waitMs),
      reopen: (session, waitMs) => of(session).reopen(session, waitMs),
      stop: (session) => of(session).stop(session),
    }),
  )

/** One `Snapshots` whose every call goes to the instance `of` its session. */
const bySession = (of: (session: string) => Parameters<typeof Snapshots.of>[0]) =>
  Snapshots.of({
    load: (session) => of(session).load(session),
    save: (session, bindings) => of(session).save(session, bindings),
    drop: (session) => of(session).drop(session),
  })

/**
 * The stored bindings, each session's in its own engine's encoding and tag: a session the store keeps on Luau in
 * `moved`'s instance of its engine (beside the Luau row, which it never writes), every other one in `layers`'.
 */
export const routedSnapshots = <R = never>(layers: Partial<Record<Engine, Layer.Layer<Snapshots, never, R>>>, moved: Partial<Record<Engine, Layer.Layer<Snapshots, never, R>>>) =>
  Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const engines = yield* SessionEngines
      const plain = Context.get(yield* Layer.build(routed(Snapshots, layers, bySession)), Snapshots)
      const beside = Context.get(yield* Layer.build(routed(Snapshots, moved, bySession)), Snapshots)
      return bySession((session) => {
        if (engines.moved(session)) return beside
        return plain
      })
    }),
  )

/**
 * A stored binding whose value no worker of this engine gets back: its name alone. It is what another engine's
 * entry loads with (opencode/snapshots.ts), and what an entry written by Luau, the retired engine, loads with.
 */
const Unrestorable = Schema.Struct({ unrestorable: Schema.String })
const isUnrestorable = Schema.is(Unrestorable)

/** The value of a binding that `engine` wrote and no worker restores. */
export const unrestorable = (engine: string) => ({ unrestorable: engine })

const restorable = (binding: SnapshotBinding) => !isUnrestorable(binding.value)

/**
 * The session's workers, with a restore that never hands a worker an unrestorable binding (another engine's,
 * or one stored by name alone): those are left out, so the model's restore (model.ts `lostOf`) names each one lost.
 */
export const guardForeign = <E, R>(workers: Layer.Layer<Workers, E, R>): Layer.Layer<Workers, E, R> =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const inner = yield* Workers
      return Workers.of({
        ...inner,
        restore: (session, bindings, waitMs) => {
          const kept = bindings.filter(restorable)
          if (kept.length === bindings.length) return inner.restore(session, bindings, waitMs)
          if (kept.length === 0) return Effect.succeed([])
          return inner.restore(session, kept, waitMs)
        },
      })
    }),
  ).pipe(Layer.provide(workers))
