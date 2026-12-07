// LV-3 at retention (mods/log-view/SPEC.md, section LV-3; law T4; plan 7.4 ii): a root that holds a live unit is
// not swept, and it is the log that says so.
//
// Retention's own pass runs here (./retention.ts passOf over mods/memory/sweep.ts, its ledger the memory files') on a
// host view of the simulated world: the world's sessions, its remove, and orchestrate's index answered by the real
// orchestrate plugin (mods/orchestrate/retention-index.ts INDEX; the wake, questions and queue sources hold nothing).
// The memory plugin runs beside a stand-in for the fork's session tools (lv3-world.ts), so the raw read row LV-3 adds
// has a log to read. Today the index names the roots that started a step from the ledger alone; plan 7.4 ii has it
// name the roots that hold an open unit from the log-view cache.
//
// The live root's unit exists in its session's log only (a unit.lane record on a call's metadata; the ledger holds no
// step of it: a ledger lost, or one no OpenCode run writes any more), so nothing but the log can protect it. The
// control root made the same kind of call with no record. Both age past the limit, and one pass runs.
//
// The limit here is the pass's own days setting, shortened: a month of virtual time costs seconds of CPU a seed, and
// the rule under test reads only "older than the limit".
import { test } from "bun:test"
import { Context, DateTime, Effect, Fiber, Layer, Match, Option, Schema } from "effect"
import * as MemoryFiles from "@dotfiles/opencode-memory/memory/files"
import * as OpenCodeRetention from "@dotfiles/opencode-memory/opencode/retention"
import { RetentionHost, RetentionLedger } from "@dotfiles/opencode-memory/service"
import { headOf, laneRecord, rowsRecord } from "../../mods/log-view/lv3-laws.ts"
import { INDEX } from "../../mods/orchestrate/retention-index.ts"
import { simulationRunner } from "../../sim/seed.ts"
import type { Session } from "../../sim/host.ts"
import type * as World from "../../sim/world.ts"
import { boot, WORK } from "../orchestrate/orch-tools-world.ts"
import { makeForkSession, makeKeeper, RECORD_TOOL, recordTool, wipeCacheIn } from "./lv3-world.ts"
import * as RetentionWiring from "./retention.ts"
import { liveWith, make } from "./server.ts"

const { seeded } = simulationRunner("cmd/memory/lv3-retention.sim.test.ts")

const DB = "/scratch/state/memory.db"
const MINUTE = 60_000
/** The limit of these passes, in days: a quarter of an hour. */
const DAYS = 15 / (24 * 60)
/** How long the roots lie untouched before the pass: past the limit. */
const AGED = 20 * MINUTE

const NOT_FOUND = Schema.TaggedStruct("Session.NotFoundError", {}).make({})

const at = (ms: number) => DateTime.makeUnsafe(ms)

const recordOf = (session: Session): OpenCodeRetention.SessionRecord => ({
  id: session.id,
  ...Option.match(session.parentID, { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
  location: { directory: session.directory },
  time: {
    created: at(session.updated),
    updated: at(session.updated),
    ...Option.match(session.busy, { onNone: () => ({}), onSome: (busy) => ({ busy: at(busy) }) }),
    ...Option.match(session.idle, { onNone: () => ({}), onSome: (idle) => ({ idle: at(idle) }) }),
  },
})

/** The neighbours other than orchestrate hold nothing, and say so whole. */
const QUIET: Record<Exclude<OpenCodeRetention.SourceName, "orchestrate.index">, Schema.Json> = {
  "wake.pending": { entries: [], complete: true, covers: "host" },
  "wake.jobs": { jobs: [], complete: true, covers: "host" },
  "questions.open": { questions: [], complete: true, covers: "host" },
  "queue.get": { items: [], complete: true, covers: "host" },
}

/** The world as retention's host: its sessions, its remove, and orchestrate's index asked of the real plugin. */
const hostOf = (world: World.World): OpenCodeRetention.Host<number> => ({
  page: (parent, cursor) =>
    Effect.sync(() => {
      const from = Option.getOrElse(cursor, () => 0)
      const rows = [...world.sessions.values()].filter((session) => Option.match(parent, { onNone: () => true, onSome: (id) => Option.contains(session.parentID, id) }))
      return { data: rows.slice(from, from + OpenCodeRetention.PAGE).map(recordOf), next: Option.some(from + OpenCodeRetention.PAGE) }
    }),
  get: (sessionID) => Option.match(Option.fromUndefinedOr(world.sessions.get(sessionID)), { onNone: () => Effect.fail(NOT_FOUND), onSome: (session) => Effect.succeed(recordOf(session)) }),
  remove: (sessionID) => world.remove(sessionID),
  plugins: Effect.succeed(Object.values(OpenCodeRetention.PLUGINS)),
  ask: (name) =>
    Match.value(name).pipe(
      Match.when("orchestrate.index", (): Effect.Effect<unknown, unknown> => world.rpc(INDEX.id, "index", {})),
      Match.orElse((other) => Effect.succeed(QUIET[other])),
    ),
})

const open = Effect.fn("Lv3Retention.open")(function* (seed: number) {
  const run = yield* boot(seed, true, { unitsAnswer: true })
  const files = yield* MemoryFiles.make
  const keeper = makeKeeper()
  const fork = makeForkSession(run.world, keeper)
  yield* run.world.load(keeper.plugin, { directory: WORK })
  yield* run.world.load(recordTool, { directory: WORK })
  yield* run.world.load(fork.beside(make(liveWith(files.files))), { directory: WORK, options: { path: DB, retention: false } })
  const services = yield* Layer.build(Layer.merge(files.files(DB), OpenCodeRetention.layer(hostOf(run.world))))
  const retention = Context.make(RetentionLedger, Context.get(services, RetentionLedger)).pipe(Context.add(RetentionHost, Context.get(services, RetentionHost)))
  const settings = { on: true, days: DAYS, trees: 5, busy: 3, leaseMs: MINUTE }
  /** One retention pass, on the world's clock: its summary line. */
  const pass = Effect.gen(function* () {
    const fiber = run.world.runtime.fork(Effect.flatten(RetentionWiring.passOf(settings, retention, { wait: Effect.never, now: Effect.succeed(false) })))
    yield* run.world.until(() => Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe())), 10 * MINUTE)
    return Option.getOrElse(yield* Fiber.join(fiber), () => "the pass answered no line")
  })
  /** A record written into sessionID's log, on a call's metadata. */
  const write = (sessionID: string, records: ReadonlyArray<Schema.Json>) => run.probe(sessionID, RECORD_TOOL, { records: [...records] })
  return { ...run, pass, write }
})

seeded("T4: a root whose log holds an open unit is kept by the retention pass that removes a root of the same age with none", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const live = yield* run.world.session(WORK)
    const control = yield* run.world.session(WORK)
    yield* run.write(live, [laneRecord(headOf("rec-live-1", 1, live, 1), "unit-live")])
    yield* run.write(live, [rowsRecord(headOf("rec-live-2", 2, live, 2), "unit-live", "open", "implement", 1)])
    yield* run.write(control, [])
    yield* run.world.advance(AGED)
    const line = yield* run.pass
    expect({ live: run.world.sessions.has(live), control: run.world.sessions.has(control), line }).toEqual({ live: true, control: false, line: expect.stringContaining("removed 1 tree") })
  }).pipe(Effect.scoped),
)

seeded("T4: the open unit protects its root when the cache was lost before the pass: the index reads the log, not a cache as stored", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const live = yield* run.world.session(WORK)
    const control = yield* run.world.session(WORK)
    yield* run.write(live, [laneRecord(headOf("rec-live-1", 1, live, 1), "unit-live")])
    yield* run.write(control, [])
    yield* run.world.advance(AGED)
    // A first pass keeps the root; then the cache is lost and both lie untouched as long again.
    yield* run.pass
    wipeCacheIn(run.world)
    const second = yield* run.world.session(WORK)
    yield* run.write(second, [])
    yield* run.world.advance(AGED)
    yield* run.pass
    expect({ live: run.world.sessions.has(live), control: run.world.sessions.has(control), second: run.world.sessions.has(second) }).toEqual({ live: true, control: false, second: false })
  }).pipe(Effect.scoped),
)

seeded("T4: a unit opened after the last scan protects its root from the next pass", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const late = yield* run.world.session(WORK)
    const control = yield* run.world.session(WORK)
    yield* run.write(late, [])
    yield* run.write(control, [])
    // A pass while nothing is old: whatever scans at an ask has scanned, and the root held no unit then.
    yield* run.pass
    yield* run.world.advance(AGED - MINUTE)
    yield* run.write(late, [laneRecord(headOf("rec-late-1", 1, late, 1), "unit-late")])
    // The call itself is activity: the root lies untouched past the limit again before the pass.
    yield* run.world.advance(AGED)
    yield* run.pass
    expect({ late: run.world.sessions.has(late), control: run.world.sessions.has(control) }).toEqual({ late: true, control: false })
  }).pipe(Effect.scoped),
)

test.todo("T4: is a root whose units are all closed swept by the pass in row LV-3 (plan 7.4 ii: closed roots are no longer pinned forever, with archiveBeforeSweep writing its summary tombstone first), or does that wait for the row that takes the step roots off the ledger?")
