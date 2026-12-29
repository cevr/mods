// What a kept call started, and its end (registry.ts over handle.ts), on the memory store and sessions and a table of
// processes: a shell the host reports for an open call is recorded with its pid and start; a call lost with its
// owner, or cancelled, has its running shells stopped (TERM to the group, KILL after the grace), and its one letter
// says what was found; a pid now another process's is never signalled; what a call handed on is never touched.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"
import { GRACE_MS, Registry, layer, type Processes } from "../registry.ts"

/** One process of the table: its start, its group, whether it runs, whether it outlives TERM. */
interface Running {
  readonly start: string
  readonly group: number
  alive: boolean
  readonly stubborn: boolean
}

interface World {
  readonly store: MemoryStore.MemoryWakes
  readonly sessions: MemoryCourier.MemorySessions
  readonly running: Set<string>
  readonly table: Map<number, Running>
  readonly signals: Array<string>
  /** The sessions that have the job tool. */
  readonly jobs: Set<string>
}

const world = (): World => ({
  store: MemoryStore.empty(),
  sessions: MemoryCourier.empty("ses_a"),
  running: new Set(["srv_1"]),
  table: new Map(),
  signals: [],
  jobs: new Set(),
})

const processesOf = (w: World): Processes => ({
  find: (pid) =>
    Effect.sync(() =>
      Option.map(
        Option.filter(Option.fromNullishOr(w.table.get(pid)), (process) => process.alive),
        (process) => ({ start: process.start, group: process.group }),
      ),
    ),
  signal: (group, signal) =>
    Effect.sync(() => {
      w.signals.push(`${signal} ${group}`)
      for (const process of Option.toArray(Option.fromNullishOr(w.table.get(group)))) if (signal === "SIGKILL" || !process.stubborn) process.alive = false
    }),
})

/** An instance of the registry over the world, in `server`; closing it is its end. */
const instance = (w: World, server = "srv_1") =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const registry = layer({
      server,
      location: "/work/app",
      live: (id) => Effect.sync(() => w.running.has(id)),
      busy: () => Effect.succeed(false),
      processes: processesOf(w),
      job: (session) => Effect.sync(() => w.jobs.has(session)),
    }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(w.store), MemoryCourier.layer(w.sessions))))
    const service = Context.get(yield* Layer.buildWithScope(registry, scope), Registry)
    return { registry: service, stop: Scope.close(scope, Exit.void) }
  })

const shellCall = (id: string, command = "sleep 120") => ({ id, sessionID: "ses_a", kind: "call" as const, tool: Option.some("shell"), note: command, startedAt: 0 })
const seen = (shell: string, pid: number, command = "sleep 120") => ({ shell, sessionID: "ses_a", command, pid, created: 100 })
const letters = (w: World) => (w.sessions.inboxes.get("ses_a") ?? []).map((message) => message.letter.text.split("\n").slice(1).join("\n"))
const stored = (w: World) => [...(w.store.handles?.values() ?? [])]
const START = "Tue Dec  1 11:00:00 2026"
const run = (w: World, pid: number, start = START, stubborn = false) => w.table.set(pid, { start, group: pid, alive: true, stubborn })

/** Call `h<index>` opens with its shell `5000 + index` running. */
const openRunning = (w: World, registry: Registry["Service"], index: number) =>
  Effect.suspend(() => {
    if (!w.table.has(5000 + index)) run(w, 5000 + index)
    return registry.open({ ...shellCall(`h${index}`, `sleep ${index}`), startedAt: 0 })
  })

/** The world's first server ends with the call still open; a server of another id starts and reaps what it left. */
const lostThenStarted = (w: World, body: (registry: Registry["Service"]) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const gone = yield* instance(w, "srv_3")
    yield* body(gone.registry)
    const fresh = yield* instance(w)
    yield* fresh.registry.start
    yield* TestClock.adjust(GRACE_MS + 2_000)
  })

const LOST = "- h1 call shell `sleep 120` started 1970-01-01T00:00:00Z: lost at 1970-01-01T00:00:00Z: its server went (a stop, a kill or a restart)"

describe("what a kept call started", () => {
  it.effect("a shell the host reports before its call's handle opens is recorded on it with its pid and its start", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242)
      const { registry } = yield* instance(w)
      yield* registry.seen(seen("sh_1", 4242))
      yield* registry.open(shellCall("h1"))
      expect(stored(w).map((handle) => handle.processes)).toEqual([[{ shell: "sh_1", pid: 4242, start: "Tue Dec  1 11:00:00 2026" }]])
    }).pipe(Effect.scoped),
  )

  it.effect("a lost call's running shell gets TERM on its group, KILL after the grace, and its one letter says it was stopped", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242, START, true)
      yield* lostThenStarted(w, (registry) => Effect.andThen(registry.open(shellCall("h1")), registry.seen(seen("sh_1", 4242))))
      expect(w.signals).toEqual(["SIGTERM 4242", "SIGKILL 4242"])
      expect(letters(w)).toEqual([`${LOST}; it was still running and was stopped; nothing was rerun: check what it did`])
      expect(stored(w).map((handle) => "processes" in handle)).toEqual([false])
    }).pipe(Effect.scoped),
  )

  it.effect("the letter of a lost call whose shell was stopped ends with how to run it again, in a session with the job tool", () =>
    Effect.gen(function* () {
      const w = world()
      w.jobs.add("ses_a")
      run(w, 4242)
      yield* lostThenStarted(w, (registry) => Effect.andThen(registry.open(shellCall("h1")), registry.seen(seen("sh_1", 4242))))
      expect(letters(w)).toEqual([`${LOST}; it was still running and was stopped; nothing was rerun: check what it did\nTo run it again so that it survives a restart, start it with the job tool.`])
    }).pipe(Effect.scoped),
  )

  it.effect("a lost call whose shell already ended is told so, and nothing is signalled", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242)
      yield* lostThenStarted(w, (registry) =>
        Effect.gen(function* () {
          yield* registry.open(shellCall("h1"))
          yield* registry.seen(seen("sh_1", 4242))
          Option.map(Option.fromNullishOr(w.table.get(4242)), (process) => (process.alive = false))
        }),
      )
      expect(w.signals).toEqual([])
      expect(letters(w)).toEqual([`${LOST}; it had already ended; nothing was rerun: check what it did`])
    }).pipe(Effect.scoped),
  )

  it.effect("a pid now another process's (another start) is never signalled; the letter says it was left alone", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242)
      yield* lostThenStarted(w, (registry) =>
        Effect.gen(function* () {
          yield* registry.open(shellCall("h1"))
          yield* registry.seen(seen("sh_1", 4242))
          run(w, 4242, "Tue Dec  1 12:00:00 2026")
        }),
      )
      expect(w.signals).toEqual([])
      expect(letters(w)).toEqual([`${LOST}; a process with its pid runs but could not be confirmed as its own, so it was left alone; nothing was rerun: check what it did`])
    }).pipe(Effect.scoped),
  )

  it.effect("a call that answered with work its tool reports (handed on) keeps no record, so its server's end signals nothing", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242)
      yield* lostThenStarted(w, (registry) =>
        Effect.gen(function* () {
          yield* registry.open(shellCall("h1"))
          yield* registry.seen(seen("sh_1", 4242))
          yield* registry.settle({ id: "h1", outcome: "started", value: Option.none(), to: Option.some("sh_1") })
        }),
      )
      expect(w.signals).toEqual([])
      expect(w.table.get(4242)?.alive).toBe(true)
    }).pipe(Effect.scoped),
  )

  it.effect("a cancelled call's running shell is stopped, and no letter follows", () =>
    Effect.gen(function* () {
      const w = world()
      run(w, 4242)
      const { registry } = yield* instance(w)
      yield* registry.open(shellCall("h1"))
      yield* registry.seen(seen("sh_1", 4242))
      yield* registry.cancel("ses_a", "h1")
      yield* TestClock.adjust(GRACE_MS + 2_000)
      expect(w.signals).toEqual(["SIGTERM 4242"])
      expect(letters(w)).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.effect("law 5: over random orders of start, end, hand-on, cancel and server end, no handle keeps a process record and only what was handed on still runs", () =>
    Effect.gen(function* () {
      // A small fixed generator: the same orders every run.
      let seed = 7
      const next = (bound: number) => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
        return Math.floor(seed / 65_536) % bound
      }
      for (let round = 0; round < 60; round++) yield* oneOrder(next)
    }),
  )
})

/** One random order over three calls: steps of start, end, hand-on, cancel and server end, then a last server end. */
const oneOrder = (next: (bound: number) => number) =>
  Effect.gen(function* () {
        const w = world()
        let current = yield* instance(w)
        yield* current.registry.start
        const handed = new Set<number>()
        const tracked = new Set<number>()
        for (let step = 0; step < 20; step++) {
          const index = next(3)
          const id = `h${index}`
          const pid = 5000 + index
          const command = `sleep ${index}`
          switch (next(6)) {
            case 0:
              yield* openRunning(w, current.registry, index)
              break
            case 1:
              yield* current.registry.seen(seen(`sh_${index}`, pid, command))
              break
            case 2:
              // The call ended: its shell with it.
              Option.map(Option.fromNullishOr(w.table.get(pid)), (process) => (process.alive = false))
              yield* current.registry.settle({ id, outcome: "succeeded", value: Option.none(), to: Option.none() })
              break
            case 3:
              if (Option.exists(Option.fromNullishOr(w.store.handles?.get(id)), (handle) => handle.phase._tag === "Open")) handed.add(pid)
              yield* current.registry.settle({ id, outcome: "started", value: Option.none(), to: Option.some(`sh_${index}`) })
              break
            case 4:
              yield* current.registry.cancel("ses_a", id)
              break
            default:
              yield* current.stop
              current = yield* instance(w)
              yield* current.registry.start
          }
          yield* TestClock.adjust(100)
          for (const handle of stored(w)) for (const process of handle.processes ?? []) tracked.add(process.pid)
        }
        yield* current.stop
        current = yield* instance(w)
        yield* current.registry.start
        yield* TestClock.adjust(GRACE_MS + 2_000)
        // No handle keeps a process record, and no pid a handle ever recorded still runs, unless its call handed it on.
        expect(stored(w).flatMap((handle) => handle.processes ?? [])).toEqual([])
        expect([...tracked].filter((pid) => w.table.get(pid)?.alive === true && !handed.has(pid))).toEqual([])
        yield* current.stop
  })
