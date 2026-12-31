// The fixture boot: the fork's real TUI (`createAppFixture`, from the fork's own
// test folder) in this process, with our TUI plugins loaded by path through the
// host's own loader, on Bun's fake timers, in front of the server double
// (server.ts). This is the one file of sim-tui/ that touches real time.
//
// - One app per test file, booted once (`boot`) and reported on its own line
//   with its wall and CPU time; a seed gets a fresh double and a fresh session
//   the app navigates to (`seed`), with ids drawn from the seed. The file's last
//   test (`shutdown`) reports its seeds' wall and CPU time on a line of its own.
// - Time: Bun's fake timers hold the host's timers and its clock (`setTimeout`,
//   `setInterval`, `Date.now`, `performance.now`); our plugins read the TUI
//   clock (decider/tui-clock.ts), which the harness fills with the same virtual
//   clock and records. A seed starts at `EPOCH`; on its end the fake clock is
//   set back to where the seed runner left it plus the seed's real duration, so
//   the runner (sim/seed.ts, which reads the clock through Effect's Clock)
//   measures wall time, not virtual time. Wall time is read from a file's
//   modification time, which no fake timer reaches.
// - `settle` waits on events, never on time: no request in flight, every
//   queued event sent and the client given turns to read it, and two renders
//   in a row equal. It counts passes, and fails naming what never came to rest:
//   everything it waits on is in this process, so its passes hold on any host.
// - What waits on real I/O (the boot's plugins, the host's own loader reading
//   them; the close's server and folders) waits in wall time (`within`), never
//   in a count of passes: on a loaded host a plugin's import outlasted 10 000
//   passes and the boot said the route plugin never loaded.
// - The boot's CPU time is judged only on a settled host (sim/seed.ts
//   `cpuVerdict`); past its limit on a loaded one it is reported, not judged.
//   The host's load is the 1-minute average or the cores busy through the boot,
//   the higher (`loadThrough`): the average lags a suite that just started.
// Warm the root Effect test adapter before the fork TUI locks its plugin runtime to its own Effect copy.
import "effect-bun-test"
import "@opentui/solid/preload"
// Before the fork's preload: it reads whether the scratch home was given (scratch-home.ts).
import * as ScratchHome from "./scratch-home.ts"
import "@opencode-tui/test/preload.ts"
import { jest } from "bun:test"
import { cpus } from "node:os"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Clock, Config, ConfigProvider, Console, Data, Effect, Fiber, FileSystem, Option, Path, Scheduler, Schema } from "effect"
import { createAppFixture } from "@opencode-tui/test/fixture/app.ts"
import { createEventStream, createFetch } from "@opencode-tui/test/fixture/tui-client.ts"
import * as TuiClock from "../decider/tui-clock.ts"
import * as TuiDirs from "../decider/tui-dirs.ts"
import { Identifier } from "@opencode/schema/identifier"
import { createTestRenderer, MockTreeSitterClient, type TestRendererSetup } from "@opentui/core/testing"
import { effectTest } from "./effect-test.ts"
import * as Server from "./server.ts"
import { simulationRunner, type Seeded as SeedSeeded, SEEDS as SeedSEEDS, type HostLoad as SeedHostLoad, cpuVerdict as SeedCpuVerdict, unjudgedLine as SeedUnjudgedLine, hostLoad as seedHostLoad } from "../sim/seed.ts"
import { wallTime } from "../sim/wall-clock.ts"
import { router } from "./route/registry.ts"
import { globalSlot } from "../tests/global-slot.ts"
import { hangGuard } from "../tests/hang-guard.ts"

/** Where every seed's virtual clock starts: 2026-11-04 15:00 UTC, a Wednesday afternoon. */
export const EPOCH = 1_793_804_400_000
/**
 * The name of each TUI file's first test, which boots its app: the boot line and its limit are
 * that test's, so the seeds' budget holds only the seeds (a seeded test run alone boots lazily).
 */
export const BOOT_TEST = "sim-tui: the fork's TUI boots with the file's plugins"
/** The name of each TUI file's last test, which closes its app, reports its seeds and gives the process its real timers back. */
export const CLOSE_TEST = "sim-tui: the app closes and the process gets its real clock back"
/** The boot test's own timeout: a first boot on a loaded host outlasts bun's 5 s default; the boot line holds its limit. */
export const BOOT_TIMEOUT_MS = 120_000
/** The last test closes the app; its finalizers run in no virtual time. */
const CLOSE_TIMEOUT_MS = 30_000
/**
 * The wall time a boot waits for the TUI to say it is ready and every plugin to load (`within`): three quarters of
 * the boot test's timeout, so the boot fails naming what never loaded before bun's timeout cuts it unnamed.
 */
export const LOAD_DEADLINE_MS = (BOOT_TIMEOUT_MS * 3) / 4
/** The wall time a close waits for the app to shut down, its virtual time moved (`close`): two thirds of the close test's timeout. */
const CLOSE_DEADLINE_MS = (CLOSE_TIMEOUT_MS * 2) / 3

/**
 * A simulated TUI file's runner: sim/seed.ts's, on the file's first `count` seeds. A file whose
 * 20 seeds do not fit the runner's 5 s budget on a loaded host takes the largest count that does
 * (each file's count is in its header); a fixed seed past it passes without running. A seed past the
 * fixed ones (a swarm's, or one `sim/seeds.json` replays) always runs.
 */
export const runner = (file: string, count: number) => {
  const { seeded } = simulationRunner(file)
  return {
    seeded: <E>(name: string, body: (run: SeedSeeded) => Effect.Effect<void, E>) =>
      seeded(name, (run) => Effect.when(Effect.suspend(() => body(run)), Effect.sync(() => run.seed <= count || run.seed > SeedSEEDS)).pipe(Effect.asVoid)),
  }
}
/**
 * The CPU time a file's first boot may take, judged as `sim/seed.ts` judges a file's seeds: on a
 * settled host only (`cpuVerdict`), since on a loaded one the same boot takes more CPU (2.7-3.0 s at
 * load 8 on 12 cores, 3.4-3.8 s at load 12-55). The wall time is reported beside it, never judged.
 */
export const BOOT_LIMIT_MS = 4_000
/** Render passes `settle` may take before it says what never came to rest. */
const PASSES = 400
/** The step `advance` moves time by between settles of I/O. */
const STEP_MS = 100
/** `until`'s step: the real scenarios poll their screen every 100 ms. */
const POLL_MS = 100
/** How long `until` waits by default: the real scenarios' 150 polls of 100 ms. */
const UNTIL_MS = 15_000
/** Time a seed spends back on the lobby before it starts: the timers the seed before left (a refetch, a retry, a 5 s toast) all fire. */
const LOBBY_MS = 6_000
/** The virtual time no seed reaches, and the shortest timer the harness never lets fire (`capped`). */
const LONG_MS = 60_000
/**
 * The real server's event-stream heartbeat (the fork's packages/server/src/handlers/event.ts): a
 * comment every 15 s, so the client's 45 s idle watchdog never drops a quiet stream. One app lives
 * through many seeds, so the fake time it sees adds up past 45 s within a process.
 */
const HEARTBEAT_MS = 15_000
const HEARTBEAT = ": heartbeat\n\n"

export class SimTuiError extends Data.TaggedError("SimTuiError")<{ readonly message: string }> {}
const fail = (message: string) => Effect.fail(new SimTuiError({ message }))

export interface Span {
  readonly text: string
  readonly fg: string
  readonly bg: string
  readonly attributes: number
}
export interface Frame {
  readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<Span> }>
}
/** A frame's text as the scenarios write it: each line's spans joined, trailing spaces cut. */
export const textOf = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd())

export interface TraceEntry {
  readonly at: number
  readonly kind: "frame" | "request" | "key" | "timer"
  readonly value: string
}

/**
 * More of the TUI config: `session.verbosity`, the session tabs (off unless a file turns them on), animations (off
 * unless a file turns them on), and the TUI's experiments (`experimental.compaction_fold`).
 */
export interface TuiConfig {
  readonly animations?: boolean
  readonly experimental?: Readonly<Record<string, boolean>>
  readonly session?: { readonly verbosity: "low" | "medium" | "high" }
  readonly tabs?: { readonly mode?: "auto" | "on" | "off"; readonly scope?: "global" | "cwd" | "window" }
}

export interface BootOptions {
  /** The test file, as `bun test` names it from opencode/. */
  readonly file: string
  /** Our plugins, relative to opencode/, as `bun run daily` names them in the TUI config. */
  readonly plugins: ReadonlyArray<string>
  readonly width: number
  readonly height: number
  readonly config?: TuiConfig
  /**
   * The session tabs another TUI on the machine left in the state dir they share when this one
   * boots (`test/tui/tabs.json`, in its global set and this directory's).
   */
  readonly otherTabs?: ReadonlyArray<SharedTab>
}

/** A session tab as the TUI's shared tab file holds it. */
export interface SharedTab {
  readonly sessionID: string
  readonly title: string
}

const TabSet = Schema.Struct({ tabs: Schema.Array(Schema.Struct({ sessionID: Schema.String, title: Schema.String })), unread: Schema.Struct({}) })
/** The TUI's shared tab file: one set for every directory, and one per directory. */
const TabsFile = Schema.fromJsonString(Schema.Struct({ global: TabSet, cwd: Schema.Record(Schema.String, TabSet) }))

type Fixture = Awaited<ReturnType<typeof createAppFixture>>

interface Booted {
  readonly fixture: Fixture
  /**
   * The event stream the sim serves: its own, made before the fixture is, because a fork whose fixture
   * waits for the app's first frame asks the sim for state while that call is still running.
   */
  readonly events: ReturnType<typeof createEventStream>
  readonly options: BootOptions
  current: Server.Double
  /** The session the app booted on, served by the lobby double: where every seed starts from. */
  readonly lobby: { readonly server: Server.Double; readonly sessionID: string }
  trace: Array<TraceEntry>
  /** The seeds' wall and CPU milliseconds, summed, and how many ran. */
  readonly spent: { wall: number; cpu: number; seeds: number }
}

/** What the harness holds for the process: the app, the fixture's routes, the held randomness, the client's open requests, the frame it rested on. */
interface Harness {
  booted: Option.Option<Booted>
  local: Option.Option<(request: Request) => Promise<Response>>
  draw: Server.Draw
  run: number
  open: number
  ended: boolean
  frame: Frame
  key: string
  /** Every frame drawn while a seed records (`Tui.record`), as text, each one once. */
  recorded: Option.Option<Array<ReadonlyArray<string>>>
  /** The file's host dirs (`hold`), made when its app starts and removed by the file's last test (`shutdown`, `dropHost`) or the next start. */
  host: Option.Option<string>
  /**
   * The client's event streams (`stream`): how many it opened and dropped since its app started, why the client dropped
   * each (its abort's reason, at the virtual time it fell), and the open ones the heartbeat reaches.
   */
  streams: { opened: number; dropped: number; readonly reasons: Array<string>; readonly live: Set<ReadableStreamDefaultController<Uint8Array>> }
  release: () => void
}
const harness: Harness = {
  booted: Option.none(),
  local: Option.none(),
  draw: () => 0,
  run: 0,
  open: 0,
  ended: false,
  frame: { lines: [] },
  key: "",
  recorded: Option.none(),
  host: Option.none(),
  streams: { opened: 0, dropped: 0, reasons: [], live: new Set() },
  release: () => {},
}

/** The wall clock under fake timers: the modification time of a file written in a folder made for the read and removed with it. */
const realNow = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const now = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "sim-tui-clock-" }), "now")
  yield* fs.writeFileString(now, "")
  const info = yield* fs.stat(now)
  return Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() })
}).pipe(Effect.scoped)

/** Removes the file's host dirs, once its app has closed or its start failed; none made is fine. */
const dropHost = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const made = harness.host
  harness.host = Option.none()
  if (Option.isSome(made)) yield* fs.remove(made.value, { recursive: true, force: true })
})

/** The process's CPU time so far, in milliseconds. */
const cpuNow = () => {
  const usage = process.cpuUsage()
  return (usage.user + usage.system) / 1_000
}

/** The host as a boot reads it, at its start and its end: its load, and the time its cores have spent busy and in all, summed, in milliseconds. */
export interface HostRead extends SeedHostLoad {
  readonly busyMs: number
  readonly totalMs: number
}

/** This host now. */
const hostRead: Effect.Effect<HostRead> = Effect.gen(function* () {
  const load = yield* seedHostLoad
  const times = cpus().map((core) => core.times)
  const totalMs = times.reduce((sum, each) => sum + each.user + each.nice + each.sys + each.irq + each.idle, 0)
  return { ...load, busyMs: totalMs - times.reduce((sum, each) => sum + each.idle, 0), totalMs }
})

/** The cores of the host that were busy from `before` to `after`. */
const busyCores = (before: HostRead, after: HostRead) => (after.cores * (after.busyMs - before.busyMs)) / Math.max(1, after.totalMs - before.totalMs)

/**
 * The host's load through a boot: the highest of the 1-minute average at each end and the cores busy between them. The
 * average alone called a host settled whose cores were all taken: it closes a twelfth of the gap in 5 s, so a boot of
 * 2 s beside a suite that had just started took 4.2-4.5 s of CPU at load 8.0-8.5 on 12 cores (2.9 s alone).
 */
const loadThrough = (before: HostRead, after: HostRead): SeedHostLoad => ({ load: Math.max(before.load, after.load, busyCores(before, after)), cores: after.cores })

/** Something a wait waits on (`within`): what its failure says when it is not done, and whether it is. */
export interface Waited {
  readonly what: string
  readonly done: () => boolean
}

/**
 * Runs `step` until every one of `awaited` is done, or until `deadlineMs` of wall time has passed (`wallTime`: a
 * child's sleep, which bun's fake timers cannot move), and answers the passes it ran; past the deadline it fails
 * naming the first not done, the wall time it waited and its passes. For a wait on real I/O: a count of passes
 * alone gave up however long each real turn took, and a loaded host's import of a plugin outlasted 10 000 of them.
 */
export const within = <E, R>(awaited: ReadonlyArray<Waited>, step: Effect.Effect<void, E, R>, deadlineMs: number, deadline = wallTime) =>
  Effect.gen(function* () {
    const box = { over: false }
    const passes = { run: 0 }
    const all = () => awaited.every((each) => each.done())
    const timer = yield* Effect.forkChild(Effect.andThen(deadline(deadlineMs), Effect.sync(() => (box.over = true))))
    const run = Effect.gen(function* () {
      for (; !all() && !box.over; passes.run++) yield* step
    })
    yield* Effect.ensuring(run, Fiber.interrupt(timer))
    const missing = awaited.find((each) => !each.done())
    if (missing) return yield* fail(`${missing.what} within ${deadlineMs} ms of wall time (${passes.run} passes)`)
    return passes.run
  })

/** The virtual clock our plugins read (decider/tui-clock.ts), on the fake timers, each timer it sets recorded. */
const simClock = (record: (entry: TraceEntry) => void, began: () => number): TuiClock.Clock => ({
  now: TuiClock.system.now,
  once: (ms, run) => {
    record({ at: TuiClock.system.now() - began(), kind: "timer", value: `once ${ms}` })
    return TuiClock.system.once(ms, run)
  },
  every: (ms, run) => {
    record({ at: TuiClock.system.now() - began(), kind: "timer", value: `every ${ms}` })
    return TuiClock.system.every(ms, run)
  },
})

/** The DevTools bar's UI status glyph: it reads the host's real event-loop delay, so a frame carries it at rest. */
const STATUS = /^[○●⦿]$/
const UI_LABEL = " UI"
const JOINED = /^[○●⦿] UI$/
const held = (spans: ReadonlyArray<Span>): ReadonlyArray<Span> =>
  spans.map((span, index) => {
    const next = spans[index + 1]
    // One span when the glyph and the label share a style, two when they do not.
    if (JOINED.test(span.text)) return { ...span, text: `○${UI_LABEL}`, fg: "status" }
    if (STATUS.test(span.text) && next?.text === UI_LABEL) return { ...span, text: "○", fg: "status" }
    if (span.text === UI_LABEL && STATUS.test(spans[index - 1]?.text ?? "")) return { ...span, fg: "status" }
    return span
  })

const capture = (fixture: Fixture): Frame => ({
  lines: fixture.captureSpans().lines.map((line) => ({
    spans: held(line.spans.map((span) => ({ text: span.text, fg: String(span.fg), bg: String(span.bg), attributes: span.attributes }))),
  })),
})
const styleKey = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => `${span.text}\u0000${span.fg}\u0000${span.bg}\u0000${span.attributes}`).join("\u0001")).join("\n")

const lobbyModel: Server.Model = () => []

/** The TUI's syntax highlighter (see `hold`), the process-wide singleton OpenTUI keeps under this key. */
const SINGLETONS = Symbol.for("@opentui/core/singleton")
/** OpenTUI's singletons, as far as the harness reads them. */
interface Bag {
  "tree-sitter-client"?: MockTreeSitterClient
}

/** Whether the client still waits on an answer the double will give without time moving. */
const waiting = (app: Booted) => {
  const ended = harness.ended
  harness.ended = false
  return ended || harness.open - app.current.parked() > 0 || app.current.busy()
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * The client's event stream as the harness serves it: the fixture's stream, byte for byte, which the
 * heartbeat (`hold`) also writes to, counted when the client opens it and when it drops it (aborts
 * its request), so `settle` fails on a reconnect no seed asked for.
 */
const stream = (request: Request, response: Response) =>
  Option.match(Option.fromNullOr(response.body), { onNone: () => response, onSome: (body) => relay(request, response, body) })

const relay = (request: Request, response: Response, body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader()
  const streams = harness.streams
  streams.opened += 1
  const live = { controller: Option.none<ReadableStreamDefaultController<Uint8Array>>() }
  const forget = () => Option.map(live.controller, (controller) => streams.live.delete(controller))
  request.signal.addEventListener(
    "abort",
    () => {
      streams.dropped += 1
      // Why: `Error: Event stream stalled` is the client's idle watchdog; a bare AbortError its own close of a stream
      // that ended or threw (an event it could not read).
      streams.reasons.push(`${String(request.signal.reason)} at +${TuiClock.system.now() - EPOCH} ms`)
      forget()
    },
    { once: true },
  )
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        live.controller = Option.some(controller)
        streams.live.add(controller)
      },
      pull: (controller) =>
        reader.read().then((next) => {
          if (!next.done) return controller.enqueue(next.value)
          forget()
          controller.close()
        }),
      cancel: (reason) => {
        forget()
        return reader.cancel(reason)
      },
    }),
    response,
  )
}

/**
 * The sim's route to the TUI's client, the same table the fixture's `Bun.serve` runs: the double's answer
 * first, the fork fixture's own defaults where it answers none (`server.ts` `FIXTURE_ROUTES`), and a named
 * failure for a path neither answers (`tui-client.ts`: `unexpected request: <path>`), never a blanket 200.
 */
export const routeOf = (handler: Server.Handler, events: ReturnType<typeof createEventStream> = createEventStream()) =>
  createFetch((url, request) => handler(url, request).then(Option.getOrUndefined), events).fetch

/**
 * The TUI's client reaches the fixture's server in this process, not over a socket: a request to
 * a loopback host goes straight to the fixture's routes (`createFetch`, the same handler its
 * `Bun.serve` runs), so an answer and an event reach the client in turns of this process, never
 * after real I/O time. Any other host is refused: the TUI under test talks to its server alone.
 */
const routed = (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  const local = harness.local.pipe(Option.filter(() => LOOPBACK.has(url.hostname)))
  if (Option.isNone(local)) return Effect.runPromise(Effect.succeed(new Response(`sim-tui serves loopback only, not ${url.host}`, { status: 502 })))
  // The event stream stays open for the app's life; every other answer is read whole here, so a
  // settle waits on it from the call to the last byte, and one pass more for the client to take it.
  if (url.pathname === "/api/event") return Effect.runPromise(Effect.promise(() => local.value(request)).pipe(Effect.map((response) => stream(request, response))))
  harness.open += 1
  return Effect.runPromise(
    Effect.promise(() => local.value(request)).pipe(
      Effect.flatMap((response) => Effect.promise(() => response.arrayBuffer()).pipe(Effect.map((body) => new Response(body, response)))),
      Effect.ensuring(
        Effect.sync(() => {
          harness.open -= 1
          harness.ended = true
        }),
      ),
    ),
  )
}

/** Held randomness: the fork's ids (client and double alike) draw their random part from the seed. */
const fill = <T extends Parameters<Crypto["getRandomValues"]>[0]>(array: T): T => {
  if (!array) return array
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  for (let index = 0; index < bytes.length; index++) bytes[index] = harness.draw(256)
  // A later run of the same seed in one app changes only the last character of each id: new ids, in the same order.
  const last = bytes.length - 1
  if (harness.run > 0 && last >= 0) bytes[last] = ((bytes[last] ?? 0) + harness.run) % 256
  return array
}

/**
 * Puts `next` in `owner[key]` and returns what puts the one before back: how the harness swaps the
 * two process globals the fork's TUI reads with no seam of its own (`fetch`, `crypto.getRandomValues`).
 */
const swap = <A>(get: () => A, set: (value: A) => void, make: (before: A) => A) => {
  const before = get()
  set(make(before))
  return () => {
    set(before)
  }
}

const replace = <O, K extends keyof O>(owner: O, key: K, next: O[K]) =>
  swap(() => owner[key], (value) => { owner[key] = value }, () => next)

/** Past every seed and every lobby a process runs: where a timer the harness never lets fire is set. */
const NEVER_MS = 2 ** 31 - 1

/**
 * The fake `setTimeout`, with every timer of a minute or more set where it never fires: the client
 * store's backstop recheck of running sessions (once a minute) would land at another moment of
 * each seed, as one app lives through many, and no seed runs that long (`seed` fails one that does).
 */
const capped = (fake: typeof setTimeout): typeof setTimeout =>
  Object.assign((handler: TimerHandler, timeout = 0, ...rest: Array<unknown>) => {
    if (timeout >= LONG_MS) return fake(handler, NEVER_MS, ...rest)
    return fake(handler, timeout, ...rest)
  }, fake)

/**
 * What the harness holds while an app runs, taken once and given back by `release`: the fake
 * timers, the TUI clock, the in-process fetch, the held randomness and the highlighter.
 *
 * - The event stream's heartbeat (`HEARTBEAT_MS`), on the fake timers, which the real server sends
 *   and the double does not: without it the client's 45 s idle watchdog drops the stream mid-file.
 *
 * - The host's dirs our plugins read (decider/tui-dirs.ts): HOME and the XDG base dirs, all under
 *   `host`, the file's own scratch, so no frame shows this machine's files (its daily's upstream reading).
 *
 * - OpenTUI's tree-sitter client answers from a worker thread in real time, so a frame would hang
 *   on the worker's speed: OpenTUI's own mock takes its place, every highlight answering empty.
 */
const hold = (clock: TuiClock.Clock, host: string) => {
  const singletons = globalSlot<Bag>(SINGLETONS)
  const bag = Option.getOrElse(singletons.get(), (): Bag => ({}))
  singletons.set(bag)
  if (!(bag["tree-sitter-client"] instanceof MockTreeSitterClient)) {
    const mock = new MockTreeSitterClient({ autoResolveTimeout: 0 })
    mock.setMockResult({ highlights: [] })
    bag["tree-sitter-client"] = mock
  }
  jest.useFakeTimers()
  // On the fake timers, as the real server's heartbeat runs on its clock: every open stream, written to as one.
  // The system clock's timer, not the TUI clock's (`simClock`), so no trace records it.
  const unbeat = TuiClock.system.every(HEARTBEAT_MS, () => {
    for (const controller of harness.streams.live) controller.enqueue(new TextEncoder().encode(HEARTBEAT))
  })
  const untimed = swap(() => globalThis.setTimeout, (value) => { globalThis.setTimeout = value }, capped)
  const unclock = TuiClock.install(clock)
  const undirs = TuiDirs.install(ConfigProvider.fromEnv({ env: hostEnv(host) }))
  const unfetch = swap(() => globalThis.fetch, (value) => { globalThis.fetch = value }, () => Object.assign(routed, { preconnect: () => {} }))
  const unrandom = replace(crypto, "getRandomValues", fill)
  harness.release = () => {
    unrandom()
    unfetch()
    harness.local = Option.none()
    untimed()
    unbeat()
    unclock()
    undirs()
    jest.useRealTimers()
    harness.release = () => {}
  }
}

/** The env our plugins read their host dirs from (decider/tui-dirs.ts): every dir under `host`. */
export const hostEnv = (host: string) => ({
  HOME: `${host}/home`,
  XDG_STATE_HOME: `${host}/state`,
  XDG_DATA_HOME: `${host}/data`,
  XDG_CONFIG_HOME: `${host}/config`,
  XDG_CACHE_HOME: `${host}/cache`,
})

/** The theme document the real drive installs, read from themes/prime.json. */
const Theme = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/** Adds `frame` to a recording unless it is the frame drawn just before it. */
const keep = (frames: Array<ReadonlyArray<string>>, frame: ReadonlyArray<string>) => {
  if (frames.at(-1)?.join("\n") !== frame.join("\n")) frames.push(frame)
}

/** The platform's own macrotask queue, outside the fake timers (sim/runtime.ts's turn). */
const platform = new Scheduler.MixedScheduler().makeDispatcher()

/** One turn of the JS event loop: the fixture's own start (its imports, its folders, its server) and the app both need one. */
const eventLoopTurn = Effect.callback<void>((resume) => platform.scheduleTask(() => resume(Effect.void), 0))

/**
 * One pass of the fixture's own start: the fake clock's due timers, a frame drawn by hand, then a real turn. A fork
 * whose `createAppFixture` ends at the app's first frame (packages/tui/test/fixture/app.ts awaits `ready.promise`)
 * draws that frame on its own tests' real timers; here the clock is the sim's, so the sim draws it.
 */
const startupPass = (setup: TestRendererSetup) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    jest.advanceTimersByTime(0)
    jest.setSystemTime(at)
    yield* Effect.promise(() => setup.renderOnce())
    yield* eventLoopTurn
  })

/** One pass: the due timers (on a settle's first pass), the double's queued events, a real turn for I/O, one render. */
const pump = (app: Booted, render: boolean, timers: boolean) =>
  Effect.gen(function* () {
    // Bun runs a zero-delay timer 1 ms on, and its advance of 0 moves both clocks 1 ms: so a settle
    // runs the due timers on its first pass only, and the wall reading is put back, so neither
    // clock depends on how many passes a settle took.
    if (timers) {
      const at = yield* Clock.currentTimeMillis
      jest.advanceTimersByTime(0)
      jest.setSystemTime(at)
    }
    for (const event of app.current.take()) {
      app.events.emit(event)
      // The event crosses the stream to the client in turns of its own: the settle gives it a pass more.
      harness.ended = true
    }
    yield* Effect.yieldNow
    if (render) yield* Effect.promise(() => app.fixture.renderOnce())
    if (render) Option.map(harness.recorded, (frames) => keep(frames, textOf(capture(app.fixture))))
  })

/** Comes to rest: the double owes nothing, the client waits on nothing, and two renders in a row are equal. */
const settleOn = (app: Booted) =>
  Effect.gen(function* () {
    const last = { key: "", same: 0 }
    for (let pass = 0; pass < PASSES; pass++) {
      yield* pump(app, true, pass === 0)
      const unserved = app.current.unserved()
      if (unserved.length > 0) return yield* fail(`the TUI asked the double for what it does not serve: ${unserved.join(", ")}`)
      const broken = app.current.broken()
      if (broken.length > 0) return yield* fail(`the double sent what the fork's schemas refuse: ${broken.join("; ")}`)
      const { opened, dropped, reasons } = harness.streams
      if (dropped > 0 || opened > 1)
        return yield* fail(`the client's event stream dropped and reconnected, which no seed asked for (opened ${opened}, dropped ${dropped} since the app started: ${reasons.join("; ")})`)
      harness.frame = capture(app.fixture)
      harness.key = styleKey(harness.frame)
      const busy = waiting(app)
      last.same = Number(!busy && harness.key === last.key) * (last.same + 1)
      last.key = harness.key
      if (last.same >= 1) return
    }
    return yield* fail(`never came to rest after ${PASSES} passes: ${app.current.owed()}`)
  })

/** Moves virtual time by `ms`, letting I/O finish between steps, then settles. */
const advanceOn = (app: Booted, ms: number) =>
  Effect.gen(function* () {
    for (let left = ms; left > 0; left -= STEP_MS) {
      jest.advanceTimersByTime(Math.min(STEP_MS, left))
      for (let pass = 0; pass < PASSES && (waiting(app) || pass < 1); pass++) yield* pump(app, false, false)
    }
    yield* settleOn(app)
  })

/**
 * Stops an app for good: its double answers what it held, the TUI shuts down (its renderer, its
 * client and its event stream, the fixture's server and folders) on the fake clock, time moved
 * until it has, and the holds go back. An app left running kept its client in the process, and
 * the next app's event stream dropped in its first seed.
 */
const close = (app: Booted) =>
  Effect.gen(function* () {
    app.current.close()
    const done = { closed: false }
    void app.fixture[Symbol.asyncDispose]().finally(() => {
      done.closed = true
    })
    // Nothing renders any more: time moves, to UNTIL_MS of virtual time, and the process takes its turns, no frame
    // drawn, until it has shut down or CLOSE_DEADLINE_MS of wall time has passed (its server and folders are real I/O).
    const moved = { ms: 0 }
    const step = Effect.gen(function* () {
      if (moved.ms < UNTIL_MS) {
        jest.advanceTimersByTime(POLL_MS)
        moved.ms += POLL_MS
      }
      for (let turn = 0; turn < PASSES && !done.closed; turn++) yield* Effect.yieldNow
    })
    yield* within([{ what: `${app.options.file}: the app did not shut down in ${UNTIL_MS} ms of virtual time`, done: () => done.closed }], step, CLOSE_DEADLINE_MS).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          harness.release()
          harness.booted = Option.none()
          router().navigate = Option.none()
          router().tabs = Option.none()
        }),
      ),
    )
  })

/** The router's navigate the route plugin lent (route/registry.ts). */
const navigateTo = (sessionID: string) =>
  Option.match(router().navigate, {
    onNone: () => fail("the route plugin (sim-tui/route) did not load"),
    onSome: (navigate) => Effect.sync(() => navigate(sessionID)),
  })

const start = Effect.fn("SimTui.start")(function* (options: BootOptions, limitMs: number, hostNow: Effect.Effect<HostRead>) {
  const before = yield* hostNow
  yield* ScratchHome.restore
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  // The wall time when the fake clock takes over, given back once the boot is done (the seed runner reads it).
  const wall = yield* Clock.currentTimeMillis
  const began = yield* realNow
  const cpu = cpuNow()
  const theme = yield* fs.readFileString(path.join(root, "themes/prime.json")).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Theme)))
  const traced = { trace: new Array<TraceEntry>(), started: EPOCH }
  // A file before this one in the process gave its holds back when it closed; a seeded test run alone holds them for good.
  harness.release()
  yield* dropHost
  const host = yield* fs.makeTempDirectory({ prefix: "sim-tui-host-" })
  harness.host = Option.some(host)
  harness.streams = { opened: 0, dropped: 0, reasons: [], live: new Set() }
  hold(simClock((entry) => traced.trace.push(entry), () => traced.started), host)
  jest.setSystemTime(EPOCH)
  const lobby = Server.make({ draw: () => 0, now: TuiClock.system.now, model: lobbyModel })
  const lobbyID = lobby.session({ title: "lobby" })
  const current = { server: lobby }
  const answer: Server.Handler = (url, request) => current.server.fetch(url, request)
  const handler = (url: URL, request: Request) => answer(url, request).then(Option.getOrUndefined)
  // The TUI's state dir is the fixture's own unless another TUI's tabs are planted, under the host dirs.
  const state = yield* Option.match(Option.fromUndefinedOr(options.otherTabs), {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (tabs) =>
      Effect.gen(function* () {
        const dir = path.join(host, "tui-state")
        const file = path.join(dir, "test/tui/tabs.json")
        const set = { tabs, unread: {} }
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, yield* Schema.encodeEffect(TabsFile)({ global: set, cwd: { [path.resolve()]: set } }))
        return Option.some(dir)
      }),
  })
  // The route answers from before the fixture is made, and the fixture is driven frame by frame until it is:
  // a fork's `createAppFixture` can end only at the app's first frame (`Promise.race([ready.promise, task])`,
  // packages/tui/test/fixture/app.ts), while the app reads its location and its directory listing through this
  // route in that same call — a route set afterwards answers those two "sim-tui serves loopback only". The stream
  // is the sim's own, so neither a request nor an event waits on the fixture existing; the sim's route answers
  // what the double does not (server.ts `FIXTURE_ROUTES`) and fails by name on anything else, as it did before.
  const events = createEventStream()
  harness.local = Option.some(routeOf(answer, events))
  const setup = yield* Effect.promise(() =>
    createTestRenderer({ width: options.width, height: options.height, kittyKeyboard: true, targetFps: 60 }),
  )
  yield* Effect.promise(() => setup.renderer.setupTerminal())
  const made = { done: false }
  const starting = Effect.tryPromise({
    try: () =>
      createAppFixture({
        width: options.width,
        height: options.height,
        // The real drive runs a local build: its header says `vlocal` and its DevTools bar shows.
        version: "local",
        config: {
          animations: false,
          debug: { devtools: true },
          tabs: { mode: "off" },
          theme: { name: "prime", mode: "dark" },
          plugins: [...options.plugins.map((plugin) => path.join(root, plugin)), path.join(root, "sim-tui/route")],
          ...options.config,
        },
        themes: { prime: theme },
        state: Option.getOrUndefined(state),
        args: { sessionID: lobbyID },
        fetch: handler,
        setup,
      }),
    catch: (cause) => new SimTuiError({ message: `the fixture did not start: ${String(cause)}` }),
  })
  const fork = yield* Effect.forkChild(starting.pipe(Effect.ensuring(Effect.sync(() => (made.done = true)))))
  yield* within(
    [{ what: `${options.file}: the fixture never drew its first frame`, done: () => made.done }],
    startupPass(setup),
    LOAD_DEADLINE_MS,
  ).pipe(Effect.onError(() => Fiber.interrupt(fork)))
  const fixture = yield* Fiber.join(fork)
  const ready = { done: false }
  void fixture.ready.then(() => {
    ready.done = true
  })
  const app: Booted = {
    fixture,
    events,
    options,
    lobby: { server: lobby, sessionID: lobbyID },
    spent: { wall: 0, cpu: 0, seeds: 0 },
    get trace() {
      return traced.trace
    },
    set trace(entries) {
      traced.trace = entries
    },
    get current() {
      return current.server
    },
    set current(server) {
      current.server = server
    },
  }
  // A boot that fails its checks closes the app it started (its fixture, its timers, the route plugin's navigate),
  // so the next boot starts alone; an app left up kept rendering, and the next boot took its navigate for its own.
  yield* Effect.gen(function* () {
    // Ready, then every plugin loaded: the route plugin, loaded last, has lent its navigate.
    const loads: ReadonlyArray<Waited> = [
      { what: "the TUI never said it was ready", done: () => ready.done },
      { what: "the route plugin (sim-tui/route) never loaded", done: () => Option.isSome(router().navigate) },
    ]
    const passes = yield* within(loads, pump(app, true, true), LOAD_DEADLINE_MS)
    yield* settleOn(app)
    const took = (yield* realNow) - began
    const used = cpuNow() - cpu
    const after = yield* hostNow
    const read = loadThrough(before, after)
    yield* Console.log(
      `sim-tui boot ${options.file}: cpu ${Math.round(used)} ms of its ${limitMs}, ${passes} passes to load, wall ${Math.round(took)} ms (reported, not judged; load ${before.load.toFixed(1)} at the start, ${after.load.toFixed(1)} at the end, ${busyCores(before, after).toFixed(1)} of ${after.cores} cores busy through it)`,
    )
    jest.setSystemTime(wall + took)
    const verdict = SeedCpuVerdict(used, limitMs, read.load, read.cores)
    if (verdict === "unjudged") yield* Console.log(SeedUnjudgedLine(options.file, `boot: ${Math.round(used)} ms of CPU time, past the ${limitMs} ms a boot has`, read))
    if (verdict === "over")
      return yield* fail(
        `${options.file}: the boot took ${Math.round(used)} ms of CPU time (${Math.round(took)} ms of wall time), past the ${limitMs} ms of CPU a boot has, on a settled host (load ${read.load.toFixed(1)}, ${read.cores} cores)`,
      )
  }).pipe(Effect.tapError(() => Effect.ignore(close(app))))
  harness.booted = Option.some(app)
  return app
})

/** Closes the booted app, reports its seeds' wall and CPU time, and puts back what the harness held: timers, clock, fetch, randomness. */
export const shutdown = Effect.gen(function* () {
  if (Option.isSome(harness.booted)) {
    const app = harness.booted.value
    const { load } = yield* seedHostLoad
    const { wall, cpu, seeds } = app.spent
    yield* Console.log(`sim-tui seeds ${app.options.file}: ${seeds} seed runs, cpu ${Math.round(cpu)} ms (sim/seed.ts judges a file's seeds on it), wall ${Math.round(wall)} ms (reported, not judged; load ${load.toFixed(1)})`)
    yield* close(app)
  }
  harness.release()
  // The host dirs go however the file ends: its app closed, its close failed, or its start failed with no app made.
}).pipe(Effect.ensuring(Effect.orDie(Effect.andThen(dropHost, ScratchHome.release))), Effect.provide(NodeServices.layer))

/** The app for `options.file`, booted once per process: the app of another file closes first, so its timers and requests stop. */
export const boot = (options: BootOptions) => bootWithin(options, BOOT_LIMIT_MS)

/**
 * `boot` with `limitMs` of CPU for the boot in place of BOOT_LIMIT_MS, and `host` read for the load in place of this
 * host's: for the harness's own tests of a boot past its check (sim-tui/boot-fail.test.tsx, boot-loaded.test.tsx),
 * never a file's way to more time.
 */
export const bootWithin = (options: BootOptions, limitMs: number, host: Effect.Effect<HostRead> = hostRead) =>
  Effect.gen(function* () {
    const found = harness.booted.pipe(Option.filter((app) => app.options.file === options.file))
    if (Option.isSome(found)) return found.value
    if (Option.isSome(harness.booted)) yield* close(harness.booted.value)
    return yield* start(options, Math.min(limitMs, BOOT_LIMIT_MS), host)
  }).pipe(Effect.provide(NodeServices.layer))

/** A TUI file's first test: it boots the file's app, with the time a first boot takes on a loaded host. */
export const bootTest = (options: BootOptions) => effectTest(BOOT_TEST, boot(options), hangGuard("installer"))
/** A TUI file's last test: it closes the app and reports the seeds. */
export const closeTest = () => effectTest(CLOSE_TEST, shutdown, hangGuard("local-fixture"))

export interface Key {
  readonly name: string
  readonly ctrl?: boolean
  readonly shift?: boolean
}

/** One seed's view of the app: its double, its session, its keys and its clock. */
export interface Tui {
  readonly server: Server.Double
  /** The root session the seed opened. */
  readonly sessionID: string
  readonly frame: () => Frame
  readonly text: () => ReadonlyArray<string>
  readonly settle: Effect.Effect<void, SimTuiError>
  readonly advance: (ms: number) => Effect.Effect<void, SimTuiError>
  /**
   * Moves virtual time 100 ms at a time until the frame's text satisfies `ready`, as a
   * real scenario polls its screen; fails naming `what` past `limitMs`.
   */
  readonly until: (what: string, ready: (text: ReadonlyArray<string>) => boolean, limitMs?: number) => Effect.Effect<void, SimTuiError>
  readonly press: (key: Key) => Effect.Effect<void, SimTuiError>
  readonly type: (text: string) => Effect.Effect<void, SimTuiError>
  readonly resize: (cols: number, rows: number) => Effect.Effect<void, SimTuiError>
  /** A mouse event at a cell: a move, a left button's press or release, or a wheel step. */
  readonly mouse: (event: Mouse) => Effect.Effect<void, SimTuiError>
  /** The hyperlink (OSC 8) the last frame drew at a cell, if any. */
  readonly linkAt: (x: number, y: number) => Option.Option<string>
  /**
   * Runs `during` and returns, with its result, every frame drawn meanwhile (as text, a frame
   * drawn twice in a row once), as a real scenario captures frames back to back.
   */
  readonly record: <A, E>(during: Effect.Effect<A, E>) => Effect.Effect<readonly [A, ReadonlyArray<ReadonlyArray<string>>], E>
  readonly navigate: (sessionID: string) => Effect.Effect<void, SimTuiError>
  /** Virtual milliseconds since the seed began. */
  readonly elapsed: () => number
  readonly trace: () => ReadonlyArray<TraceEntry>
}

const ID = /\b(ses|msg|evt|prt|call|sh|inb)_[0-9A-Za-z]{26}\b/g

/**
 * A trace with its ids named by first appearance (`ses#0`, `msg#1`, …): two runs of one seed in
 * one app draw different ids (the TUI keeps state by id), so they are compared up to that renaming.
 */
export const canonical = (trace: ReadonlyArray<TraceEntry>) => {
  const names = new Map<string, string>()
  const rename = (text: string) =>
    text.replace(ID, (found, prefix: string) => {
      const named = names.get(found) ?? `${prefix}#${names.size}`
      names.set(found, named)
      return named
    })
  return trace.map((entry) => `${entry.at} ${entry.kind} ${rename(entry.value)}`)
}

/** With this variable naming a folder, each seed writes its canonical trace there, under `traceName`. */
export const TRACE_ENV = "SIM_TUI_TRACES"
/** The file a seed's trace is written to: its test file, key and seed, and the run within the seed if not the first. */
export const traceName = (file: string, seed: { readonly key: string; readonly seed: number; readonly run?: number }) =>
  [file.replaceAll("/", "_"), seed.key.replaceAll(/[^A-Za-z0-9]+/g, "-"), String(seed.seed), ...[`${seed.run ?? 0}`].filter((run) => run !== "0")].join("--") + ".txt"

/** The wall clock, for a test that proves no trace holds it (the one wall read sim-tui/ lends out). */
export const wallNow = realNow.pipe(Effect.provide(NodeServices.layer))

/** A random source from a seed (mulberry32): the same seed, the same draws. */
export const drawFrom = (seed: number): Server.Draw => {
  const state = { value: seed >>> 0 }
  return (n) => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const t = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const u = t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))
    return Math.floor((((u ^ (u >>> 14)) >>> 0) / 4294967296) * n)
  }
}

/** FNV-1a of `text`, a 32-bit seed. */
const hash = (text: string) => Array.from(text).reduce((value, char) => Math.imul(value ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0, 0x811c9dc5)

export interface SeedOptions {
  /**
   * What the seed plays (a scenario, a case): with the seed, it picks the random source, so two
   * runs in one app draw different ids (the TUI keeps drafts and messages by id across sessions)
   * while a run alone draws the same ones it draws in the full file.
   */
  readonly key: string
  readonly seed: number
  /** Which run of the same key and seed in one app (0 by default): it changes the ids only. */
  readonly run?: number
  readonly model: Server.Model
  /** The seed's root session: its title, if the scenario's model named it before the TUI showed it. */
  readonly title?: (text: string) => string
  /** Our server plugins' RPCs the seed stands in for (the double's `rpc`). */
  readonly rpc?: Server.Rpc
  /** The double answers session.messages a page at a time, as the real server does (the double's `pagedMessages`). */
  readonly pagedMessages?: boolean
  /** The root session's metadata as the server holds it when the TUI first reads it (a plugin's value on it, such as a queued model switch). */
  readonly metadata?: (sessionID: string) => Readonly<Record<string, Schema.Json>>
}

const pressOn = (fixture: Fixture, key: Key) => {
  const modifiers = { ctrl: key.ctrl, shift: key.shift }
  if (key.name === "escape") return fixture.mockInput.pressEscape(modifiers)
  if (key.name === "enter") return fixture.mockInput.pressEnter(modifiers)
  if (key.name === "up" || key.name === "down" || key.name === "left" || key.name === "right") return fixture.mockInput.pressArrow(key.name, modifiers)
  return fixture.mockInput.pressKey(key.name, modifiers)
}

export interface Mouse {
  readonly action: "move" | "down" | "up" | "scroll"
  readonly x: number
  readonly y: number
  /** A wheel step's way: up by default; left and right are a sideways step (a trackpad's or a phone's swipe). */
  readonly direction?: "up" | "down" | "left" | "right"
}

/** A mouse event, as the terminal sends it (OpenTUI's mock mouse, no delay). */
const mouseOn = (fixture: Fixture, event: Mouse) => {
  const mouse = fixture.mockMouse
  if (event.action === "scroll") return mouse.scroll(event.x, event.y, event.direction ?? "up")
  if (event.action === "down") return mouse.pressDown(event.x, event.y)
  if (event.action === "up") return mouse.release(event.x, event.y)
  return mouse.moveTo(event.x, event.y)
}

/** A key as the trace names it. */
const keyName = (key: Key) => [...[key.ctrl && "ctrl", key.shift && "shift"].filter(Boolean), key.name].join("+")

/**
 * A seed's start: back on the lobby session at the file's size, whatever the seed before left open, the timers it left
 * fired there, and the pointer off the screen. The renderer keeps the last pointer and lights whatever comes to sit
 * under it, so a pointer the seed before left over the transcript lit a row of the next seed's screen.
 */
const lobbyOn = (app: Booted) =>
  Effect.gen(function* () {
    app.current = app.lobby.server
    const { width, height } = app.options
    if (app.fixture.renderer.width !== width || app.fixture.renderer.height !== height) app.fixture.resize(width, height)
    yield* Effect.promise(() => mouseOn(app.fixture, { action: "move", x: width, y: height }))
    yield* navigateTo(app.lobby.sessionID)
    jest.advanceTimersByTime(LOBBY_MS)
    yield* settleOn(app)
  })

/**
 * Runs `body` on a fresh double and a fresh session in `app`'s TUI, at the
 * virtual epoch; the runner's clock gets back the seed's real duration.
 */
export const seed = <A, E>(options: BootOptions, seedOptions: SeedOptions, body: (tui: Tui) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const app = yield* boot(options)
    const left = yield* Clock.currentTimeMillis
    const began = yield* realNow
    const cpu = cpuNow()
    const traces = yield* Config.option(Config.String(TRACE_ENV))
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const ended = Effect.gen(function* () {
      app.current.close()
      // The isolation check (isolation.test.ts) reads each seed's trace from here.
      if (Option.isSome(traces)) yield* fs.writeFileString(path.join(traces.value, traceName(options.file, seedOptions)), canonical(app.trace).join("\n"))
      const took = (yield* realNow) - began
      app.spent.wall += took
      app.spent.cpu += cpuNow() - cpu
      app.spent.seeds += 1
      jest.setSystemTime(left + took)
    }).pipe(Effect.orDie)
    return yield* Effect.gen(function* () {
      yield* lobbyOn(app)
      // Only now do the clock and the trace start.
      jest.setSystemTime(EPOCH)
      app.trace = []
      // Two sources: the ids' random part, and the double's own draws (its scripted choices).
      harness.draw = drawFrom(hash(`${options.file} ${seedOptions.key}`) ^ seedOptions.seed)
      harness.run = seedOptions.run ?? 0
      const draw = drawFrom(hash(`${seedOptions.key}`) ^ seedOptions.seed)
      // The fork's Identifier keeps the last time it drew at; a seed's first id must not depend on the seed before.
      Identifier.create(false, 0)
      const server = Server.make({
        draw,
        now: TuiClock.system.now,
        model: seedOptions.model,
        rpc: Option.getOrElse(Option.fromUndefinedOr(seedOptions.rpc), () => Server.noRpc),
        pagedMessages: seedOptions.pagedMessages ?? false,
      })
      Option.map(Option.fromUndefinedOr(seedOptions.title), server.retitle)
      const sessionID = server.session({ metadata: seedOptions.metadata })
      app.current = server
      const record = (entry: TraceEntry) => app.trace.push(entry)
      const since = () => TuiClock.system.now() - EPOCH
      const seen = { requests: 0 }
      const observe = Effect.sync(() => {
        for (const request of server.requests().slice(seen.requests)) record({ at: request.at - EPOCH, kind: "request", value: `${request.method} ${request.path} ${request.body}` })
        seen.requests = server.requests().length
        record({ at: since(), kind: "frame", value: harness.key })
      })
      const settled = <R>(run: Effect.Effect<void, SimTuiError, R>) => run.pipe(Effect.andThen(settleOn(app)), Effect.andThen(observe))
      const tui: Tui = {
        server,
        sessionID,
        frame: () => harness.frame,
        text: () => textOf(harness.frame),
        settle: settled(Effect.void),
        until: (what, ready, limitMs = UNTIL_MS) =>
          Effect.gen(function* () {
            yield* settleOn(app)
            for (let waited = 0; !ready(textOf(harness.frame)); waited += POLL_MS) {
              if (waited >= limitMs) return yield* fail(`until ${what}: not within ${limitMs} ms:\n${textOf(harness.frame).join("\n")}`)
              yield* advanceOn(app, POLL_MS)
            }
            yield* observe
          }),
        advance: (ms) => advanceOn(app, ms).pipe(Effect.andThen(observe)),
        press: (key) =>
          Effect.sync(() => record({ at: since(), kind: "key", value: keyName(key) })).pipe(
            Effect.andThen(settled(Effect.sync(() => pressOn(app.fixture, key)))),
          ),
        type: (text) =>
          Effect.sync(() => record({ at: since(), kind: "key", value: `type ${text}` })).pipe(
            Effect.andThen(settled(Effect.sync(() => Array.from(text, (char) => app.fixture.mockInput.pressKey(char))))),
          ),
        resize: (cols, rows) => settled(Effect.sync(() => app.fixture.resize(cols, rows))),
        mouse: (event) =>
          Effect.sync(() => record({ at: since(), kind: "key", value: ["mouse", event.action, ...Option.toArray(Option.fromUndefinedOr(event.direction)), `${event.x},${event.y}`].join(" ") })).pipe(
            Effect.andThen(settled(Effect.promise(() => mouseOn(app.fixture, event)))),
          ),
        linkAt: (x, y) => Option.fromNullishOr(app.fixture.renderer.getLinkAt(x, y)),
        record: (during) =>
          Effect.gen(function* () {
            const frames: Array<ReadonlyArray<string>> = [textOf(harness.frame)]
            harness.recorded = Option.some(frames)
            const result = yield* during.pipe(Effect.ensuring(Effect.sync(() => (harness.recorded = Option.none()))))
            return [result, frames] as const
          }),
        navigate: (target) => settled(navigateTo(target)),
        elapsed: since,
        trace: () => app.trace,
      }
      yield* tui.navigate(sessionID)
      const result = yield* body(tui)
      // The seed ends with nothing of it left open: its parked requests answered, and the client at rest on them.
      if (since() >= LONG_MS) return yield* fail(`the seed ran ${since()} ms of virtual time, past the ${LONG_MS} ms a seed has`)
      server.close()
      yield* settleOn(app)
      return result
    }).pipe(Effect.ensuring(ended))
  }).pipe(Effect.provide(NodeServices.layer))
