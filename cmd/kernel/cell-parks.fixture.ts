// A psychoscript kernel whose workers are stopped under the cells that run on, for the laws of a parked cell
// (cell-parks.test.ts, cell-parks-stopped-start.test.ts): the kernel tool on real workers, the wakes' registry stood in.
import { Array as Arr, Deferred, Effect, Formatter, Option, Schedule, Schema } from "effect"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import type { Workers } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import { type Listed, standInRegistry, start, toolFailure } from "./host.fixture.ts"

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }
export const SESSION = KernelSessionId.make("ses_1")

/** A psychoscript kernel whose cells run on past 200 ms, its tools' log, its settles, and its workers' starts. */
export const kernelOf = (options: { readonly idleMs?: number; readonly waitMs?: number } = {}) =>
  Effect.gen(function* () {
    const inner = yield* standInRegistry
    const settles: Array<Settled> = []
    const log: Array<string> = []
    let resting = false
    let starts = 0
    let failing = false
    let stopAt: Option.Option<"asked" | "answered"> = Option.none()
    let own: Option.Option<Workers["Service"]> = Option.none()
    const gates = new Map<string, Deferred.Deferred<void>>()
    const gate = (name: string) =>
      Option.getOrElse(Option.fromUndefinedOr(gates.get(name)), () => {
        const made = Deferred.makeUnsafe<void>()
        gates.set(name, made)
        return made
      })
    const settle: (ask: Settled) => Effect.Effect<unknown> = Object.assign({}, inner.client).settle
    const registry = { readings: inner.readings, client: Object.assign({}, inner.client, { settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), settle(ask)) }) }
    const input = Schema.Struct({ name: Schema.String })
    const slow: Listed = {
      id: "slow",
      description: "slow",
      input,
      execute: (asked: { readonly name: string }) =>
        Effect.sync(() => void log.push(`slow ${asked.name}`)).pipe(Effect.andThen(Deferred.await(gate(asked.name))), Effect.as({ content: `${asked.name} answered` })),
    }
    const mark: Listed = {
      id: "mark",
      description: "mark",
      input,
      execute: (asked: { readonly name: string }) =>
        Effect.when(Effect.fail(toolFailure("the rest is on")), Effect.sync(() => resting)).pipe(Effect.andThen(Effect.sync(() => void log.push(`mark ${asked.name}`))), Effect.as({ content: "marked" })),
    }
    const { call, deleteSession } = yield* start(
      { engine: "psychoscript", waitMs: 200, ...options },
      {
        tools: [slow, mark],
        registry,
        workers: (made) => {
          own = Option.some(made)
          return {
            ...made,
            // Stopped by another as the session's restore is asked for, or has just answered: once each time it is set.
            reopen: (session, ms) => {
              const stopped = (at: "asked" | "answered") =>
                Effect.suspend(() => {
                  if (!Option.contains(stopAt, at)) return Effect.void
                  stopAt = Option.none()
                  return made.stop(session)
                })
              return stopped("asked").pipe(Effect.andThen(made.reopen(session, ms)), Effect.tap(() => stopped("answered")))
            },
            start: (session, directory) =>
              Effect.suspend(() => {
                starts += 1
                return made.start(session, Option.getOrElse(Option.liftPredicate("/nonexistent/kernel-parks", () => failing), () => directory))
              }),
          }
        },
      },
    )
    const workers = <A, E>(use: (made: Workers["Service"]) => Effect.Effect<A, E>) => Effect.suspend(() => Effect.flatMap(Effect.fromOption(own), use))
    return {
      settles,
      log,
      deleteSession,
      starts: () => starts,
      rest: () => void (resting = true),
      /** The next restore meets a planned stop, there. */
      stopRestore: (at: "asked" | "answered") => void (stopAt = Option.some(at)),
      failStarts: () => void (failing = true),
      alive: workers((made) => made.alive(SESSION)),
      /** A planned stop of the session's worker, the plugin living on. */
      stop: workers((made) => made.stop(SESSION)),
      release: (name: string) => Deferred.succeed(gate(name), void 0),
      read: (code: string) => Effect.catch(call(code), (error) => Effect.succeed(error.message)),
    }
  })

export const within = (done: () => boolean, ms = 5_000) =>
  Effect.map(Effect.timeoutOption(Effect.repeat(Effect.sync(done), { schedule: Schedule.spaced(25), until: (ok) => ok }), ms), Option.isSome)
export const cellOf = (answer: string) => Option.getOrElse(Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id)), () => "")
export const saidOf = (each: Option.Option<Settled>) => Formatter.formatJson(Option.getOrUndefined(Option.map(each, (settled) => settled.value)))

export const REST = "console.log('early')\nconst got = await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'two' })\nconst last = await tools.slow({ name: 'b' })\nawait tools.mark({ name: 'three' })\nconsole.log('after ' + got + ' ' + last)"
