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
   * call, and every session that was never on Luau, has none.
   */
  readonly announce: (session: string) => Option.Option<string>
}

/** Where each session's engine is kept over restarts: the plugin's storage, by session. */
export interface EngineStore {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: string) => Effect.Effect<void>
}

/** The storage key of a session's engine. */
export const ENGINE_PREFIX = "kernel-engine:"

const decodeNamed = Schema.decodeUnknownOption(Named)

export const enginesOf = (fallback: Named, byAgent: Readonly<Record<string, Named>>, store?: EngineStore): Engines => {
  const fixed = new Map<string, Engine>()
  // The sessions owed the retired engine's notice, until it is given.
  const owed = new Set<string>()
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
  /** The engine `kept` holds for `session`; else (none, or the retired one, which is owed its notice) the pick, which it then keeps. */
  const fromStore = (kept: EngineStore, session: string, agent: string): Effect.Effect<Engine> =>
    kept.get(ENGINE_PREFIX + session).pipe(
      Effect.map(Option.some),
      Effect.catchCause(() => Effect.succeed(Option.none())),
      Effect.flatMap((read) => {
        const named = Option.flatMap(read, decodeNamed)
        if (Option.contains(named, RETIRED)) owed.add(session)
        return Option.match(Option.filter(named, (each) => each !== RETIRED), {
          onSome: (engine) => Effect.sync(() => (fixed.get(session) ?? (fixed.set(session, settle(engine)), settle(engine)))),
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
  const announce = (session: string): Option.Option<string> => {
    if (!owed.delete(session)) return Option.none()
    return Option.some(retiredNotice(of(session)))
  }
  return { fix, pick, of, announce, forget: (session) => void (fixed.delete(session), owed.delete(session)) }
}

/** The sessions' engines, as the plugin fixed them: what the routed workers and snapshots read. */
export class SessionEngines extends Context.Service<SessionEngines, Engines>()("dotfiles-opencode/kernel/SessionEngines") {}

/**
 * One service routed per session: each call goes to the instance of the session's engine. `layers` gives the
 * instance of each engine in use; a session whose engine has none (never, once the options are checked) gets the
 * fallback's.
 */
const routed = <I, S>(
  tag: Context.Service<I, S>,
  layers: Partial<Record<Engine, Layer.Layer<I>>>,
  route: (instances: (session: string) => S) => S,
): Layer.Layer<I, never, SessionEngines> =>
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
export const routedWorkers = (layers: Partial<Record<Engine, Layer.Layer<Workers>>>) =>
  routed(Workers, layers, (of) =>
    Workers.of({
      alive: (session) => of(session).alive(session),
      start: (session, directory) => of(session).start(session, directory),
      evaluate: (session, cell) => of(session).evaluate(session, cell),
      snapshot: (session) => of(session).snapshot(session),
      restore: (session, bindings) => of(session).restore(session, bindings),
      stop: (session) => of(session).stop(session),
    }),
  )

/** The stored bindings, each session's in its own engine's encoding and tag. */
export const routedSnapshots = (layers: Partial<Record<Engine, Layer.Layer<Snapshots>>>) =>
  routed(Snapshots, layers, (of) =>
    Snapshots.of({
      load: (session) => of(session).load(session),
      save: (session, bindings) => of(session).save(session, bindings),
      drop: (session) => of(session).drop(session),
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
        restore: (session, bindings) => {
          const kept = bindings.filter(restorable)
          if (kept.length === bindings.length) return inner.restore(session, bindings)
          if (kept.length === 0) return Effect.succeed([])
          return inner.restore(session, kept)
        },
      })
    }),
  ).pipe(Layer.provide(workers))
