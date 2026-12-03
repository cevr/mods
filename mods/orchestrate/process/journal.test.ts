// The ledger's kept writes outlive the process that kept them (ledger-journal.ts): over the real binary on a scratch
// store, a server (tests/ledger-journal.driver.ts, a process of its own) keeps its writes through a store fault, stops
// (cleanly, by SIGTERM, by SIGKILL, or killed mid-way through a journal line, whose torn line is skipped), starts again
// while the fault lasts and keeps more; once the fault clears, the next start lands them all: the store's rows are
// what ran, in the order it ran, none doubled. Past the journal's cap the oldest are dropped, counted once.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Ref, Schedule, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as Ledger from "../ledger-store.ts"
import { LedgerStore } from "../service.ts"
import * as LedgerJournal from "./ledger-journal.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const MISSING = "/nonexistent/loop-probe-x/orchestrate"
const STOPS = ["clean", "SIGTERM", "SIGKILL", "torn"] as const
type Stop = (typeof STOPS)[number]
/** How each stop ends the process: a clean stop is the host's interrupt; a torn journal line is a kill mid-way. */
const SIGNALS = { clean: "SIGINT", SIGTERM: "SIGTERM", SIGKILL: "SIGKILL", torn: "SIGKILL", "until landed": "SIGINT" } as const
type Fault = "missing binary" | "read-only store"

const driverPath = Effect.gen(function* () {
  const path = yield* Path.Path
  const here = yield* path.fromFileUrl(new URL(import.meta.url))
  return path.join(path.dirname(path.dirname(path.dirname(path.dirname(here)))), "tests/ledger-journal.driver.ts")
})

/** One start of the server: it keeps `ids` (a session start each), says "written", and is stopped as `stop` says. */
const start = (args: ReadonlyArray<string>, stop: Stop | "until landed", landed: Effect.Effect<boolean>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const out = yield* Ref.make<ReadonlyArray<string>>([])
      const handle = yield* spawner.spawn(ChildProcess.make("bun", [yield* driverPath, ...args], { forceKillAfter: "5 seconds" }))
      const lines = (stream: typeof handle.stdout) =>
        stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach((line) => Ref.update(out, (now) => [...now, line])), Effect.ignore, Effect.forkScoped)
      const readers = [yield* lines(handle.stdout), yield* lines(handle.stderr)]
      yield* Ref.get(out).pipe(Effect.repeat({ until: (now) => now.includes("written"), schedule: Schedule.spaced("50 millis"), times: 300 }))
      if (stop === "until landed") yield* landed.pipe(Effect.repeat({ until: (yes) => yes, schedule: Schedule.spaced("100 millis"), times: 50 }))
      yield* handle.kill({ killSignal: SIGNALS[stop] }).pipe(Effect.ignore)
      yield* handle.exitCode.pipe(Effect.ignore)
      yield* Effect.forEach(readers, (reader) => Fiber.await(reader), { discard: true })
      return yield* Ref.get(out)
    }),
  )

/** One fault kept through `restarts` starts, each stopped as `stop`; then cleared: the session ids the store holds, in order. */
const play = (fault: Fault, stop: Stop, restarts: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-journal-" })
    const store = `${dir}/ledger.db`
    const journal = `${dir}/state/ledger-journal.jsonl`
    const failed = ledgerProject(store, "alpha")
    if (Option.isSome(failed)) return yield* Effect.die(failed.value)
    const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
    const storeFiles = [store, `${store}-shm`, `${store}-wal`]
    if (fault === "read-only store") yield* Effect.forEach(storeFiles, (file) => Effect.ignore(fs.chmod(file, 0o444)), { discard: true })
    const binary = { "missing binary": MISSING, "read-only store": LEDGER_BINARY }[fault]
    const ran: Array<string> = []
    const said: Array<ReadonlyArray<string>> = []
    for (let n = 0; n < restarts; n++) {
      const ids = [`ses_${n}_a`, `ses_${n}_b`]
      ran.push(...ids)
      said.push(yield* start([binary, store, journal, alpha, ...ids], stop, Effect.succeed(true)))
      // Killed while it wrote a line: the journal ends in half of one.
      if (stop === "torn") yield* fs.writeFileString(journal, '{"k":"kept","id":"session:ses_torn:1:call","cwd":"', { flag: "a" })
    }
    if (fault === "read-only store") yield* Effect.forEach(storeFiles, (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
    const rows = spawner
      .string(ChildProcess.make(LEDGER_BINARY, ["--store", store, "query", "-sql", "SELECT command_id FROM commands WHERE command_id LIKE 'session:%' ORDER BY rowid"], { forceKillAfter: "5 seconds" }))
      .pipe(
        Effect.map((text) => [...text.matchAll(/session:([^:"]+):/g)].flatMap((match) => match.slice(1))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
    yield* start([LEDGER_BINARY, store, journal, alpha], "until landed", Effect.map(rows, (now) => now.length >= ran.length))
    const kept = said.map((lines) => lines.some((line) => line.includes("ledger writes kept for the next start")))
    return { rows: yield* rows, ran, kept, left: yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => "")) }
  })

if (!real) test.skip(`SKIPPED the journal law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("the ledger's kept writes outlive the process", () => {
  for (const fault of ["missing binary", "read-only store"] as const)
    platformTest(
      `${fault}: every stop kind x one or two starts while it lasts: once it clears, the rows are what ran, in order, none doubled`,
      Effect.gen(function* () {
        const found: Array<unknown> = []
        const wanted: Array<unknown> = []
        for (const stop of STOPS)
          for (const restarts of [1, 2]) {
            const { rows, ran, kept, left } = yield* play(fault, stop, restarts)
            found.push({ stop, restarts, rows, said: kept, left })
            // A stop that runs its finalizers says how many it kept; a kill cannot.
            const says = stop === "clean" || stop === "SIGTERM"
            wanted.push({ stop, restarts, rows: ran, said: kept.map(() => says), left: "" })
          }
        expect(found).toEqual(wanted)
      }),
      hangGuard("process-tree"),
    )

  platformTest(
    "past the journal's cap the oldest kept writes are dropped, counted in the status once",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-journal-cap-" })
      const journal = `${dir}/ledger-journal.jsonl`
      const config = { binary: MISSING, store: Option.some(`${dir}/ledger.db`), retryMs: 60_000, callMs: 5_000, journal: Option.some(journal) }
      const scope = yield* Scope.make()
      const ledger = Context.get(yield* Layer.buildWithScope(ProcessLedgerStore.layer(config, dir).pipe(Layer.provide(BunServices.layer)), scope), LedgerStore)
      const total = LedgerJournal.JOURNAL_CAP + 3
      yield* ledger.write(Array.from({ length: total }, (_, n) => Ledger.sessionReport(`ses_${n}`, 1, "call", { started: "2026-12-03T10:00:00.000Z" })))
      const first = yield* ledger.down
      const second = yield* ledger.down
      yield* Scope.close(scope, Exit.void)
      const left = yield* Effect.flatMap(LedgerJournal.at(journal), (kept) => kept.load)
      expect({
        first: Option.getOrElse(first, () => ""),
        second: Option.exists(second, (why) => why.includes("dropped")),
        left: left.length,
        oldest: left.slice(0, 1).map((kept) => kept.id),
      }).toEqual({
        first: `3 kept ledger writes were dropped, the oldest past the journal's cap of ${LedgerJournal.JOURNAL_CAP}`,
        second: false,
        left: LedgerJournal.JOURNAL_CAP,
        oldest: ["session:ses_3:1:call"],
      })
    }),
    hangGuard("local-pair"),
  )
})
