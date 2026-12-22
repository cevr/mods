// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports; this file provides a stand-in Workers and starts no worker
// A cut cell's calls through the plugins, on the simulated host (spec "How a cell ends", rules 3 and 7; H1, H4, H10,
// H11; units.md §4 "Also add"): the kernel plugin beside the wakes plugin, whose registry (HANDLES) records each call
// a cut kept running and tells its end in one letter. The workers are a stand-in whose cell is cut as the test says:
// the real worker's cut is cut.test.ts's (acceptance) and mods/kernel/worker/workers.test.ts's.
//
// Counterexamples 1 (a handle settles while the next cell starts a new worker), 2 (a restart with calls kept: lost,
// told once), 7 (a kept call waits on a permission ask: answered, its letter follows), 17 (a cut Promise.all with one
// call done and two pending: two handles), 23 (a call that ends as its cell is cut: its handle has its value), 33
// (the owner declines: `declined`, no turn), 34 (the owner stops the session: cancelled and interrupted, no letter),
// and a reload of one location (its calls lost and told once, the other location's untouched). 35 (an automation's
// cell is never cut) is held where the host gives a call its automation: cmd/kernel/server.test.ts.
import { describe, expect } from "bun:test"
import { Clock, Deferred, Effect, Layer, Option, Schema, Stream } from "effect"
import { Plugin } from "@opencode/plugin/effect"
import { CACHE_LEDGER } from "@dotfiles/opencode-cache/request-log"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { type Answer, type CellResult, type Cut, type Detached, Workers } from "@dotfiles/opencode-kernel/service"
import { CallFailed } from "@dotfiles/opencode-kernel/tools"
import { make } from "./server.ts"
import type { Message } from "../../sim/host.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/cut"
const OTHER = "/scratch/cut-other"
const SECOND = 1_000
/** Each location's handle ids: one registry holds both. */
const prefixOf = (directory: string) => {
  if (directory === WORK) return "h_"
  return "o_"
}

/** One call a stand-in cut keeps running: its end is the test's to give, and a stop is counted. */
interface Kept {
  readonly name: string
  readonly end: Deferred.Deferred<Answer, CallFailed>
  stopped: number
}

/**
 * Workers whose cell `cut <n>` is cut at the waiting bound with `n` calls kept running (named in `kept`, each its
 * end the test's) and one that had finished; any other cell runs to its end. Every cut retires the worker.
 */
const cuttingWorkers = (kept: Array<Kept>, prefix: string) =>
  Layer.sync(Workers, () => {
    const alive = new Set<string>()
    let next = 0
    const ran = (display: string): CellResult => ({ ok: true, output: "", display, truncated: false, bindings: [], attached: [] })
    return Workers.of({
      alive: (session) => Effect.sync(() => alive.has(session)),
      start: (session) => Effect.sync(() => void alive.add(session)),
      evaluate: (session, cell) =>
        Effect.gen(function* () {
          const asked = Option.map(Option.fromNullishOr(/^cut (\d+)$/.exec(cell.source)), (match) => Number(match[1]))
          if (Option.isNone(asked)) return ran("ran")
          const count = asked.value
          const detached: Array<Detached> = []
          for (let index = 0; index < count; index++) {
            const call: Kept = { name: "webfetch", end: yield* Deferred.make<Answer, CallFailed>(), stopped: 0 }
            kept.push(call)
            next += 1
            detached.push({
              name: call.name,
              input: { n: index },
              handle: `${prefix}${next}`,
              startedAt: yield* Clock.currentTimeMillis,
              result: Deferred.await(call.end),
              interrupt: Effect.suspend(() => {
                call.stopped += 1
                return Deferred.interrupt(call.end)
              }).pipe(Effect.asVoid),
            })
          }
          alive.delete(session)
          const cut: Cut = {
            reason: "waiting",
            detached,
            interrupted: [],
            finished: [{ name: "read", input: {}, value: "text" }],
            started: [],
            calls: [{ name: "read", input: {}, state: "finished" }, ...detached.map((call) => ({ name: call.name, input: call.input, state: "pending" as const, handle: call.handle }))],
            maps: [],
            sleeps: 0,
          }
          return { ...ran(""), bindings: ["kept"], cut, snapshot: { bindings: [], omitted: [] } }
        }),
      snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
      restore: () => Effect.succeed([]),
      reopen: () => Effect.succeedNone,
      stop: (session) => Effect.sync(() => void alive.delete(session)),
    })
  })

const kernel = (kept: Array<Kept>, prefix: string) =>
  make(
    (ctx) =>
      Layer.mergeAll(
        cuttingWorkers(kept, prefix),
        OpenCodeSnapshots.layer(ctx.storage),
        OpenCodeSessions.fromContext(ctx),
        FileStoreFiles.layer,
        OpenCodeCellTimes.layer(ctx.storage),
        OpenCodeCellTimes.noticesFromContext(ctx),
      ),
    () => Stream.never,
  )

/** The model: `Run <code>` the conversation has not yet run is one kernel call of that code; once it has run, a line. */
const script: World.Script = (request) => {
  const asks = [...request.text.matchAll(/Run (cut \d+|plain)/g)].map((match) => match[1] ?? "plain")
  const ran = request.text.split("\ntool ").length - 1
  return Option.match(Option.liftPredicate(asks.at(-1) ?? "", () => request.kind === "primary" && ran < asks.length), {
    onNone: () => World.say("ok"),
    onSome: (code) => World.call(`call_${asks.length}`, "kernel", { code }),
  })
}

/** A world with the wakes and the kernel at `directories`, each kernel's kept calls in its own list. */
const worldOf = (directories: ReadonlyArray<string> = [WORK]) =>
  Effect.gen(function* () {
    const world = World.make({ seed: 1, script })
    const kept = new Map<string, Array<Kept>>()
    for (const directory of directories) {
      const mine: Array<Kept> = []
      kept.set(directory, mine)
      yield* world.load(Plugins.wake(world), { directory, options: { backstop: "off" } })
      yield* world.load(kernel(mine, prefixOf(directory)), { directory, options: { codeOnly: false } })
    }
    return { world, kept: (directory = WORK) => kept.get(directory) ?? [] }
  })

/** A turn of `session` that runs `code` in its kernel, to its end. */
const turn = (world: World.World, session: string, code: string) =>
  Effect.gen(function* () {
    yield* world.prompt(session, `Run ${code}`)
    yield* world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)
  })

/** What the kernel answered the session's last call. */
const answered = (world: World.World, session: string) =>
  world
    .context(session)
    .filter((message) => message.type === "tool")
    .map((message) => message.output)
    .join("\n")

/** The registry's letters in a session. */
const letters = (world: World.World, session: string) =>
  world.messages(session).filter((message): message is Extract<Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["source"] === "handles")

/** How many times the model was asked in the session (a turn that calls a tool asks twice). */
const turns = (world: World.World, session: string) => world.asked().filter((request) => request.sessionID === session && request.kind === "primary").length

const Reading = Schema.decodeUnknownSync(Handles.Reading)
/** A handle as the registry of `directory` (the location its session is in) reads it. */
const read = (world: World.World, session: string, id: string, directory = WORK) =>
  world.rpc(Handles.HANDLES, "get", { sessionID: session, id }, directory).pipe(Effect.map(Reading))

/** Lets a burst's window pass and the letter's turn end. */
const settleDown = (world: World.World, session: string) =>
  Effect.gen(function* () {
    yield* world.advance(3 * SECOND)
    yield* world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)
  })

describe("a cut cell's calls on the simulated host", () => {
  simulationTest(
    "17, 23 and 1: a cut Promise.all with one call done and two pending is two handles, each with its value, told once while the next cell runs: what settled before the turn in its first request",
    Effect.gen(function* () {
      const { world, kept } = yield* worldOf()
      const session = yield* world.session(WORK)
      yield* turn(world, session, "cut 2")
      const answer = answered(world, session)
      expect(answer).toContain("[still running, each a handle whose end wakes this session: webfetch → h_1, webfetch → h_2]")
      expect(answer).toContain("[finished before the cut: read]")
      expect((yield* read(world, session, "h_1")).state).toBe("open")
      const [first, second] = kept()
      // 23: one ends at once, as the cut is told; 1: the other ends while the next cell starts a new worker.
      yield* Deferred.succeed(first!.end, "page one")
      yield* world.prompt(session, "Run plain")
      yield* Deferred.succeed(second!.end, "page two")
      yield* world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)
      yield* settleDown(world, session)
      expect(letters(world, session).map((letter) => [...letter.text.matchAll(/^- (h_\d) call/gm)].map((match) => match[1]))).toEqual([["h_1"], ["h_2"]])
      expect(yield* read(world, session, "h_1")).toEqual({ state: "settled", disposition: "succeeded", value: "page one" })
      expect(yield* read(world, session, "h_2")).toEqual({ state: "settled", disposition: "succeeded", value: "page two" })
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "7 and 33: a kept call on a permission ask runs when the owner answers and its letter follows; one the owner declines is `declined`, with no turn",
    Effect.gen(function* () {
      const { world, kept } = yield* worldOf()
      const session = yield* world.session(WORK)
      yield* turn(world, session, "cut 2")
      const [answeredAsk, declinedAsk] = kept()
      // The requests of the cut's own turn: its call, then its answer.
      const asked = turns(world, session)
      // The owner declines the second ask: told as a notice, it starts no turn.
      yield* Deferred.fail(declinedAsk!.end, new CallFailed({ message: "The user rejected permission to use this specific tool call.", declined: true }))
      yield* settleDown(world, session)
      const before = turns(world, session)
      expect(yield* read(world, session, "h_2")).toMatchObject({ state: "settled", disposition: "declined" })
      expect(before).toBe(asked)
      // The batch's cap passes while the first still waits on the owner: one letter, naming the declined one and the
      // one still running; then no other wake while it runs (H12).
      yield* world.advance(Handles.CAP_MS)
      yield* settleDown(world, session)
      expect(turns(world, session)).toBe(before + 1)
      expect(letters(world, session)).toHaveLength(1)
      expect(letters(world, session)[0]?.text).toContain("1 handle settled: 0 succeeded, 0 failed, 1 declined; 1 still running after 10 min.")
      expect(letters(world, session)[0]?.text).toContain("- h_2 call")
      expect(letters(world, session)[0]?.text).toContain("still running after 10 min; read it with `await tools.handles.get(\"h_1\")`")
      // Hours later the owner answers the first: it runs, and its end wakes the session once more.
      yield* world.advance(3_600 * SECOND)
      expect(turns(world, session)).toBe(before + 1)
      yield* Deferred.succeed(answeredAsk!.end, "allowed")
      yield* settleDown(world, session)
      expect(turns(world, session)).toBe(before + 2)
      expect(letters(world, session)).toHaveLength(2)
      expect(letters(world, session).at(-1)?.text).toContain("1 handle settled")
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "34: the owner's stop of a session with calls kept cancels them and stops their work, and no letter follows",
    Effect.gen(function* () {
      const { world, kept } = yield* worldOf()
      const session = yield* world.session(WORK)
      yield* turn(world, session, "cut 2")
      const asked = turns(world, session)
      expect(yield* world.rpc(Handles.HANDLES, "stopped", { sessionID: session })).toEqual({ ids: ["h_1", "h_2"] })
      yield* world.until(() => kept().every((call) => call.stopped === 1), 10 * SECOND, 100)
      yield* settleDown(world, session)
      expect(letters(world, session)).toEqual([])
      expect(turns(world, session)).toBe(asked)
      expect((yield* read(world, session, "h_1")).state).toBe("cancelled")
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "law: each orchestrate role (implementor, verifier, worker) is offered the kernel, and its cut cell's call is a handle as a root's is",
    Effect.gen(function* () {
      const offered = new Map<string, ReadonlyArray<string>>()
      const world = World.make({
        seed: 1,
        start: Date.parse("2026-11-18T15:00:00Z"),
        script: (request) => {
          offered.set(request.sessionID, request.tools)
          return script(request)
        },
      })
      const kept: Array<Kept> = []
      yield* world.load(Plugins.orchestrate(), { directory: WORK, options: { now: "2026-11-18T15:00:00Z" } })
      yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
      yield* world.load(kernel(kept, prefixOf(WORK)), { directory: WORK, options: { codeOnly: false } })
      const root = yield* world.session(WORK)
      const seen: Array<readonly [string, boolean, string]> = []
      for (const agent of ["implementor", "verifier", "worker"]) {
        const child = yield* world.session(WORK, { parentID: root, title: `${agent} probe`, agent })
        yield* turn(world, child, "cut 1")
        const answer = answered(world, child)
        seen.push([agent, offered.get(child)?.includes("kernel") === true, /still running, each a handle whose end wakes this session: webfetch → h_\d+/.exec(answer)?.[0] ?? answer])
      }
      expect(seen).toEqual(
        ["implementor", "verifier", "worker"].map((agent, index) => [agent, true, `still running, each a handle whose end wakes this session: webfetch → h_${index + 1}`] as const),
      )
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "2 and a reload of one location: its kept calls are lost and told once, never run again; the other location's run on and are told their value",
    Effect.gen(function* () {
      const { world, kept } = yield* worldOf([WORK, OTHER])
      const here = yield* world.session(WORK)
      const there = yield* world.session(OTHER)
      yield* turn(world, here, "cut 1")
      yield* turn(world, there, "cut 1")
      yield* world.reload(WORK)
      yield* settleDown(world, here)
      expect(letters(world, here)).toHaveLength(1)
      expect(letters(world, here)[0]?.text).toContain("lost")
      expect(kept(WORK)[0]?.stopped ?? 0).toBeLessThanOrEqual(1)
      // The other location's call is untouched: still open, and its end is told with its value.
      expect((yield* read(world, there, "o_1", OTHER)).state).toBe("open")
      yield* Deferred.succeed(kept(OTHER)[0]!.end, "there")
      yield* settleDown(world, there)
      expect(yield* read(world, there, "o_1", OTHER)).toEqual({ state: "settled", disposition: "succeeded", value: "there" })
      // A restart of the server with no call kept tells nothing again.
      yield* world.restart
      yield* settleDown(world, here)
      expect(letters(world, here)).toHaveLength(1)
    }),
    simulationBudget(60_000),
  )
})

const MINUTE = 60 * SECOND
const decodeAsk = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String }))

/**
 * The cache mod's clock stood in (its `clock` RPC and `sent` event, cmd/cache/server.test.ts holds the real one's):
 * each primary request of a session, seen in its `context` hook, writes a cache of `ttlMs`.
 */
const cacheClock = (ttlMs: number, clocks: Map<string, { readonly at: number; readonly ttlMs: number }>) =>
  Plugin.define({
    id: "sim-cache-clock",
    effect: (ctx) =>
      Effect.gen(function* () {
        const registered = yield* ctx.rpc
          .register(CACHE_LEDGER, {
            steps: () => Effect.succeed({ steps: [] }),
            clock: (input) =>
              Effect.sync(() =>
                Option.getOrElse(Option.flatMap(decodeAsk(input), ({ sessionID }) => Option.fromUndefinedOr(clocks.get(sessionID))), () => ({})),
              ),
          })
          .pipe(Effect.orDie)
        yield* ctx.session.hook("context", (event) =>
          Effect.gen(function* () {
            const clock = { at: yield* Clock.currentTimeMillis, ttlMs }
            clocks.set(event.sessionID, clock)
            yield* registered.events.emit("sent", { sessionID: event.sessionID, ...clock }).pipe(Effect.ignore)
          }),
        )
      }),
  })

/** A world with the cache clock (`ttlMs`), the wakes and the kernel at WORK. */
const clockedWorld = (ttlMs: number) =>
  Effect.gen(function* () {
    const world = World.make({ seed: 1, script })
    const kept: Array<Kept> = []
    const clocks = new Map<string, { readonly at: number; readonly ttlMs: number }>()
    yield* world.load(cacheClock(ttlMs, clocks), { directory: WORK })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(kernel(kept, prefixOf(WORK)), { directory: WORK, options: { codeOnly: false } })
    /** Advances the clock to `ms` after the session's newest request, and lets any turn it started end. */
    const since = (session: string, ms: number) =>
      Effect.gen(function* () {
        const at = Option.getOrElse(Option.map(Option.fromUndefinedOr(clocks.get(session)), (clock) => clock.at), () => world.now())
        yield* pass(world, session, Math.max(0, at + ms - world.now()))
      })
    return { world, kept, since }
  })

/** The status wakes the session got: each one's text. */
const statuses = (world: World.World, session: string) =>
  world
    .messages(session)
    .flatMap((message) => Option.toArray(Option.liftPredicate(message, (each): each is Extract<Message, { readonly type: "synthetic" }> => each.type === "synthetic")))
    .map((message) => message.text)
    .filter((text) => text.startsWith("[status:"))

/** Advances the world's clock by `ms` and lets any turn it started end. */
const pass = (world: World.World, session: string, ms: number) =>
  Effect.gen(function* () {
    yield* world.advance(ms)
    yield* world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)
  })

describe("the status that keeps a session's cache, with no side request", () => {
  simulationTest(
    "law 1: an idle session whose kept call runs gets one status of it before its cache lapses: at 270 s on a five-minute cache",
    Effect.gen(function* () {
      const { world, since } = yield* clockedWorld(5 * MINUTE)
      const session = yield* world.session(WORK)
      yield* turn(world, session, "cut 1")
      yield* since(session, 269 * SECOND)
      const before = statuses(world, session)
      yield* since(session, 270 * SECOND)
      expect([before, statuses(world, session)]).toEqual([
        [],
        [`[status: these still run. Nothing is asked of you but to go on waiting: answer in a word and end your turn; each one's end wakes this session.]\n- webfetch → h_1 · running 4m 30s`],
      ])
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "law 1: a root on an hour's cache gets its status 55 minutes after its last request, also when that request was its batch's cap letter",
    Effect.gen(function* () {
      const { world, since } = yield* clockedWorld(60 * MINUTE)
      const session = yield* world.session(WORK)
      yield* turn(world, session, "cut 1")
      // Its kept call still runs at the batch's cap (H12): the cap letter wakes the session, a request of its own.
      yield* since(session, Handles.CAP_MS + 5 * SECOND)
      expect(letters(world, session)).toHaveLength(1)
      expect(statuses(world, session)).toEqual([])
      // The status counts from that request, and the call runs on (two hours in all).
      yield* since(session, 54 * MINUTE)
      const before = statuses(world, session).length
      yield* since(session, 55 * MINUTE)
      expect([before, statuses(world, session).length]).toEqual([0, 1])
      yield* since(session, 50 * MINUTE)
      expect(letters(world, session)).toHaveLength(1)
    }),
    simulationBudget(60_000),
  )

  simulationTest(
    "law 2: nothing is sent while nothing runs, and the session's own request restarts the clock",
    Effect.gen(function* () {
      const { world, kept, since } = yield* clockedWorld(5 * MINUTE)
      const idle = yield* world.session(WORK)
      yield* turn(world, idle, "plain")
      yield* pass(world, idle, 10 * MINUTE)
      const busy = yield* world.session(WORK)
      yield* turn(world, busy, "cut 1")
      yield* since(busy, 200 * SECOND)
      // The session's own request at 200 s: its status is due 270 s after it, not 270 s after the cut.
      yield* turn(world, busy, "plain")
      yield* since(busy, 269 * SECOND)
      const before = statuses(world, busy).length
      yield* since(busy, 270 * SECOND)
      // Its call ends: nothing runs, so the next lapse sends nothing.
      yield* Deferred.succeed(kept[0]!.end, "done")
      yield* settleDown(world, busy)
      const ended = statuses(world, busy).length
      yield* pass(world, busy, 10 * MINUTE)
      expect([statuses(world, idle).length, before, ended, statuses(world, busy).length]).toEqual([0, 0, 1, 1])
    }),
    simulationBudget(60_000),
  )
})
