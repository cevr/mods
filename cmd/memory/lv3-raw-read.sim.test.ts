// LV-3 at the memory plugin (mods/log-view/SPEC.md, section LV-3; laws T6 and T7): the plugin-side raw read.
//
// The memory plugin runs on the simulated host from its composition root, beside a stand-in for the fork's
// opencode.session tools (lv3-world.ts: the installed read path, with or without the read patch). The plugin takes
// those tools out of the catalog and offers the agent sessions_search and sessions_read, narrowed and masked; row LV-3
// has it also answer its internal RPC, RAW, with the fork's own output for any session.
//
// - T6: RAW.sessionReadRaw reads a session other than any caller's, across its /compact, with every call's and
//   message's metadata; the scanner (scanLog) run through it leaves the cache foldStores gives of the records the
//   tools wrote; on a fork without the read patch the same scan answers "cannot rebuild" and the cache stays as it was.
// - T7: nothing of the cache or the scan reaches the model: every request of a run with scans between its turns is
//   the request of the same run without them, and the raw read is no tool the model is offered.
import { Boolean as Bool, Effect, Option, Schema } from "effect"
import * as MemoryFiles from "@dotfiles/opencode-memory/memory/files"
import { foldBytes, headOf, jobRecord, laneRecord, observed, queueRecord, recordsIn, rowsRecord, scanObserved } from "../../mods/log-view/lv3-laws.ts"
import { bytesOf } from "../../mods/log-view/lv2b-laws.ts"
import { CACHE_PART, heldWith, makeForkSession, makeKeeper, openWorld, rawReader, RECORD_TOOL, recordsOf, recordTool, storeIn, turnsOf } from "./lv3-world.ts"
import { liveWith, make } from "./server.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/memory/lv3-raw-read.sim.test.ts")

const WORK = "/scratch/lv3"
const DB = "/scratch/state/memory.db"
/** Where these laws keep the cache: the kernel plugin's storage, as tools.shared does. */
const KERNEL = "dotfiles-opencode.kernel"
const PROJECT = "proj-lv3-world"

const open = Effect.fn("Lv3RawRead.open")(function* (seed: number) {
  const files = yield* MemoryFiles.make
  const made = openWorld(seed)
  const keeper = makeKeeper()
  const fork = makeForkSession(made.world, keeper)
  yield* made.world.load(keeper.plugin, { directory: WORK })
  yield* made.world.load(recordTool, { directory: WORK })
  yield* made.world.load(fork.beside(make(liveWith(files.files))), { directory: WORK, options: { path: DB, retention: false } })
  const writer = yield* made.world.session(WORK, { title: "LV-3 writer" })
  const other = yield* made.world.session(WORK, { title: "LV-3 other" })
  return { ...made, keeper, fork, writer, other, store: storeIn(made.world, KERNEL, PROJECT) }
})

type Run = Effect.Success<ReturnType<typeof open>>

/** The run's activity: state-carrying calls in two sessions, a /compact of the writer in the middle. between: run after each step. */
const activity = Effect.fn("Lv3RawRead.activity")(function* (run: Run, between: Effect.Effect<void>) {
  const write = (sessionID: string, seq: number, record: (head: ReturnType<typeof headOf>) => Schema.Json) =>
    Effect.andThen(run.probe(sessionID, RECORD_TOOL, { records: [record(headOf("rec-" + sessionID + "-" + seq, seq, sessionID, seq))] }), between)
  yield* write(run.writer, 1, (head) => laneRecord(head, "unit-raw"))
  yield* write(run.writer, 2, (head) => queueRecord(head, 1, ["running", "waiting"]))
  yield* write(run.other, 1, (head) => queueRecord(head, 1, ["running"]))
  yield* run.compact(run.writer)
  yield* between
  yield* write(run.writer, 3, (head) => rowsRecord(head, "unit-raw", "open", "implement", 1))
  yield* write(run.writer, 4, (head) => jobRecord(head, "job-raw", 0))
  yield* write(run.writer, 5, (head) => queueRecord(head, 2, ["done", "running"]))
})

const RawTurn = Schema.Struct({
  type: Schema.String,
  calls: Schema.optionalKey(Schema.Array(Schema.Json)),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
/** A call of a full read: an object, its metadata present when the fork gives it (a call of a short read is a line of text). */
const decodeRawCall = Schema.decodeUnknownOption(Schema.Struct({ metadata: Schema.Record(Schema.String, Schema.Json) }))
const decodeRawRead = Schema.decodeUnknownOption(Schema.Struct({ messages: Schema.Array(RawTurn) }))

/** What a raw read's answer holds, as a law compares it: how many compaction turns, and the records on its calls and messages. */
const readOf = (answer: Option.Option<Schema.Json>) =>
  Option.match(Option.flatMap(answer, decodeRawRead), {
    onNone: () => ({ compactions: 0, records: "the raw read did not answer" }),
    onSome: (read) => ({
      compactions: read.messages.filter((turn) => turn.type === "compaction").length,
      records: bytesOf(
        read.messages.flatMap((turn) => [
          ...Option.getOrElse(Option.fromUndefinedOr(turn.calls), () => []).flatMap((call) => Option.match(decodeRawCall(call), { onNone: () => [], onSome: (each) => recordsIn(each.metadata) })),
          ...recordsIn(Option.getOrElse(Option.fromUndefinedOr(turn.metadata), () => ({}))),
        ]),
      ),
    }),
  })

const cacheRows = (run: Run) => bytesOf(heldWith(run.world, CACHE_PART).map((row) => [row.pluginID, row.key, row.value]))

// ── LV-3 T6: the raw read at the memory plugin ──

seeded("T6: RAW.sessionReadRaw reads another session across its /compact, every call's and message's metadata whole", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    yield* activity(run, Effect.void)
    const written = bytesOf(turnsOf(run.world, run.keeper, run.writer).flatMap((turn) => turn.records))
    const answer = yield* Effect.option(rawReader(run.world).sessionReadRaw({ sessionID: run.writer, direction: "after", limit: 50, full: true }))
    expect(readOf(answer)).toEqual({ compactions: 1, records: written })
    // The listing names both roots.
    const listed = yield* Effect.option(rawReader(run.world).sessionSearchRaw({ subagents: true, limit: 100 }))
    const ids = Option.match(Option.flatMap(listed, Schema.decodeUnknownOption(Schema.Struct({ sessions: Schema.Array(Schema.Struct({ sessionID: Schema.String })) }))), {
      onNone: () => ["the raw search did not answer"],
      onSome: (found) => found.sessions.map((session) => session.sessionID).toSorted(),
    })
    expect(ids).toEqual([run.writer, run.other].toSorted())
  }).pipe(Effect.scoped),
)

seeded("T6: the scan through RAW leaves the cache foldStores gives of the records the tools wrote, after a /compact and from no session's own turn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    yield* activity(run, Effect.void)
    const scan = yield* scanObserved(run.store, rawReader(run.world))
    expect(scan).toEqual({ ok: true })
    expect((yield* observed(run.store)).stores).toEqual(foldBytes(recordsOf(run.world, run.keeper)))
  }).pipe(Effect.scoped),
)

seeded("T6: on a fork without the read patch the scan through RAW answers cannot rebuild and the cache stays as it was", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    yield* activity(run, Effect.void)
    expect(yield* scanObserved(run.store, rawReader(run.world))).toEqual({ ok: true })
    const before = cacheRows(run)
    expect(before).not.toBe("[]")
    run.fork.patch(false)
    yield* run.probe(run.writer, RECORD_TOOL, { records: [queueRecord(headOf("rec-late", 6, run.writer, 6), 3, ["done"])] })
    const scan = yield* scanObserved(run.store, rawReader(run.world))
    expect({ ok: scan.ok, reason: Option.getOrElse(Option.fromUndefinedOr(scan.reason), () => "") }).toEqual({ ok: false, reason: expect.stringMatching(/cannot rebuild/i) })
    expect(cacheRows(run)).toBe(before)
  }).pipe(Effect.scoped),
)

seeded("T6: on a fork whose search answers under items, the listing and the scan through RAW are the same, and ask for this project's sessions", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    yield* activity(run, Effect.void)
    const list = Effect.option(rawReader(run.world).sessionSearchRaw({ subagents: true, limit: 100 }))
    const split = yield* list
    expect(Option.isSome(split)).toBe(true)
    run.fork.answerAs("unified")
    expect(yield* list).toEqual(split)
    expect(yield* scanObserved(run.store, rawReader(run.world))).toEqual({ ok: true })
    expect((yield* observed(run.store)).stores).toEqual(foldBytes(recordsOf(run.world, run.keeper)))
    expect(run.fork.searched.every(Option.contains("project"))).toBe(true)
  }).pipe(Effect.scoped),
)

seeded("sessions_search on a host whose answer it cannot read fails and says so; an empty answer in either known form does not", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const failures: Array<string> = []
    const ask = Effect.fn("Lv3RawRead.ask")(function* (input: Readonly<Record<string, Schema.Json>>) {
      yield* run.probe(run.writer, "sessions_search", input)
      const tool = run.world.context(run.writer).findLast((message) => message.type === "tool")
      failures.push(Bool.match(tool?.error === true, { onTrue: () => tool?.output ?? "", onFalse: () => "none" }))
    })
    for (const form of ["split", "unified", "unknown"] as const) {
      run.fork.answerAs(form)
      yield* ask({ query: "walrus" })
      yield* ask({})
    }
    expect(failures).toEqual(["none", "none", "none", "none", expect.stringContaining("in a shape this plugin does not read"), expect.stringContaining("in a shape this plugin does not read")])
  }).pipe(Effect.scoped),
)

// ── LV-3 T7: nothing of the cache or the scan reaches the model ──

seeded("T7: every model request of a run with a scan after each turn is the request of the same run without scans, and the raw read is no tool", ({ seed, expect }) =>
  Effect.gen(function* () {
    const scanned = yield* open(seed)
    const scans: Array<boolean> = []
    yield* activity(scanned, Effect.asVoid(Effect.map(scanObserved(scanned.store, rawReader(scanned.world)), (scan) => scans.push(scan.ok))))
    const plain = yield* open(seed)
    yield* activity(plain, Effect.void)
    const requests = (run: Run) => run.world.asked().map((asked) => ({ kind: asked.kind, text: asked.text, system: asked.system }))

    // The run that scanned did scan, each time, and holds a cache; the other holds none.
    expect({ scans, cached: heldWith(scanned.world, CACHE_PART).length > 0, uncached: heldWith(plain.world, CACHE_PART).length }).toEqual({ scans: [true, true, true, true, true, true, true], cached: true, uncached: 0 })
    // Six probe turns of two requests each, and the compaction's.
    expect(requests(scanned).length).toBeGreaterThanOrEqual(13)
    expect(requests(scanned)).toEqual(requests(plain))
    // No request offers the raw read: it is an RPC between plugins, never a tool.
    expect(scanned.offered.filter((name) => /raw/i.test(name))).toEqual([])
    expect(scanned.offered).toContain(RECORD_TOOL)
  }).pipe(Effect.scoped),
)
