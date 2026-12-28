// A psychoscript kernel whose workers are stopped under the cells that run on, for the laws of a parked cell
// (cell-parks.test.ts, cell-parks-stopped-start.test.ts): the kernel tool on real workers, the wakes' registry stood in.
import { Array as Arr, Clock, Deferred, Effect, Formatter, Option, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BunServices } from "@effect/platform-bun"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import type { Workers } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import { type Listed, standInRegistry, start, toolFailure } from "./host.fixture.ts"
import { heldClock, outlasting } from "./held-clock.fixture.ts"

interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }
export const SESSION = KernelSessionId.make("ses_1")

/** These kernels' bound of a cell's wait, a restore's and a save's, on their held clock. */
const WAIT_MS = 200

/**
 * A psychoscript kernel on a held clock (held-clock.fixture.ts), its tools' log, its settles, and its workers' starts: a
 * cell runs on where the test spends its wait (`runsOn`), and no restore or save is late because the machine is slow.
 */
export const kernelOf = (options: { readonly idleMs?: number } = {}) =>
  Effect.gen(function* () {
    const held = yield* heldClock
    const onHeld = Effect.provideService(Clock.Clock, held.clock)
    const inner = yield* standInRegistry
    const settles: Array<Settled> = []
    const log: Array<string> = []
    let resting = false
    let starts = 0
    let failing = false
    let restores = 0
    let lateRestore = false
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
      { engine: "psychoscript", waitMs: WAIT_MS, ...options },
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
              return stopped("asked").pipe(Effect.andThen(Effect.suspend(() => {
                if (lateRestore) held.spendNext(WAIT_MS)
                lateRestore = false
                return made.reopen(session, ms)
              })), Effect.tap(() => Effect.sync(() => void (restores += 1))), Effect.tap(() => stopped("answered")))
            },
            start: (session, directory) =>
              Effect.suspend(() => {
                starts += 1
                return made.start(session, Option.getOrElse(Option.liftPredicate("/nonexistent/kernel-parks", () => failing), () => directory))
              }),
          }
        },
      },
    ).pipe(onHeld)
    const workers = <A, E>(use: (made: Workers["Service"]) => Effect.Effect<A, E>) => Effect.suspend(() => Effect.flatMap(Effect.fromOption(own), use)).pipe(onHeld)
    const read = (code: string) => Effect.catch(call(code), (error) => Effect.succeed(error.message)).pipe(onHeld)
    const slows = () => log.filter((each) => each.startsWith("slow ")).length
    return {
      settles,
      log,
      held,
      deleteSession: (session: string) => onHeld(deleteSession(session)),
      /** The workers that answered their restore. */
      restores: () => restores,
      /** The next restore takes past its bound. */
      restoreLate: () => void (lateRestore = true),
      starts: () => starts,
      rest: () => void (resting = true),
      /** The next restore meets a planned stop, there. */
      stopRestore: (at: "asked" | "answered") => void (stopAt = Option.some(at)),
      failStarts: () => void (failing = true),
      alive: workers((made) => made.alive(SESSION)),
      /** A planned stop of the session's worker, the plugin living on. */
      stop: workers((made) => made.stop(SESSION)),
      release: (name: string) => Deferred.succeed(gate(name), void 0),
      /** A crash of the session's worker, by no cell of it. */
      crash: killWorkers,
      read,
      /** Runs a cell that comes to stand in a `slow` call, and spends its wait there: its answer so far, the cell running on. */
      runsOn: (code: string) =>
        Effect.suspend(() => {
          const before = slows()
          return outlasting(held, WAIT_MS, () => slows() > before, read(code))
        }),
    }
  })

/** Ends the psychoscript workers this process started, as a crash does. */
const killWorkers = ChildProcessSpawner.ChildProcessSpawner.pipe(
  Effect.flatMap((spawner) => spawner.string(ChildProcess.make("pgrep", ["-P", String(process.pid), "-f", "psycho-program"], { forceKillAfter: "5 seconds" }))),
  Effect.provide(BunServices.layer),
  Effect.orDie,
  Effect.map((found) => {
    for (const pid of found.split("\n").filter((line) => line !== "")) process.kill(Number(pid), "SIGKILL")
  }),
)

export const cellOf = (answer: string) => Option.getOrElse(Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id)), () => "")
export const saidOf = (each: Option.Option<Settled>) => Formatter.formatJson(Option.getOrUndefined(Option.map(each, (settled) => settled.value)))

export const REST = "console.log('early')\nconst got = await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'two' })\nconst last = await tools.slow({ name: 'b' })\nawait tools.mark({ name: 'three' })\nconsole.log('after ' + got + ' ' + last)"
