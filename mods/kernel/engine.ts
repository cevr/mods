// The engines a session's kernel can run on: Bun (the default, worker/program.ts
// over frame.ts), psychoscript (a spike: worker/psycho-program.ts, the same frames
// and host as Bun, its cells in a psychoscript session) or Luau (a worker that speaks the line-JSON protocol,
// line-json.ts, started from the plugin's `worker` command). The model never
// knows which: both are a `Workers` service (service.ts).
import { Context, Effect, Layer, Option, Schema } from "effect"
import type { SnapshotBinding } from "./frame.ts"
import { Snapshots, Workers } from "./service.ts"

export const Engine = Schema.Literals(["bun", "luau", "psychoscript"])
export type Engine = typeof Engine.Type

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
   * `pick`, remembered over restarts: a session the store says ran on an engine that can still run keeps it, though
   * its agent's engine changed meanwhile; any other session picks now, and the store keeps what it picked.
   */
  readonly fix: (session: string, agent: string) => Effect.Effect<Engine>
}

/** Where each session's engine is kept over restarts: the plugin's storage, by session. */
export interface EngineStore {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: string) => Effect.Effect<void>
}

/** The storage key of a session's engine. */
export const ENGINE_PREFIX = "kernel-engine:"

const decodeEngine = Schema.decodeUnknownOption(Engine)

export const enginesOf = (
  fallback: Engine,
  byAgent: Readonly<Record<string, Engine>>,
  store?: EngineStore,
  runnable: ReadonlyArray<Engine> = Engine.literals,
): Engines => {
  const fixed = new Map<string, Engine>()
  const of = (session: string) => Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => fallback)
  const pick = (session: string, agent: string) =>
    Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => {
      const engine = Option.liftPredicate(agent, (name) => Object.hasOwn(byAgent, name)).pipe(
        Option.flatMap((name) => Option.fromUndefinedOr(byAgent[name])),
        Option.getOrElse(() => fallback),
      )
      fixed.set(session, engine)
      return engine
    })
  /** The engine `kept` holds for `session`, if it is one this server runs; else the pick, which it then keeps. */
  const fromStore = (kept: EngineStore, session: string, agent: string): Effect.Effect<Engine> =>
    kept.get(ENGINE_PREFIX + session).pipe(
      Effect.map(Option.some),
      Effect.catchCause(() => Effect.succeed(Option.none())),
      Effect.flatMap((read) =>
        Option.match(Option.filter(Option.flatMap(read, decodeEngine), (engine) => runnable.includes(engine)), {
          onSome: (engine) => Effect.sync(() => (fixed.get(session) ?? (fixed.set(session, engine), engine))),
          onNone: () => {
            const engine = pick(session, agent)
            return kept.set(ENGINE_PREFIX + session, engine).pipe(Effect.as(engine))
          },
        }),
      ),
    )
  const fix = (session: string, agent: string): Effect.Effect<Engine> =>
    Option.match(Option.filter(Option.fromUndefinedOr(store), () => !fixed.has(session)), {
      onNone: () => Effect.sync(() => pick(session, agent)),
      onSome: (kept) => fromStore(kept, session, agent),
    })
  return {
    fix,
    pick: (session, agent) =>
      Option.getOrElse(Option.fromUndefinedOr(fixed.get(session)), () => {
        const engine = Option.liftPredicate(agent, (name) => Object.hasOwn(byAgent, name)).pipe(
          Option.flatMap((name) => Option.fromUndefinedOr(byAgent[name])),
          Option.getOrElse(() => fallback),
        )
        fixed.set(session, engine)
        return engine
      }),
    of,
    forget: (session) => void fixed.delete(session),
  }
}

/** The sessions' engines, as the plugin fixed them: what the routed workers and snapshots read. */
export class SessionEngines extends Context.Service<SessionEngines, Engines>()("dotfiles-opencode/kernel/SessionEngines") {}

/** The engines a configuration can give a session: the fallback and each one the map names, once each. */
export const enginesIn = (fallback: Engine, byAgent: Readonly<Record<string, Engine>>): ReadonlyArray<Engine> =>
  Engine.literals.filter((engine) => engine === fallback || Object.values(byAgent).includes(engine))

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
 * entry loads with (opencode/snapshots.ts), and what a worker without snapshots (a Luau one whose `ready` lacks `snapshot`) stores.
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
