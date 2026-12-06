// The ledger's kept writes outlive the process that kept them (ledger-journal.ts): over the real binary on a scratch
// store, a server (tests/ledger-journal.driver.ts, a process of its own) keeps its writes through a store fault, stops
// (cleanly, by SIGTERM, by a SIGTERM whose teardown runs past its deadline and is killed, by SIGKILL, or killed mid-way
// through a journal line, whose torn line is skipped), starts again while the fault lasts and keeps more; once the
// fault clears, the next start lands them all: the store's rows are what ran, in the order it ran, none doubled. A
// journal that cannot be written loses the kept writes at a stop and says so, never "kept". Past the cap the oldest
// are dropped: one line at the first drop, one count when the ledger takes writes again, one status cause. Each
// fault-and-stop run is also a behaviour of the journal's spec (mods/orchestrate/LedgerJournal.tla, tests/spec-trace.ts).
// @reads mods/orchestrate/LedgerJournal.tla mods/orchestrate/LedgerJournal.conform.cfg
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, FileSystem, Option, Path, Ref, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { conformTo, journalTrace, type JournalStart } from "../../../tests/spec-trace.ts"
import * as Ledger from "../ledger-store.ts"
import * as LedgerJournal from "./ledger-journal.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const MISSING = "/nonexistent/loop-probe-x/orchestrate"
const STOPS = ["clean", "SIGTERM", "past deadline", "SIGKILL", "torn"] as const
type Stop = (typeof STOPS)[number]
type Fault = "missing binary" | "read-only store"
/** How each stop ends the process: a clean stop is the host's interrupt; a torn journal line is a kill mid-way. */
const SIGNALS = { clean: "SIGINT", SIGTERM: "SIGTERM", "past deadline": "SIGTERM", SIGKILL: "SIGKILL", torn: "SIGKILL", "until landed": "SIGINT" } as const
/** The stops whose process hears its signal: each says, as it begins, what it leaves. */
const SAYS: ReadonlyArray<Stop> = ["clean", "SIGTERM", "past deadline"]
const KEPT_LINE = "ledger writes kept for the next start"
const LOST_LINE = "ledger writes lost: journal unwritable"

const driverPath = Effect.gen(function* () {
  const path = yield* Path.Path
  const here = yield* path.fromFileUrl(new URL(import.meta.url))
  return path.join(path.dirname(path.dirname(path.dirname(path.dirname(here)))), "tests/ledger-journal.driver.ts")
})

/**
 * One start of the server: it keeps what `args` names, says "written" and its status ("down: …"), runs `meanwhile`, and is stopped as `stop`
 * says (`until landed`: once `landed` holds). A stop past its deadline hangs in its teardown (`--hang`) and is
 * killed once it has said its stop line, or 3 s on, as a host's shutdown deadline kills it. Its output lines.
 */
const start = (args: ReadonlyArray<string>, stop: Stop | "until landed", landed: (out: ReadonlyArray<string>) => Effect.Effect<boolean>, meanwhile: Effect.Effect<void> = Effect.void) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const out = yield* Ref.make<ReadonlyArray<string>>([])
      const hang = Option.toArray(Option.liftPredicate("--hang", () => stop === "past deadline"))
      const handle = yield* spawner.spawn(ChildProcess.make("bun", [yield* driverPath, ...args, ...hang], { forceKillAfter: "5 seconds" }))
      const lines = (stream: typeof handle.stdout) =>
        stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach((line) => Ref.update(out, (now) => [...now, line])), Effect.ignore, Effect.forkScoped)
      const readers = [yield* lines(handle.stdout), yield* lines(handle.stderr)]
      // The driver's last word before it runs on is its status ("down: …", after "written"): a stop before it would cut
      // the line the laws read.
      yield* Ref.get(out).pipe(Effect.repeat({ until: (now) => now.some((line) => line.startsWith("down: ")), schedule: Schedule.spaced("50 millis"), times: 600 }))
      yield* meanwhile
      if (stop === "until landed") yield* Effect.flatMap(Ref.get(out), landed).pipe(Effect.repeat({ until: (yes) => yes, schedule: Schedule.spaced("100 millis"), times: 900 }))
      // A kill waits for the process to end: one whose teardown hangs ends only at the deadline's SIGKILL below.
      yield* handle.kill({ killSignal: SIGNALS[stop] }).pipe(Effect.ignore, Effect.forkScoped)
      if (stop === "past deadline") {
        yield* Ref.get(out).pipe(Effect.repeat({ until: (now) => now.some((line) => line.includes(KEPT_LINE) || line.includes(LOST_LINE)), schedule: Schedule.spaced("100 millis"), times: 30 }))
        yield* handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore)
      }
      yield* handle.exitCode.pipe(Effect.ignore)
      yield* Effect.forEach(readers, (reader) => Fiber.await(reader), { discard: true })
      return yield* Ref.get(out)
    }),
  )

/** A scratch store with project alpha, its checkout, and the store's files made read only and writable again. */
const scratchStore = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-journal-" })
  const store = `${dir}/ledger.db`
  const failed = ledgerProject(store, "alpha")
  if (Option.isSome(failed)) return yield* Effect.die(failed.value)
  const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
  const files = [store, `${store}-shm`, `${store}-wal`]
  const mode = (to: number) => Effect.forEach(files, (file) => Effect.ignore(fs.chmod(file, to)), { discard: true })
  const query = (sql: string) =>
    spawner.string(ChildProcess.make(LEDGER_BINARY, ["--store", store, "query", "-sql", sql], { forceKillAfter: "5 seconds" })).pipe(Effect.orElseSucceed(() => ""))
  /** The session ids of the store's session commands, in the order they were applied. */
  const rows = Effect.map(query("SELECT command_id FROM commands WHERE command_id LIKE 'session:%' ORDER BY rowid"), (text) =>
    [...text.matchAll(/session:([^:"]+):/g)].flatMap((match) => match.slice(1)),
  )
  return { dir, store, alpha, readOnly: mode(0o444), writable: mode(0o644), rows }
})

/** One fault kept through `restarts` starts, each stopped as `stop`; then cleared: the session ids the store holds, in order. */
const play = (fault: Fault, stop: Stop, restarts: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { dir, store, alpha, readOnly, writable, rows } = yield* scratchStore
    const journal = `${dir}/state/ledger-journal.jsonl`
    if (fault === "read-only store") yield* readOnly
    const binary = { "missing binary": MISSING, "read-only store": LEDGER_BINARY }[fault]
    const ran: Array<string> = []
    const said: Array<boolean> = []
    const starts: Array<JournalStart> = []
    for (let n = 0; n < restarts; n++) {
      const ids = [`ses_${n}_a`, `ses_${n}_b`]
      ran.push(...ids)
      const lines = yield* start([binary, store, journal, alpha, ...ids], stop, () => Effect.succeed(true))
      // Every write kept so far (this start's and the ones it replayed) is counted at its stop.
      said.push(lines.some((line) => line.includes(`orchestrate: ${ran.length} ${KEPT_LINE}`)))
      // Killed while it wrote a line: the journal ends in half of one.
      if (stop === "torn") yield* fs.writeFileString(journal, '{"k":"kept","id":"session:ses_torn:1:call","cwd":"', { flag: "a" })
      starts.push({ ids, stop, journal: yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => "")) })
    }
    if (fault === "read-only store") yield* writable
    yield* start([LEDGER_BINARY, store, journal, alpha], "until landed", () => Effect.map(rows, (now) => now.length >= ran.length))
    const bad = yield* fs.exists(`${journal}.bad`)
    const landed = yield* rows
    const left = yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => ""))
    // The run's events (each start's writes, its stop, the journal after it; the store's rows) as a trace of the spec.
    const spec = yield* conformTo("mods/orchestrate/LedgerJournal.tla", "mods/orchestrate/LedgerJournal.conform.cfg", journalTrace(starts, landed, left))
    yield* Effect.logInfo(`journal law: the run conforms to LedgerJournal: ${spec.status} in ${spec.ms} ms`)
    return { rows: landed, ran, kept: said, bad, left, spec: [spec.status, spec.message].filter((part) => part !== "").join(": ") }
  })

// The conformance has teeth: a recorded run that lands a write twice, loses a kept write at a stop, or lands them out
// of order is no behaviour of the spec, though each would still hold "every row once" for a check that sorts or sets.
platformTest(
  "a run that doubles a row, loses a kept write at a stop or lands out of order does not conform to the journal's spec",
  Effect.gen(function* () {
    const line = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(LedgerJournal.Kept)))
    const kept = (...sessions: ReadonlyArray<string>) =>
      sessions
        .map((session) => `${line({ k: "kept", id: `session:${session}:1:call`, cwd: "/x", write: Ledger.sessionReport(session, 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" }) })}\n`)
        .join("")
    const starts = [{ ids: ["ses_a", "ses_b"], stop: "SIGKILL", journal: kept("ses_a", "ses_b") }]
    const status = (trace: Parameters<typeof conformTo>[2]) =>
      Effect.map(conformTo("mods/orchestrate/LedgerJournal.tla", "mods/orchestrate/LedgerJournal.conform.cfg", trace), (found) => found.status)
    expect({
      real: yield* status(journalTrace(starts, ["ses_a", "ses_b"], "")),
      doubled: yield* status(journalTrace(starts, ["ses_a", "ses_b", "ses_a"], "")),
      lost: yield* status(journalTrace([{ ...starts[0]!, journal: kept("ses_b") }], ["ses_b"], "")),
      reordered: yield* status(journalTrace(starts, ["ses_b", "ses_a"], "")),
    }).toEqual({ real: "conforms", doubled: "mismatch", lost: "mismatch", reordered: "mismatch" })
  }),
  hangGuard("unit-law"),
)

if (!real) test.skip(`SKIPPED the journal law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("the ledger's kept writes outlive the process", () => {
  for (const fault of ["missing binary", "read-only store"] as const)
    platformTest(
      `${fault}: every stop kind (one past its deadline) x one or two starts while it lasts: once it clears, the rows are what ran, in order, none doubled`,
      Effect.gen(function* () {
        const found: Array<unknown> = []
        const wanted: Array<unknown> = []
        for (const stop of STOPS)
          for (const restarts of [1, 2]) {
            const { rows, ran, kept, bad, left, spec } = yield* play(fault, stop, restarts)
            found.push({ stop, restarts, rows, said: kept, bad, left, spec })
            // A stop the process hears says, as it begins, how many it kept; a kill cannot. A torn last line is no bad line.
            wanted.push({ stop, restarts, rows: ran, said: kept.map(() => SAYS.includes(stop)), bad: false, left: "", spec: "conforms" })
          }
        expect(found).toEqual(wanted)
      }),
      hangGuard("process-tree"),
    )

  platformTest(
    "a journal that cannot be written: the status says so with the cause, a stop counts the kept writes lost (never kept), and a live server still lands them",
    Effect.gen(function* () {
      const found: Array<unknown> = []
      const wanted: Array<unknown> = []
      for (const stop of ["clean", "SIGTERM", "past deadline", "SIGKILL"] as const) {
        const { dir, store, alpha, readOnly } = yield* scratchStore
        // The journal's path is a directory: no line can be appended to it.
        const journal = `${dir}/state`
        yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(journal))
        yield* readOnly
        const lines = yield* start([LEDGER_BINARY, store, journal, alpha, "ses_a", "ses_b"], stop, () => Effect.succeed(true))
        const down = lines.filter((line) => line.startsWith("down: "))
        found.push({
          stop,
          down: down.map((line) => line.includes(`; its journal ${journal} cannot be written: `)),
          lost: lines.some((line) => line.includes(`2 ${LOST_LINE}`)),
          kept: lines.some((line) => line.includes(KEPT_LINE)),
        })
        wanted.push({ stop, down: [true], lost: SAYS.includes(stop), kept: false })
      }
      // Alive while the store clears: the writes held in memory land.
      const { dir, store, alpha, readOnly, writable, rows } = yield* scratchStore
      yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(`${dir}/state`))
      yield* readOnly
      yield* start([LEDGER_BINARY, store, `${dir}/state`, alpha, "ses_a", "ses_b"], "until landed", () => Effect.map(rows, (now) => now.length >= 2), writable)
      found.push({ live: yield* rows })
      wanted.push({ live: ["ses_a", "ses_b"] })
      expect(found).toEqual(wanted)
    }),
    hangGuard("process-tree"),
  )

  platformTest(
    "3 step starts and 12 000 writes kept in a fault: the step roots read as down, not without them; the 2 003 oldest other writes dropped, never a step start; one line at the first drop, one count when the ledger takes writes again, one status cause",
    Effect.gen(function* () {
      const { dir, store, alpha, readOnly, writable, rows } = yield* scratchStore
      yield* readOnly
      // Stopped once the ledger takes writes again and has said the episode's count: the rest stay journaled.
      const lines = yield* start([LEDGER_BINARY, store, `${dir}/journal.jsonl`, alpha, "--steps", "3", "--count", "12000"], "until landed", (out) => Effect.succeed(out.some((line) => line.includes("kept ledger writes were dropped"))), writable)
      const landed = yield* rows
      const left = yield* Effect.flatMap(LedgerJournal.at(`${dir}/journal.jsonl`), (journal) => journal.load)
      expect({
        first: lines.filter((line) => line.includes("past the journal's cap of 10000: the oldest are dropped")).length,
        counted: lines.filter((line) => line.includes("kept ledger writes were dropped")).map((line) => line.includes("orchestrate: 2003 kept ledger writes were dropped, the oldest past the journal's cap of 10000")),
        // Read while the store takes no writes: the starts are only journaled, and the read says the ledger is down
        // (retention keeps every tree, as ledger-unread) rather than answer without them.
        roots: lines.filter((line) => line.startsWith("roots: ")).map((line) => line.startsWith("roots: unread the ledger failed session-report: StoreFailed")),
        // Never dropped: landed, or still journaled when the stop came (it comes at the count line, as landing goes on).
        steps: [...new Set([...landed, ...left.pending.map((kept) => kept.id.split(":")[1])])].filter((id) => id.startsWith("ses_child")).sort(),
        down: lines.filter((line) => line.startsWith("down: ")).map((line) => line.endsWith("; the oldest kept writes are dropped past the journal's cap of 10000")),
        oldest: landed.at(0),
        // Landed or still journaled (one landing as the stop came may be both): the 9 997 newest of the rest, each once.
        kept: new Set([...landed, ...left.pending.map((kept) => kept.id.split(":")[1])].filter((id) => id.startsWith("ses_n"))).size,
        newest: left.pending.at(-1)?.id,
      }).toEqual({
        first: 1,
        counted: [true],
        down: [true],
        roots: [true],
        steps: ["ses_child0", "ses_child1", "ses_child2"],
        oldest: "ses_child0",
        kept: LedgerJournal.JOURNAL_CAP - 3,
        newest: "session:ses_n11999:1:call",
      })
    }),
    hangGuard("process-tree"),
  )
})
