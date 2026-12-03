// The ledger over the real binary: the LedgerStore laws on a store in a scratch dir, and what it does when it cannot
// answer. The laws' real half needs the binary (`ORCHESTRATE_BIN`, else ~/.local/bin/orchestrate); without it they
// skip by name, loudly. No test here opens the host's ledger: every layer names a scratch store, and the one that
// names none shows it is refused under test.
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { env, file, spawnSync } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Context, Duration, Effect, Exit, FileSystem, Layer, Option, Schedule, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { ledgerStoreLaws } from "../laws.ts"
import * as Ledger from "../ledger-store.ts"
import { LedgerStore } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const BIN = Option.getOrElse(Option.fromUndefinedOr(env.ORCHESTRATE_BIN), () => `${Option.getOrElse(Option.fromUndefinedOr(env.HOME), () => "/nonexistent/loop-probe-x")}/.local/bin/orchestrate`)
/** Whether the binary is there: a missing file reads as size 0. */
const real = file(BIN).size > 0 && ledgerKnowsProjects(BIN)
const MISSING = "/nonexistent/loop-probe-x/orchestrate"

/** The project every store here is read and written as: a checkout beside the store, its origin registered there. */
const LAW_PROJECT = "law-repo"

/**
 * The checkout a ledger on `store` is used from: one in `LAW_PROJECT`, registered on the store when the real binary is
 * here (a store no binary opens needs none, and a missing one is the point of its test).
 */
const checkoutFor = (store: Option.Option<string>): string =>
  Option.match(store, {
    onNone: () => "/nonexistent/loop-probe-x",
    onSome: (path) => {
      const dir = path.slice(0, path.lastIndexOf("/"))
      if (real) ledgerProject(path, LAW_PROJECT, BIN)
      return checkoutAt(`${dir}/${LAW_PROJECT}`, projectRemote(LAW_PROJECT))
    },
  })

const ledgerAt = (binary: string, store: Option.Option<string>, retryMs: number = ProcessLedgerStore.DEFAULTS.retryMs) =>
  Layer.unwrap(Effect.sync(() => ProcessLedgerStore.layer({ binary, store, retryMs, callMs: 5_000, journal: Option.none<string>() }, checkoutFor(store)))).pipe(Layer.provide(BunServices.layer))

const scratch = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "ledger-law-" }))

if (real)
  ledgerStoreLaws(
    "the orchestrate binary's LedgerStore",
    Effect.map(scratch, (dir) => ledgerAt(BIN, Option.some(`${dir}/ledger.db`))).pipe(Effect.provide(BunServices.layer), Effect.orDie),
  )
else test.skip(`SKIPPED the real half of the LedgerStore laws: no orchestrate binary at ${BIN}`, () => {})

/** What a ledger that cannot answer does: a write and `settled` return, a read fails with the reason, `down` says it. */
const downWith = (layer: Layer.Layer<LedgerStore>) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    yield* store.write([Ledger.sessionReport("ses_down", 1, "call", { parent: "ses_root", agent: "worker" })])
    yield* store.settled
    const read = yield* store.sessions(Ledger.sessionsWhere({ parent: "ses_root" })).pipe(Effect.flip)
    return { read: read.reason, down: yield* store.down }
  }).pipe(Effect.provide(layer))

/** A write while `binary` is missing, a read that says so, then the binary put there: the rows once the write lands. */
const lateBinary = (binary: string, store: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const ledger = yield* LedgerStore
    yield* ledger.write([Ledger.sessionReport("ses_late", 1, "call", { parent: "ses_root", agent: "worker" })])
    expect((yield* ledger.sessions(Ledger.sessionsWhere({ parent: "ses_root" })).pipe(Effect.flip)).reason).toContain("no orchestrate binary")
    yield* fs.symlink(BIN, binary)
    return yield* ledger.settled.pipe(
      Effect.andThen(ledger.sessions(Ledger.sessionsWhere({ parent: "ses_root" }))),
      Effect.filterOrFail((found) => found.length > 0, () => "not yet"),
      Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 }),
    )
  }).pipe(Effect.provide(ledgerAt(binary, Option.some(store), 100)))

/** The first read of a ledger whose binary is `dir`'s, on `dir`'s store, and whether it is down after. */
const firstRead = (dir: string) =>
  Effect.flatMap(LedgerStore, (store) => Effect.all([store.sessions(Ledger.sessionsWhere({ parent: "ses_root" })), store.down])).pipe(
    Effect.provide(ledgerAt(`${dir}/orchestrate`, Option.some(`${dir}/ledger.db`))),
  )

describe("a store another process is opening", () => {
  platformTest(
    "a busy answer at the start is tried again at once: the first read answers, and the ledger is not down",
    Effect.gen(function* () {
      if (!real) return
      const fs = yield* FileSystem.FileSystem
      const dir = yield* scratch
      const binary = `${dir}/orchestrate`
      // Busy on its first two starts, as a store another process opens at that moment answers; then the binary itself.
      yield* fs.writeFileString(
        binary,
        `#!/bin/sh\nn=$(cat "${dir}/starts" 2>/dev/null || echo 0)\necho $((n + 1)) > "${dir}/starts"\nif [ "$n" -lt 2 ]; then echo "orchestrate: open ${dir}/ledger.db failed: open busy: database is locked (5) (SQLITE_BUSY)" >&2; exit 1; fi\nexec "${BIN}" "$@"\n`,
      )
      yield* fs.chmod(binary, 0o755)
      const rows = yield* firstRead(dir)
      expect([...rows, (yield* fs.readFileString(`${dir}/starts`)).trim()]).toEqual([[], Option.none(), "3"])
    }),
    hangGuard("local-pair"),
  )
})

/** A read interrupted while the child starts, then a read that waits: the second's rows and whether the ledger is down. */
const interruptedThenRead = (dir: string) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    const read = store.sessions(Ledger.sessionsWhere({ parent: "ses_root" }))
    yield* Effect.timeoutOption(read, Duration.millis(50))
    return [yield* read, yield* store.down]
  }).pipe(Effect.provide(ledgerAt(`${dir}/orchestrate`, Option.some(`${dir}/ledger.db`))))

describe("a caller interrupted while the child starts", () => {
  platformTest(
    "leaves the start running: the next caller waits on it, and one child opens the store",
    Effect.gen(function* () {
      if (!real) return
      const fs = yield* FileSystem.FileSystem
      const dir = yield* scratch
      // Slow to start, as a loaded host is: a caller's timeout ends before the child answers.
      yield* fs.writeFileString(
        `${dir}/orchestrate`,
        `#!/bin/sh\nn=$(cat "${dir}/starts" 2>/dev/null || echo 0)\necho $((n + 1)) > "${dir}/starts"\nsleep 0.4\nexec "${BIN}" "$@"\n`,
      )
      yield* fs.chmod(`${dir}/orchestrate`, 0o755)
      const answer = yield* interruptedThenRead(dir)
      expect([...answer, (yield* fs.readFileString(`${dir}/starts`)).trim()]).toEqual([[], Option.none(), "1"])
    }),
    hangGuard("local-pair"),
  )
})

describe("one ledger per server process", () => {
  platformTest(
    "every plugin and location naming one binary and store gets the one client, made once, whichever builds it first",
    Effect.gen(function* () {
      const dir = yield* scratch
      const config = { binary: MISSING, store: Option.some(`${dir}/ledger.db`), ...ProcessLedgerStore.DEFAULTS, journal: Option.none<string>() }
      const build = ProcessLedgerStore.sharedClient(config)
      const [first, second, third] = yield* Effect.all([build, build, build], { concurrency: 3 })
      const other = yield* ProcessLedgerStore.sharedClient({ ...config, store: Option.some(`${dir}/other.db`) })
      expect([first === second, second === third, other === first]).toEqual([true, true, false])
    }),
    hangGuard("local-pair"),
  )


  platformTest(
    "the last holder's end closes the client: a caller after it gets a new one",
    Effect.gen(function* () {
      const dir = yield* scratch
      const config = { binary: MISSING, store: Option.some(`${dir}/ledger.db`), ...ProcessLedgerStore.DEFAULTS, journal: Option.none<string>() }
      const hold = (scope: Scope.Scope) => ProcessLedgerStore.sharedClient(config).pipe(Effect.provideService(Scope.Scope, scope))
      const [one, two] = [yield* Scope.make(), yield* Scope.make()]
      const first = yield* hold(one)
      expect(yield* hold(two)).toBe(first)
      yield* Scope.close(one, Exit.void)
      yield* Scope.close(two, Exit.void)
      expect(yield* hold(yield* Scope.make())).not.toBe(first)
    }),
    hangGuard("local-pair"),
  )
})

describe("a caller's end keeps its writes", () => {
  platformTest(
    "a write and then the caller's scope closed at once: the row is in the store when the close returns",
    Effect.gen(function* () {
      if (!real) return
      const dir = yield* scratch
      const scope = yield* Scope.make()
      const store = Option.some(`${dir}/ledger.db`)
      const built = yield* Layer.buildWithScope(ProcessLedgerStore.shared({ binary: BIN, store, ...ProcessLedgerStore.DEFAULTS, journal: Option.none<string>() }, checkoutFor(store)).pipe(Layer.provide(BunServices.layer)), scope)
      yield* Context.get(built, LedgerStore).write([Ledger.sessionReport("ses_kept", 1, "call", { parent: "ses_root", agent: "worker" })])
      yield* Scope.close(scope, Exit.void)
      // Read through the binary, as any reader does: a reader of the file itself races the child's last checkpoint as it ends.
      const read = spawnSync([BIN, "--store", `${dir}/ledger.db`, "query", "-sql", "SELECT id FROM sessions"], { stdout: "pipe" })
      expect(read.stdout.toString()).toContain('"value":"ses_kept"')
    }),
    hangGuard("local-pair"),
  )
})

describe("a ledger's child ends with it", () => {
  platformTest(
    "closing the store's scope ends its child at once: it reads its stdin's end, and no shutdown waits on it",
    Effect.gen(function* () {
      if (!real) return
      const dir = yield* scratch
      const scope = yield* Scope.make()
      const built = yield* Layer.buildWithScope(ledgerAt(BIN, Option.some(`${dir}/ledger.db`)), scope)
      const store = Context.get(built, LedgerStore)
      yield* store.write([Ledger.sessionReport("ses_open", 1, "call", { parent: "ses_root", agent: "worker" })])
      yield* store.settled
      const began = yield* Clock.currentTimeMillis
      yield* Scope.close(scope, Exit.void)
      expect((yield* Clock.currentTimeMillis) - began).toBeLessThan(900)
    }),
    hangGuard("local-pair"),
  )
})

describe("a ledger that cannot answer fails nothing", () => {
  platformTest(
    "a missing binary: the write is queued, the read says why",
    Effect.gen(function* () {
      const dir = yield* scratch
      const seen = yield* downWith(ledgerAt(MISSING, Option.some(`${dir}/ledger.db`)))
      expect(seen.read).toContain(`no orchestrate binary runs at ${MISSING}`)
      expect(seen.down).toEqual(Option.some(seen.read))
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a store at a newer schema: the binary refuses it, and the read says so",
    Effect.gen(function* () {
      if (!real) return
      const dir = yield* scratch
      const future = new Database(`${dir}/future.db`, { create: true })
      future.run("PRAGMA user_version = 99")
      future.run("CREATE TABLE kept (a)")
      future.close()
      const seen = yield* downWith(ledgerAt(BIN, Option.some(`${dir}/future.db`)))
      expect(seen.read).toContain("incompatible sqlite user_version 99")
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "under test, a ledger that names no store starts no binary",
    Effect.gen(function* () {
      const seen = yield* downWith(ledgerAt(BIN, Option.none()))
      expect(seen.read).toBe("a test names no ledger store, so none is opened")
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a write queued while the binary is missing lands once it is there",
    Effect.gen(function* () {
      if (!real) return
      const dir = yield* scratch
      const rows = yield* lateBinary(`${dir}/orchestrate`, `${dir}/ledger.db`)
      expect(rows.map((row) => [row.id, row.agent])).toEqual([["ses_late", Option.some("worker")]])
    }),
    hangGuard("local-fixture"),
  )
})
