// @reads all
// @reads-reason runs the host's orchestrate binary on a scratch store, and tests git worktrees
// The status mod's RunTables on the host's ledger: in-memory LedgerCalls laws
// plus the real-binary laws seeding a scratch store with unit-open, unit-plan,
// hand-back-record, verify-record, unit-accept, unit-landed-observed and unit-close.
// Note: mods/status/laws.ts runTablesLaws is not called here (stopped on Spec
// question: its fixtures hardcode phase "plan", timestamp "2026-11-04T15:00Z",
// and per-run spoil("fresh")).
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Effect, Layer, Option, Order, Schema } from "effect"
import { LedgerCalls, LedgerRefused } from "@dotfiles/opencode-orchestrate/ledger-calls"
import { QueryAnswer, Refusal } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { localTestPaths, localTestProcess, parentEnv, scratch as scratchDir } from "../../../tests/scratch.ts"
import { unitsOf } from "../run-table.ts"
import { RunTables } from "../service.ts"
import * as LedgerRunTables from "./run-tables.ts"

const { join } = localTestPaths
const { spawnSync } = localTestProcess

// ── In-memory LedgerCalls double ──

const CellSchema = QueryAnswer.fields.rows.valueType.valueType
type Cell = typeof CellSchema.Type
const decodeCell = Schema.decodeUnknownSync(CellSchema)
const decodeRefusal = Schema.decodeUnknownSync(Refusal)
const encodeUnits = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const tagEntry = (tag: string): readonly [string, string] => ["_tag", tag]

const textCell = (value: string): Cell => decodeCell(Object.fromEntries([tagEntry("CellText"), ["value", value]]))
const intCell = (value: number): Cell => decodeCell(Object.fromEntries([tagEntry("CellInt"), ["value", value]]))
const nullCell = (): Cell => decodeCell(Object.fromEntries([tagEntry("CellNull")]))

interface MemoryUnit {
  readonly repo: string
  readonly run: string
  readonly id: string
  readonly status: string
  readonly phase: string
  readonly round: number
  readonly head: Option.Option<string>
  readonly landed: Option.Option<string>
  readonly updatedAt: string
}

interface MemoryClose {
  readonly repo: string
  readonly key: string
  readonly closeKind: string
}

interface MemoryHandBack {
  readonly repo: string
  readonly run: string
  readonly unitId: string
  readonly role: string
  readonly round: number
  readonly verdict: string
}

interface MemoryVerification {
  readonly repo: string
  readonly run: string
  readonly round: number
  readonly verdict: Option.Option<string>
  readonly units: ReadonlyArray<string>
  readonly updatedAt: string
}

interface MemoryLedgerState {
  readonly projects: ReadonlyMap<string, string>
  readonly units: ReadonlyArray<MemoryUnit>
  readonly closes: ReadonlyArray<MemoryClose>
  readonly handBacks: ReadonlyArray<MemoryHandBack>
  readonly verifications: ReadonlyArray<MemoryVerification>
  readonly missingTools: ReadonlyArray<string>
  readonly unavailableReason: Option.Option<string>
}

const emptyState = (): MemoryLedgerState => ({
  projects: new Map(),
  units: [],
  closes: [],
  handBacks: [],
  verifications: [],
  missingTools: [],
  unavailableReason: Option.none(),
})

const quotedArg = (sql: string): string =>
  Option.getOrElse(
    Option.flatMap(Option.fromNullishOr(/repo = '((?:[^']|'')*)'/.exec(sql)), (matched) => Option.fromUndefinedOr(matched[1])),
    () => "",
  ).replaceAll("''", "'")

const optionalTextCell = (value: Option.Option<string>): Cell =>
  Option.match(value, { onNone: nullCell, onSome: textCell })

const queryAnswer = (columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<Cell>>): QueryAnswer => ({
  columns,
  rows,
  truncated: false,
})

const byRunAndId = Order.combine(
  Order.mapInput(Order.String, (unit: MemoryUnit) => unit.run),
  Order.mapInput(Order.String, (unit: MemoryUnit) => unit.id),
)

const memoryCalls = (state: MemoryLedgerState) => ({
  needs: (tools: ReadonlyArray<string>) => {
    if (Option.isSome(state.unavailableReason)) {
      return Effect.fail(new LedgerUnavailable({ reason: state.unavailableReason.value }))
    }
    const missing = tools.filter((tool) => state.missingTools.includes(tool))
    if (missing.length > 0) {
      return Effect.fail(new LedgerUnavailable({ reason: `missing tools: ${missing.join(", ")}` }))
    }
    return Effect.void
  },
  call: (tool: string, args: Record<string, Schema.Json>) => {
    if (Option.isSome(state.unavailableReason)) {
      return Effect.fail(new LedgerUnavailable({ reason: state.unavailableReason.value }))
    }
    if (tool === "project-resolve") {
      const cwd = Schema.decodeUnknownOption(Schema.String)(args["cwd"])
      const repo = Option.flatMap(cwd, (dir) => Option.fromUndefinedOr(state.projects.get(dir)))
      if (Option.isNone(repo)) {
        return Effect.fail(new LedgerRefused({ refusal: decodeRefusal(Object.fromEntries([tagEntry("NoProject"), ["why", "it has no origin remote"]])) }))
      }
      return Effect.succeed(repo.value)
    }
    if (tool === "query") {
      const sql = Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(args["sql"]), () => "")
      const repo = quotedArg(sql)
      if (sql.includes("FROM units")) {
        const rows = Arr.sort(
          state.units.filter((unit) => unit.repo === repo),
          byRunAndId,
        ).map((unit) => [
          textCell(unit.run),
          textCell(unit.id),
          textCell(unit.status),
          textCell(unit.phase),
          intCell(unit.round),
          optionalTextCell(unit.head),
          optionalTextCell(unit.landed),
          textCell(unit.updatedAt),
        ])
        return Effect.succeed(queryAnswer(["run", "id", "status", "phase", "round", "head", "landed", "updated_at"], rows))
      }
      if (sql.includes("FROM closes")) {
        const rows = state.closes
          .filter((each) => each.repo === repo)
          .map((each) => [textCell(each.key), textCell(each.closeKind)])
        return Effect.succeed(queryAnswer(["key", "close_kind"], rows))
      }
      if (sql.includes("FROM hand_backs")) {
        const rows = state.handBacks
          .filter((each) => each.repo === repo && each.role === "verifier")
          .sort((a, b) => b.round - a.round)
          .map((each) => [textCell(each.run), textCell(each.unitId), intCell(each.round), textCell(each.verdict)])
        return Effect.succeed(queryAnswer(["run", "unit_id", "round", "verdict"], rows))
      }
      if (sql.includes("FROM verifications")) {
        const rows = state.verifications
          .filter((each) => each.repo === repo && Option.isSome(each.verdict))
          .sort((a, b) => b.round - a.round)
          .map((each) => [
            textCell(each.run),
            intCell(each.round),
            textCell(Option.getOrElse(each.verdict, () => "")),
            textCell(encodeUnits(each.units)),
          ])
        return Effect.succeed(queryAnswer(["run", "round", "verdict", "units_json"], rows))
      }
      return Effect.succeed(queryAnswer([], []))
    }
    return Effect.fail(new LedgerUnavailable({ reason: `unknown tool: ${tool}` }))
  },
})

const memoryLayer = (state: MemoryLedgerState) =>
  LedgerRunTables.layer.pipe(Layer.provide(Layer.succeed(LedgerCalls, LedgerCalls.of(memoryCalls(state)))))

describe("ledger RunTables (in-memory LedgerCalls)", () => {
  const sampleState: MemoryLedgerState = {
    ...emptyState(),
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
    closes: [{ repo: "demo", key: "demo/fresh/beta", closeKind: "dropped" }],
    handBacks: [{ repo: "demo", run: "fresh", unitId: "alpha", role: "verifier", round: 2, verdict: "changes" }],
    verifications: [{ repo: "demo", run: "port", round: 1, verdict: Option.some("accepted"), units: ["gamma"], updatedAt: "2026-12-05T11:00:00Z" }],
  }

  effectTest(
    "lists each run's units with open, accepted, landed, closed states and verifier verdicts",
    RunTables.use((tables) => tables.list("/repo")).pipe(
      Effect.map((listed) => {
        expect(listed.unreadable).toEqual([])
        expect(listed.runs.map((run) => ({ name: run.name, units: unitsOf(run.table) }))).toEqual([
          {
            name: "fresh",
            units: [
              { unit: "alpha", state: "implement", round: "2", since: "2026-12-05T10:00:00Z", verdict: "changes r2" },
              { unit: "beta", state: "dropped", round: "0", since: "2026-12-05T09:00:00Z" },
            ],
          },
          {
            name: "port",
            units: [
              { unit: "delta", state: "merged 9999999", round: "1", since: "2026-12-05T12:00:00Z" },
              { unit: "gamma", state: "verify", round: "1", since: "2026-12-05T11:00:00Z", verdict: "accepted r1" },
            ],
          },
        ])
      }),
      Effect.provide(memoryLayer(sampleState)),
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
      Effect.provide(memoryLayer({ ...emptyState(), projects: new Map([["/empty-repo", "empty-proj"]]) })),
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
      Effect.provide(memoryLayer({ ...emptyState(), unavailableReason: Option.some("no orchestrate binary runs") })),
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
      Effect.provide(memoryLayer({ ...emptyState(), missingTools: ["project-resolve"] })),
    ),
    hangGuard("in-memory"),
  )
})

// ── Real binary laws (pending L0 LedgerCalls) ──

const BIN = LEDGER_BINARY
const real = ledgerKnowsProjects()

const scratch = Effect.acquireRelease(
  Effect.sync(() => scratchDir("status-ledger-run-tables-")),
  (dir) => Effect.sync(() => dir[Symbol.dispose]()),
)

const cli = (dir: string, store: string, args: ReadonlyArray<string>) => {
  const ran = spawnSync([BIN, "--store", store, ...args], {
    cwd: dir,
    env: { ...parentEnv, HOME: dir },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (ran.exitCode !== 0) {
    return Option.some(ran.stderr.toString())
  }
  return Option.none()
}

const seed = (dir: string, store: string, calls: ReadonlyArray<ReadonlyArray<string>>) =>
  Effect.forEach(
    calls,
    (args) =>
      Option.match(cli(dir, store, args), {
        onNone: () => Effect.void,
        onSome: (why) => Effect.die(why),
      }),
    { discard: true },
  )

const realLayer = (store: string, binary: string, directory: string) =>
  LedgerRunTables.layer.pipe(
    Layer.provide(ProcessLedgerStore.fromOptions(Option.some(store), binary, directory)),
    Layer.provide(BunServices.layer),
  )

const withReal = (store: string, binary: string, directory: string, body: Effect.Effect<void, unknown, RunTables>) =>
  Effect.scoped(body).pipe(Effect.provide(realLayer(store, binary, directory)))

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

        yield* seed(dir, store, [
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
            ).toEqual([
              ["alpha", "implement", "2", Option.some("changes r2")],
              ["dropped-u", "dropped", "0", Option.none()],
            ])
            expect(
              Option.match(Arr.get(fromRepo.runs, 1), {
                onNone: () => [],
                onSome: (run) => unitsOf(run.table).map((unit) => [unit.unit, unit.state, Option.fromUndefinedOr(unit.verdict)]),
              }),
            ).toEqual([
              ["done", "merged fedcba9", Option.none()],
              ["wake", "verify", Option.some("accepted r1")],
            ])
            expect(fromTree).toEqual(fromRepo)

            const outside = join(dir, "outside")
            const outsideListed = yield* tables.list(outside)
            expect(outsideListed).toEqual({ runs: [], unreadable: [] })
          }),
        )
      }),
    ),
    hangGuard("process"),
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
    hangGuard("process"),
  )
})
