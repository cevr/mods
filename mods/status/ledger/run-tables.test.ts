// @reads all
// @reads-reason runs the host's orchestrate binary on a scratch store, and tests git worktrees
// The status mod's RunTables on the host's ledger: the RunTables laws (mods/status/laws.ts) on the real binary over a
// scratch store seeded with unit-open and unit-plan, the adapter's projection of states and verdicts over the memory
// ledger (memory/ledger-calls.ts), and the same projection on the real binary.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { spawnSync } from "bun"
import { Array as Arr, DateTime, Effect, Layer, Match, Option, Order } from "effect"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { localTestPaths, parentEnv, scratch as scratchDir } from "../../../tests/scratch.ts"
import { runTablesLaws, type SeedRun } from "../laws.ts"
import * as MemoryLedger from "../memory/ledger-calls.ts"
import { type RunTable, unitsOf } from "../run-table.ts"
import { RunTables } from "../service.ts"
import * as LedgerRunTables from "./run-tables.ts"

const { join, writeFileSync } = localTestPaths

const memoryLayer = (ledger: MemoryLedger.MemoryRunLedger) => LedgerRunTables.layer.pipe(Layer.provide(MemoryLedger.layer(ledger)))

describe("ledger RunTables (in-memory LedgerCalls)", () => {
  const sampleState = (): MemoryLedger.MemoryRunLedger => ({
    ...MemoryLedger.empty(),
    projects: new Map([["/repo", "demo"]]),
    units: [
      {
        repo: "demo",
        run: "fresh",
        id: "alpha",
        status: "open",
        phase: "implement",
        round: 2,
        head: Option.none(),
        landed: Option.none(),
        updatedAt: "2026-12-05T10:00:00Z",
      },
      {
        repo: "demo",
        run: "fresh",
        id: "beta",
        status: "closed",
        phase: "new",
        round: 0,
        head: Option.none(),
        landed: Option.none(),
        updatedAt: "2026-12-05T09:00:00Z",
      },
      {
        repo: "demo",
        run: "port",
        id: "gamma",
        status: "accepted",
        phase: "verify",
        round: 1,
        head: Option.some("abcdef1234567"),
        landed: Option.none(),
        updatedAt: "2026-12-05T11:00:00Z",
      },
      {
        repo: "demo",
        run: "port",
        id: "delta",
        status: "landed",
        phase: "verify",
        round: 1,
        head: Option.some("1111111222222"),
        landed: Option.some("9999999888888"),
        updatedAt: "2026-12-05T12:00:00Z",
      },
    ],
    handBacks: [{ repo: "demo", run: "fresh", unitId: "alpha", role: "verifier", round: 2, verdict: "changes" }],
    verifications: [{ repo: "demo", run: "port", round: 1, verdict: Option.some("accepted"), units: ["gamma"], updatedAt: "2026-12-05T11:00:00Z" }],
  })

  effectTest(
    "lists each run's moving units, open past new and accepted, with verifier verdicts; landed and closed units are left out",
    RunTables.use((tables) => tables.list("/repo")).pipe(
      Effect.map((listed) => {
        expect(listed.unreadable).toEqual([])
        expect(listed.runs.map((run) => ({ name: run.name, units: unitsOf(run.table) }))).toEqual([
          {
            name: "fresh",
            units: [
              { unit: "alpha", state: "implement", round: "2", since: "2026-12-05T10:00:00Z", verdict: "changes r2" },
            ],
          },
          {
            name: "port",
            units: [
              { unit: "gamma", state: "verify", round: "1", since: "2026-12-05T11:00:00Z", verdict: "accepted r1" },
            ],
          },
        ])
      }),
      Effect.provide(memoryLayer(sampleState())),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an empty repository and a directory outside any known project have no runs",
    Effect.all([
      RunTables.use((tables) => tables.list("/empty-repo")),
      RunTables.use((tables) => tables.list("/outside")),
    ]).pipe(
      Effect.map(([emptyListed, outsideListed]) => {
        expect(emptyListed).toEqual({ runs: [], unreadable: [] })
        expect(outsideListed).toEqual({ runs: [], unreadable: [] })
      }),
      Effect.provide(memoryLayer({ ...MemoryLedger.empty(), projects: new Map([["/empty-repo", "empty-proj"]]) })),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an unavailable ledger fails with RunsUnreadable saying why",
    RunTables.use((tables) => tables.list("/repo")).pipe(
      Effect.flip,
      Effect.map((err) => {
        expect(err._tag).toBe("RunsUnreadable")
        expect(err.message).toContain("no orchestrate binary runs")
      }),
      Effect.provide(memoryLayer({ ...MemoryLedger.empty(), unreadable: Option.some("no orchestrate binary runs") })),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a binary missing a required tool fails with RunsUnreadable saying why",
    RunTables.use((tables) => tables.list("/repo")).pipe(
      Effect.flip,
      Effect.map((err) => {
        expect(err._tag).toBe("RunsUnreadable")
        expect(err.message).toContain("project-resolve")
      }),
      Effect.provide(memoryLayer({ ...MemoryLedger.empty(), missingTools: ["project-resolve"] })),
    ),
    hangGuard("in-memory"),
  )
})

// ── The real binary ──

const BIN = LEDGER_BINARY
const real = ledgerKnowsProjects()

const scratch = Effect.acquireRelease(
  Effect.sync(() => scratchDir("status-ledger-run-tables-")),
  (dir) => Effect.sync(() => dir[Symbol.dispose]()),
)

const cli = (dir: string, store: string, args: ReadonlyArray<string>) => {
  const ran = spawnSync([BIN, "--store", store, ...args], { cwd: dir, env: { ...parentEnv, HOME: dir }, stdout: "pipe", stderr: "pipe" })
  return Option.liftPredicate(`${args[0]} failed: ${ran.stderr.toString()}`, () => ran.exitCode !== 0)
}

const seedStore = (dir: string, store: string, calls: ReadonlyArray<ReadonlyArray<string>>) =>
  Effect.forEach(calls, (args) => Option.match(cli(dir, store, args), { onNone: () => Effect.void, onSome: (why) => Effect.die(why) }), { discard: true })

const realLayer = (store: string, binary: string, directory: string) =>
  LedgerRunTables.layer.pipe(Layer.provide(ProcessLedgerStore.callsLayer({ binary, store: Option.some(store), directory })), Layer.provide(BunServices.layer))

const withReal = (store: string, binary: string, directory: string, body: Effect.Effect<void, unknown, RunTables>) =>
  Effect.scoped(body).pipe(Effect.provide(realLayer(store, binary, directory)))

/** A scratch store of project `key` holding `runs` as `unit-open` then `unit-plan` leave them, and a checkout of it. */
const seeded = (key: string, runs: ReadonlyArray<SeedRun>) =>
  Effect.gen(function* () {
    const dir = (yield* scratch).path
    const store = join(dir, "ledger.db")
    const repo = checkoutAt(join(dir, "repo"), projectRemote(key))
    const failed = ledgerProject(store, key, BIN)
    if (Option.isSome(failed)) return yield* Effect.die(failed.value)
    yield* seedStore(
      dir,
      store,
      runs.flatMap((run) =>
        run.units.flatMap((unit) => [
          ["unit-open", "-actor", "test", "-command-id", `o-${run.name}-${unit.unit}`, "-repo", key, "-run", run.name, "-id", unit.unit, "-title", unit.unit, "-requires", "verify"],
          ["unit-plan", "-actor", "test", "-command-id", `p-${run.name}-${unit.unit}`, "-repo", key, "-run", run.name, "-id", unit.unit, "-phase", unit.phase, "-round", String(unit.round)],
        ]),
      ),
    )
    return { dir, store, repo }
  })

if (real)
  runTablesLaws("ledger RunTables", (runs) =>
    Effect.gen(function* () {
      const { dir, store, repo } = yield* seeded("status-run-tables-laws", runs)
      return {
        layer: realLayer(store, BIN, repo),
        repository: repo,
        outside: join(dir, "outside"),
        // Every run of a project is in the host's one store: a store that is no database fails every read, naming it.
        spoil: Effect.sync(() => {
          writeFileSync(store, "not a ledger: spoiled by the RunTables laws\n".repeat(200))
          return store
        }),
        spoilRun: Option.none(),
      }
    }),
  )

if (!real) test.skip(`SKIPPED ledger RunTables real binary: no orchestrate binary at ${BIN}`, () => {})

describe.skipIf(!real)("ledger RunTables on the real binary", () => {
  effectTest(
    "reads unit-open, unit-plan, hand-back-record, unit-accept, unit-landed-observed and unit-close across runs and worktrees",
    Effect.scoped(
      Effect.gen(function* () {
        const dir = (yield* scratch).path
        const store = join(dir, "ledger.db")
        const repo = checkoutAt(join(dir, "repo"), projectRemote("status-run-tables-law"))
        const failed = ledgerProject(store, "status-run-tables-law", BIN)
        if (Option.isSome(failed)) return yield* Effect.die(failed.value)
        const tree = join(dir, "tree")
        const wt = spawnSync(["git", "-C", repo, "worktree", "add", "-q", "-b", "wt", tree], { stdout: "pipe", stderr: "pipe" })
        if (wt.exitCode !== 0) return yield* Effect.die(wt.stderr.toString())

        yield* seedStore(dir, store, [
          ["unit-open", "-actor", "test", "-command-id", "o1", "-repo", "status-run-tables-law", "-run", "fresh", "-id", "alpha", "-title", "alpha", "-requires", "verify"],
          ["unit-plan", "-actor", "test", "-command-id", "p1", "-repo", "status-run-tables-law", "-run", "fresh", "-id", "alpha", "-phase", "implement", "-round", "2"],
          ["hand-back-record", "-actor", "test", "-command-id", "h1", "-repo", "status-run-tables-law", "-run", "fresh", "-unit", "alpha", "-role", "verifier", "-round", "2", "-verdict", "changes", "-document", "fix"],
          ["unit-open", "-actor", "test", "-command-id", "o1b", "-repo", "status-run-tables-law", "-run", "fresh", "-id", "dropped-u", "-title", "dropped-u", "-requires", "verify"],
          ["unit-close", "-actor", "test", "-command-id", "c1b", "-repo", "status-run-tables-law", "-run", "fresh", "-id", "dropped-u", "-close", "dropped", "-reason", "obsolete"],
          ["unit-open", "-actor", "test", "-command-id", "o2", "-repo", "status-run-tables-law", "-run", "port", "-id", "wake", "-title", "wake", "-requires", "verify"],
          ["unit-plan", "-actor", "test", "-command-id", "p2", "-repo", "status-run-tables-law", "-run", "port", "-id", "wake", "-phase", "verify", "-round", "1"],
          ["receipt-record", "-actor", "test", "-command-id", "r2", "-repo", "status-run-tables-law", "-run", "port", "-id", "wake", "-kind", "verify", "-command", "bun test", "-head", "1111111", "-exit-code", "0", "-exit-lines", "ok"],
          ["unit-accept", "-actor", "test", "-command-id", "a2", "-repo", "status-run-tables-law", "-run", "port", "-id", "wake", "-head", "1111111"],
          ["unit-open", "-actor", "test", "-command-id", "o3", "-repo", "status-run-tables-law", "-run", "port", "-id", "done", "-title", "done", "-requires", "verify"],
          ["unit-landed-observed", "-actor", "test", "-command-id", "l3", "-repo", "status-run-tables-law", "-run", "port", "-id", "done", "-head", "abcdef1234567", "-commit", "fedcba9876543"],
        ])

        yield* withReal(
          store,
          BIN,
          repo,
          Effect.gen(function* () {
            const tables = yield* RunTables
            const fromRepo = yield* tables.list(repo)
            const fromTree = yield* tables.list(tree)
            expect(fromRepo.unreadable).toEqual([])
            expect(fromRepo.runs.map((run) => run.name)).toEqual(["fresh", "port"])
            expect(
              Option.match(Arr.get(fromRepo.runs, 0), {
                onNone: () => [],
                onSome: (run) => unitsOf(run.table).map((unit) => [unit.unit, unit.state, unit.round, Option.fromUndefinedOr(unit.verdict)]),
              }),
            ).toEqual([["alpha", "implement", "2", Option.some("changes r2")]])
            expect(
              Option.match(Arr.get(fromRepo.runs, 1), {
                onNone: () => [],
                onSome: (run) => unitsOf(run.table).map((unit) => [unit.unit, unit.state, Option.fromUndefinedOr(unit.verdict)]),
              }),
            ).toEqual([["wake", "verify", Option.some("accepted r1")]])
            expect(fromTree).toEqual(fromRepo)

            const outside = join(dir, "outside")
            const outsideListed = yield* tables.list(outside)
            expect(outsideListed).toEqual({ runs: [], unreadable: [] })
          }),
        )
      }),
    ),
    hangGuard("process-fixture"),
  )

  effectTest(
    "a missing ledger binary fails with RunsUnreadable saying why",
    Effect.scoped(
      Effect.gen(function* () {
        const dir = (yield* scratch).path
        yield* withReal(
          join(dir, "ledger.db"),
          "/nonexistent/loop-probe-x/orchestrate",
          dir,
          RunTables.use((tables) => tables.list(dir)).pipe(
            Effect.flip,
            Effect.map((failure) => {
              expect(failure._tag).toBe("RunsUnreadable")
              expect(failure.message).toContain("/nonexistent/loop-probe-x/orchestrate")
            }),
          ),
        )
      }),
    ),
    hangGuard("process-fixture"),
  )
})
// ── The file-era rule, over generated unit histories ──

/** How a generated unit's history ends after its plans: still open, accepted, landed, closed, or accepted then landed. */
type End = "open" | "accept" | "land" | "close" | "accept-land"
const ENDS: ReadonlyArray<End> = ["open", "accept", "land", "close", "accept-land"]
/** The phases a unit moves to (a unit only opened stays `new`). */
const MOVES = ["implement", "verify", "waiting", "stuck"] as const

interface History {
  readonly run: string
  readonly unit: string
  readonly plans: ReadonlyArray<readonly [string, number]>
  readonly end: End
}

/** A small seeded generator (mulberry32): the same seed, the same histories. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return (((x ^ (x >>> 14)) >>> 0) % below)
  }
}

const historiesOf = (seed: number): ReadonlyArray<History> => {
  const random = randomOf(seed)
  return Array.from({ length: 10 }, (_, n) => ({
    run: `run${random(2)}`,
    unit: `u${n}`,
    plans: Array.from({ length: random(3) }, (_, round) => [MOVES[random(MOVES.length)] ?? "implement", round + 1] as const),
    end: ENDS[random(ENDS.length)] ?? "open",
  }))
}

/** The round an accept plans its unit to verify at: the one after its last plan. */
const acceptRound = (history: History) => history.plans.length + 1

/**
 * The file-era rule (the orchestrate skill's status.ts, default table): a unit is shown when it has a log (it moved: a
 * plan or an accept) and its log's last state is not closed (merged or dropped); its state is that last state.
 */
const fileEra = (histories: ReadonlyArray<History>) => {
  const shown = histories.flatMap((history) => {
    const moved = history.plans.length > 0 || history.end === "accept" || history.end === "accept-land"
    const closed = history.end === "land" || history.end === "close" || history.end === "accept-land"
    if (!moved || closed) return []
    if (history.end === "accept") return [{ run: history.run, unit: history.unit, state: "verify", round: String(acceptRound(history)) }]
    const [phase, round] = history.plans.at(-1) ?? ["new", 0]
    return [{ run: history.run, unit: history.unit, state: phase, round: String(round) }]
  })
  return Object.entries(Arr.groupBy(shown, (each) => each.run))
    .sort(([left], [right]) => Order.String(left, right))
    .map(([run, units]) => ({ name: run, units: units.map(({ unit, state, round }) => ({ unit, state, round })).sort((left, right) => Order.String(left.unit, right.unit)) }))
}

const listedUnits = (listed: { readonly runs: ReadonlyArray<RunTable> }) =>
  listed.runs.map((run) => ({ name: run.name, units: unitsOf(run.table).map(({ unit, state, round }) => ({ unit, state, round })) }))

/** The histories on the memory ledger, as the binary's commands leave each unit's row. */
const onMemory = (histories: ReadonlyArray<History>, at: DateTime.DateTime) => {
  const ledger = MemoryLedger.empty()
  ledger.projects.set("/repo", "gen")
  for (const history of histories) {
    const opened = MemoryLedger.planned({ repo: "gen", run: history.run, id: history.unit }, "new", 0, at)
    const planned = Option.match(Option.fromUndefinedOr(history.plans.at(-1)), { onNone: () => opened, onSome: ([phase, round]) => ({ ...opened, phase, round }) })
    const ended = Match.value(history.end).pipe(
      Match.when("open", () => planned),
      Match.when("accept", () => ({ ...planned, phase: "verify", round: acceptRound(history), status: "accepted" })),
      Match.when("land", () => ({ ...planned, status: "landed" })),
      Match.when("close", () => ({ ...planned, status: "closed" })),
      Match.when("accept-land", () => ({ ...planned, phase: "verify", round: acceptRound(history), status: "landed" })),
      Match.exhaustive,
    )
    ledger.units.push(ended)
  }
  return ledger
}

/** The histories as the binary's commands for project `key`. */
const commandsOf = (key: string, histories: ReadonlyArray<History>): ReadonlyArray<ReadonlyArray<string>> =>
  histories.flatMap((history) => {
    const at = ["-repo", key, "-run", history.run, "-id", history.unit]
    const id = `${history.run}-${history.unit}`
    const plans = history.plans.map(([phase, round]) => ["unit-plan", "-actor", "test", "-command-id", `p${round}-${id}`, ...at, "-phase", phase, "-round", String(round)])
    const accept = [
      ["unit-plan", "-actor", "test", "-command-id", `pv-${id}`, ...at, "-phase", "verify", "-round", String(acceptRound(history))],
      ["receipt-record", "-actor", "test", "-command-id", `r-${id}`, ...at, "-kind", "verify", "-command", "bun test", "-head", "1111111", "-exit-code", "0", "-exit-lines", "ok"],
      ["unit-accept", "-actor", "test", "-command-id", `a-${id}`, ...at, "-head", "1111111"],
    ]
    const land = [["unit-landed-observed", "-actor", "test", "-command-id", `l-${id}`, ...at, "-head", "1111111", "-commit", "2222222"]]
    const close = [["unit-close", "-actor", "test", "-command-id", `c-${id}`, ...at, "-close", "dropped", "-reason", "generated"]]
    const end = Match.value(history.end).pipe(
      Match.when("open", () => []),
      Match.when("accept", () => accept),
      Match.when("land", () => land),
      Match.when("close", () => close),
      Match.when("accept-land", () => [...accept, ...land]),
      Match.exhaustive,
    )
    return [["unit-open", "-actor", "test", "-command-id", `o-${id}`, ...at, "-title", history.unit, "-requires", "verify"], ...plans, ...end]
  })

const SEEDS = [1, 2, 3]
/** The stamp the generated histories' rows carry on the memory ledger. */
const GENERATED_AT = DateTime.makeUnsafe("2026-12-05T10:00:00Z")

describe("the runs adapter shows the units the file-era status table showed", () => {
  for (const seed of SEEDS)
    effectTest(
      `on the memory ledger, seed ${seed}`,
      RunTables.use((tables) => tables.list("/repo")).pipe(
        Effect.map((listed) => expect(listedUnits(listed)).toEqual(fileEra(historiesOf(seed)))),
        Effect.provide(memoryLayer(onMemory(historiesOf(seed), GENERATED_AT))),
      ),
      hangGuard("in-memory"),
    )

})

describe.skipIf(!real)("the runs adapter on the real binary shows the units the file-era status table showed", () => {
  for (const seed of SEEDS)
    effectTest(
      `seed ${seed}`,
      Effect.scoped(
        Effect.gen(function* () {
          const histories = historiesOf(seed)
          const { dir, store, repo } = yield* seeded(`status-file-era-${seed}`, [])
          yield* seedStore(dir, store, commandsOf(`status-file-era-${seed}`, histories))
          yield* withReal(
            store,
            BIN,
            repo,
            Effect.map(RunTables.use((tables) => tables.list(repo)), (listed) => expect(listedUnits(listed)).toEqual(fileEra(histories))),
          )
        }),
      ),
      hangGuard("process-fixture"),
    )
})
