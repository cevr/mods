// Laws of the question ledger reporter (mods/questions/ledger/report.ts):
// 1. Over an in-memory LedgerCalls + LedgerStore double, every asked, answered, withdrawn, superseded,
//    dismissed, dropped and forgotten question emits the exact question-ask / question-answer calls, replays are
//    no-ops, and a down ledger leaves the sheet working while reports wait in the journal and drain on recovery.
// 2. Over the real orchestrate binary (ProcessLedgerStore.fromOptions + ProcessLedgerStore.callsLayer) on a scratch
//    store under a scratch HOME, the same transitions populate questions, reviews (owner + review_by) and closes,
//    leftover lists open questions past their review time, replays are no-ops, and a read-only store journals writes
//    until recovery.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { env, spawnSync } from "bun"
import * as MemoryDigest from "@dotfiles/opencode-digest/memory/log"
import { Clock, Context, Effect, FileSystem, Layer, Logger, Option, References, Schedule, Schema } from "effect"
import { LedgerCalls } from "@dotfiles/opencode-orchestrate/ledger-calls"
import * as Ledger from "@dotfiles/opencode-orchestrate/ledger-store"
import { LedgerStore, LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { effectTest, platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as MemoryCourier from "../memory/courier.ts"
import * as MemoryStore from "../memory/store.ts"
import * as Model from "../model.ts"
import { AskFor } from "../question.ts"
import { Changes, QuestionStore } from "../service.ts"
import * as Report from "./report.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const CellInt = Schema.TaggedStruct("CellInt", { value: Schema.Number })
const decodeAskPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    commandID: Schema.String,
    actor: Schema.String,
    session: Schema.String,
    target: Schema.String,
    prompt: Schema.String,
    assumption: Schema.String,
    concreteAction: Schema.String,
    meta: Schema.String,
  }),
)
const decodeAnswerPayload = Schema.decodeUnknownOption(
  Schema.Struct({
    commandID: Schema.String,
    actor: Schema.String,
    id: Schema.Number,
    answer: Schema.String,
    withdraw: Schema.Boolean,
    close: Schema.String,
  }),
)
const decodeQueryPayload = Schema.decodeUnknownOption(Schema.Struct({ sql: Schema.String }))
const decodeMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    header: Schema.optional(Schema.String),
    options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) }))),
  }),
)

// ── In-memory double of L0's LedgerCalls + LedgerStore ──

interface MemoryQuestionRow {
  readonly id: number
  readonly commandId: string
  readonly session: string
  readonly target: string
  readonly prompt: string
  readonly assumption: string
  readonly concreteAction: string
  readonly meta: string
  readonly actor: string
  readonly reviewByMs: number
  readonly status: "open" | "answered" | "withdrawn"
  readonly answer: Option.Option<string>
  readonly close: Option.Option<string>
}

interface MemoryLedgerState {
  down: boolean
  /** A binary older than the question tools: `needs` names them and every question call is unavailable. */
  lacks: boolean
  questionCalls: number
  nextId: number
  readonly rows: Array<MemoryQuestionRow>
  readonly commands: Map<string, number>
  readonly journal: Array<Ledger.LedgerWrite>
}

const emptyMemoryLedger = (): MemoryLedgerState => ({
  down: false,
  lacks: false,
  questionCalls: 0,
  nextId: 1,
  rows: [],
  commands: new Map(),
  journal: [],
})

const refusedError = (tag: string, fields: { readonly why?: string; readonly kind?: string; readonly id?: string } = {}) =>
  new Ledger.LedgerRefused({ refusal: Ledger.Refusal.make({ _tag: tag, ...fields }) })

const applyAsk = (state: MemoryLedgerState, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const parsed = decodeAskPayload(args)
    if (Option.isNone(parsed)) return yield* refusedError("InvalidInput", { why: "bad ask args" })
    const input = parsed.value
    const existing = Option.fromUndefinedOr(state.commands.get(input.commandID))
    if (Option.isSome(existing)) return { id: existing.value }
    const now = yield* Clock.currentTimeMillis
    const id = state.nextId
    state.nextId = id + 1
    state.commands.set(input.commandID, id)
    state.rows.push({
      id,
      commandId: input.commandID,
      session: input.session,
      target: input.target,
      prompt: input.prompt,
      assumption: input.assumption,
      concreteAction: input.concreteAction,
      meta: input.meta,
      actor: input.actor,
      reviewByMs: now + 7 * 24 * 60 * 60 * 1000,
      status: "open",
      answer: Option.none(),
      close: Option.none(),
    })
    return { id }
  })

const applyAnswer = (state: MemoryLedgerState, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const parsed = decodeAnswerPayload(args)
    if (Option.isNone(parsed)) return yield* refusedError("InvalidInput", { why: "bad answer args" })
    const input = parsed.value
    const existing = Option.fromUndefinedOr(state.commands.get(input.commandID))
    if (Option.isSome(existing)) return { id: existing.value }
    const index = state.rows.findIndex((row) => row.id === input.id)
    const row = Option.fromUndefinedOr(state.rows[index])
    if (index < 0 || Option.isNone(row)) return yield* refusedError("NotFound", { kind: "question", id: String(input.id) })
    if (row.value.status !== "open") return yield* refusedError("InvalidTransition", { kind: "question", id: String(input.id) })
    state.commands.set(input.commandID, row.value.id)
    let status: "answered" | "withdrawn" = "answered"
    if (input.withdraw) status = "withdrawn"
    state.rows[index] = {
      ...row.value,
      status,
      answer: Option.some(input.answer),
      close: Option.some(input.close),
    }
    return { id: row.value.id }
  })

const applyQuery = (state: MemoryLedgerState, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const parsed = decodeQueryPayload(args)
    if (Option.isNone(parsed)) return yield* refusedError("InvalidInput", { why: "bad sql" })
    const match = Option.fromNullishOr(/command_id\s*=\s*'((?:[^']|'')*)'/.exec(parsed.value.sql))
    if (Option.isNone(match)) return { columns: ["id"], rows: [], truncated: false }
    const key = Option.getOrElse(Option.fromUndefinedOr(match.value[1]), () => "").replaceAll("''", "'")
    const found = Option.fromUndefinedOr(state.rows.find((row) => row.commandId === key))
    return Option.match(found, {
      onNone: () => ({ columns: ["id"], rows: [], truncated: false }),
      onSome: (row) => ({ columns: ["id"], rows: [[CellInt.make({ value: row.id })]], truncated: false }),
    })
  })

/** How the real client says a tool is missing (process/ledger-store.ts `lacking`). */
const LACKING = "the orchestrate binary at /nonexistent/loop-probe-x/orchestrate has no "

/** The warning and debug lines logged while `effect` runs, the reporter's forked work included. */
const captureLogs = () => {
  const lines: Array<{ readonly level: string; readonly message: string }> = []
  const logger = Logger.make(({ logLevel, message }) => void lines.push({ level: logLevel, message: [message].flat().map(String).join(" ") }))
  const count = (level: string) => lines.filter((line) => line.level === level && line.message.startsWith("questions:")).length
  return { count, layer: Layer.merge(Logger.layer([logger]), Layer.succeed(References.MinimumLogLevel, "Debug")) }
}

const ASKS = 5

/** `ASKS` questions asked one at a time in `ses_root`, the first answered and the second withdrawn. */
const askMany = (model: Model.QuestionsModel["Service"]) =>
  Effect.gen(function* () {
    for (let n = 1; n <= ASKS; n++) yield* model.ask("ses_root", { questions: [{ question: `Which ${n}?`, assume: "a" }] })
    yield* model.answer("ses_root", [{ id: "q1", answer: "b" }])
    yield* model.ask("ses_root", { withdraw: ["q2"] })
    return (yield* model.open(["ses_root"])).map((question) => question.id)
  })

const makeMemoryLedger = (state: MemoryLedgerState) =>
  Effect.sync(() => {
    const apply = (tool: string, args: Readonly<Record<string, Schema.Json>>): Effect.Effect<Schema.Json, Ledger.LedgerRefused | LedgerUnavailable> =>
      Effect.suspend<Schema.Json, Ledger.LedgerRefused | LedgerUnavailable, never>(() => {
        if (state.down) return Effect.fail(new LedgerUnavailable({ reason: "ledger down" }))
        if (tool.startsWith("question-")) state.questionCalls += 1
        if (state.lacks && tool.startsWith("question-")) return Effect.fail(new LedgerUnavailable({ reason: `${LACKING}${tool}` }))
        if (tool === "question-ask") return applyAsk(state, args)
        if (tool === "question-answer") return applyAnswer(state, args)
        if (tool === "query") return applyQuery(state, args)
        return Effect.fail(refusedError("NotFound", { kind: "tool", id: tool }))
      })

    const drain: Effect.Effect<void> = Effect.gen(function* () {
      if (state.down) return
      while (state.journal.length > 0) {
        const next = Option.fromUndefinedOr(state.journal[0])
        if (Option.isNone(next)) break
        const call = Ledger.callOf(next.value)
        const outcome = yield* Effect.result(apply(call.tool, call.args))
        if (outcome._tag === "Failure" && outcome.failure._tag === "LedgerUnavailable") break
        state.journal.shift()
      }
    })

    const calls = LedgerCalls.of({
      call: apply,
      needs: (tools) => Effect.when(Effect.fail(new LedgerUnavailable({ reason: `${LACKING}${tools.join(", ")}` })), Effect.succeed(state.lacks)).pipe(Effect.asVoid),
    })

    const store = LedgerStore.of({
      write: (writes) =>
        Effect.gen(function* () {
          for (const write of writes) state.journal.push(write)
          yield* drain
        }),
      settled: drain,
      sessions: () => Effect.succeed([]),
      units: () => Effect.succeed([]),
      plans: () => Effect.succeed([]),
      down: Effect.sync(() => Option.liftPredicate("ledger down", () => state.down)),
      costs: Effect.succeed(""),
      hostSessions: () => Effect.succeed([]),
      stepRoots: Effect.succeed([]),
      lead: Effect.void,
    })

    return { layer: Layer.merge(Layer.succeed(LedgerCalls, calls), Layer.succeed(LedgerStore, store)), drain }
  })

const memoryRig = (ledgerState: MemoryLedgerState) =>
  Effect.gen(function* () {
    const sheets = MemoryStore.empty()
    const sessions = MemoryCourier.empty("ses_root", "ses_child", "ses_orch")
    const { layer: ledgerLayer, drain } = yield* makeMemoryLedger(ledgerState)
    const reportBuilt = yield* Layer.build(Report.makeLayer(20).pipe(Layer.provide(ledgerLayer)))
    const report = Context.get(reportBuilt, Report.Report)
    const baseStore = Context.get(yield* Layer.build(MemoryStore.layer(sheets)), QuestionStore)
    const deps = Layer.mergeAll(
      Layer.succeed(QuestionStore, Report.wrapStore(baseStore, report)),
      MemoryCourier.layer(sessions),
      Layer.succeed(Changes, Changes.of({ changed: () => Effect.void })),
      MemoryDigest.writer(MemoryDigest.empty()),
    )
    const modelBuilt = yield* Layer.build(Model.layer.pipe(Layer.provide(deps)))
    const model = Context.get(modelBuilt, Model.QuestionsModel)
    return { model, report, sheets, sessions, drain }
  })

describe("question ledger reporter on the in-memory L0 seam", () => {
  platformTest(
    "records question-ask with session, target, meta, owner and review time; answers, withdraws, supersedes and drops",
    Effect.gen(function* () {
      const ledgerState = emptyMemoryLedger()
      const { model, report } = yield* memoryRig(ledgerState)

      yield* model.ask("ses_root", {
        questions: [{ question: "Which DB?", header: "DB", assume: "SQLite", options: [{ label: "SQLite" }, { label: "Postgres" }] }],
      })
      yield* model.put("ses_child", { questions: [{ question: "Keep cache?", assume: "yes" }] }, "ses_orch", "please check")
      yield* model.ask("ses_root", { questions: [{ question: "Drop me?", assume: "no" }] })
      yield* model.ask("ses_root", { questions: [{ question: "Replace me?", assume: "v1" }] })
      yield* report.settled

      expect(ledgerState.rows.map((row) => [row.commandId, row.session, row.target, row.actor, row.status])).toEqual([
        ["q:ses_root:q1", "ses_root", "owner", Report.ACTOR, "open"],
        ["q:ses_child:q1", "ses_child", "ses_orch", Report.ACTOR, "open"],
        ["q:ses_root:q2", "ses_root", "owner", Report.ACTOR, "open"],
        ["q:ses_root:q3", "ses_root", "owner", Report.ACTOR, "open"],
      ])
      const meta0 = decodeMeta(Option.getOrElse(decodeJson(Option.getOrElse(Option.fromUndefinedOr(ledgerState.rows[0]?.meta), () => "{}")), () => ({})))
      expect(Option.getOrUndefined(meta0)).toEqual({
        id: "q1",
        header: "DB",
        options: [{ label: "SQLite" }, { label: "Postgres" }],
      })

      yield* model.answer("ses_root", [{ id: "q1", answer: "Postgres" }])
      yield* model.ask("ses_root", { withdraw: ["q2"] })
      yield* model.ask("ses_root", { questions: [{ question: "Replace me?", assume: "v2" }] })
      yield* report.settled

      expect(
        ledgerState.rows.map((row) => [
          row.commandId,
          row.status,
          Option.getOrElse(row.answer, () => ""),
          Option.getOrElse(row.close, () => ""),
        ]),
      ).toEqual([
        ["q:ses_root:q1", "answered", "Postgres", "done"],
        ["q:ses_child:q1", "open", "", ""],
        ["q:ses_root:q2", "withdrawn", "withdrawn", "dropped"],
        ["q:ses_root:q3", "withdrawn", "superseded", "superseded"],
        ["q:ses_root:q4", "open", "", ""],
      ])
    }),
    hangGuard("in-memory"),
  )

  platformTest(
    "replays are no-ops and a down ledger leaves ask/answer working while reports wait in the journal",
    Effect.gen(function* () {
      const ledgerState = emptyMemoryLedger()
      const { model, report, sheets, drain } = yield* memoryRig(ledgerState)

      yield* model.ask("ses_root", { questions: [{ question: "First?", assume: "a" }] })
      yield* report.settled
      expect(ledgerState.rows).toHaveLength(1)

      ledgerState.down = true

      const answerResult = yield* model.answer("ses_root", [{ id: "q1", answer: "b" }])
      yield* model.ask("ses_root", { questions: [{ question: "Second?", assume: "c" }] })
      yield* model.answer("ses_root", [{ id: "q2", answer: "d" }])
      yield* report.settled

      expect(answerResult.answered).toEqual(["q1"])
      expect(sheets.sheets.get("ses_root")?.rows).toEqual([])
      expect(ledgerState.rows).toHaveLength(1)
      expect(ledgerState.journal.map(Ledger.commandOf)).toContain("qa:ses_root:q1")
      expect(ledgerState.journal.map(Ledger.commandOf)).toContain("q:ses_root:q2")

      ledgerState.down = false
      yield* drain.pipe(
        Effect.andThen(report.settled),
        Effect.repeat({ until: () => ledgerState.rows.length === 2 && ledgerState.rows[1]?.status === "answered", schedule: Schedule.spaced("20 millis"), times: 50 }),
      )

      expect(ledgerState.journal).toEqual([])
      expect(ledgerState.rows.map((row) => [row.commandId, row.status, Option.getOrElse(row.answer, () => "")])).toEqual([
        ["q:ses_root:q1", "answered", "b"],
        ["q:ses_root:q2", "answered", "d"],
      ])

      const rowCountBefore = ledgerState.rows.length
      yield* report.opened({ id: "q1", sessionID: "ses_root", question: "First?", assume: "a", askedAt: 0 })
      yield* report.answered("ses_root", "q1", "b")
      yield* report.settled
      expect(ledgerState.rows).toHaveLength(rowCountBefore)
    }),
    hangGuard("in-memory"),
  )
})

describe("a host without the question tools stays quiet", () => {
  const quietLogs = captureLogs()
  platformTest(
    "a binary that lacks the question tools is said once per start, at warning, over 5 asks, and nothing is sent to it",
    Effect.gen(function* () {
      const ledgerState = { ...emptyMemoryLedger(), lacks: true }
      const { model, report } = yield* memoryRig(ledgerState)
      const open = yield* askMany(model)
      yield* report.settled
      expect(open).toEqual(["q3", "q4", "q5"])
      expect(quietLogs.count("Warn")).toBe(1)
      expect(ledgerState.questionCalls).toBe(0)
      expect(ledgerState.journal).toEqual([])
    }).pipe(Effect.provide(quietLogs.layer)),
    hangGuard("in-memory"),
  )

  const absentLogs = captureLogs()
  platformTest(
    "a host with no ledger binary is a normal host: no warning over 5 asks, at most one debug line, asks work as before",
    Effect.gen(function* () {
      const options = Schema.decodeUnknownSync(Report.Options)({ ledgerBinary: "/nonexistent/loop-probe-x/orchestrate" })
      const report = yield* Report.buildReport(options, "/nonexistent/loop-probe-x")
      expect(report).toBe(Report.noop)
      const sheets = MemoryStore.empty()
      const baseStore = Context.get(yield* Layer.build(MemoryStore.layer(sheets)), QuestionStore)
      const deps = Layer.mergeAll(
        Layer.succeed(QuestionStore, Report.wrapStore(baseStore, report)),
        MemoryCourier.layer(MemoryCourier.empty("ses_root")),
        Layer.succeed(Changes, Changes.of({ changed: () => Effect.void })),
        MemoryDigest.writer(MemoryDigest.empty()),
      )
      const model = Context.get(yield* Layer.build(Model.layer.pipe(Layer.provide(deps))), Model.QuestionsModel)
      expect(yield* askMany(model)).toEqual(["q3", "q4", "q5"])
      expect(absentLogs.count("Warn")).toBe(0)
      expect(absentLogs.count("Error")).toBe(0)
      expect(absentLogs.count("Debug")).toBeLessThanOrEqual(1)
    }).pipe(Effect.provide(absentLogs.layer)),
    hangGuard("in-memory"),
  )
})

// ── Real-binary laws through L0 (ProcessLedgerStore.fromOptions + callsLayer) ──

const decodeQuery = Schema.decodeUnknownOption(Schema.fromJsonString(Ledger.QueryAnswer))

/** The host's process spawner, every child it starts under the scratch `home` (beside its `--store`). */
const homed = (home: string) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const host = yield* ChildProcessSpawner.ChildProcessSpawner
      return ChildProcessSpawner.make((command) => host.spawn(ChildProcess.setEnv({ HOME: home })(command)))
    }),
  )

/** The host's process spawner under a scratch HOME of its own, made for the test and gone after it. */
const scratchHomed = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return homed(yield* fs.makeTempDirectoryScoped({ prefix: "questions-home-" }))
  }),
)

const cli = (home: string, store: string, args: ReadonlyArray<string>) =>
  spawnSync([LEDGER_BINARY, "--store", store, ...args], { env: { ...env, HOME: home }, stdout: "pipe", stderr: "pipe" })

const queryRows = (home: string, store: string, sql: string) => {
  const res = cli(home, store, ["query", "-sql", sql])
  if (res.exitCode !== 0) return []
  return Option.match(decodeQuery(res.stdout.toString()), {
    onNone: () => [],
    onSome: (answer) => answer.rows,
  })
}

if (!real) test.skip(`SKIPPED the real-binary question laws: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("question ledger reporter on a real scratch ledger", () => {
  platformTest(
    "asks, answers, withdraws, replays, keeps owner & review time, and appears in leftover when past review",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "questions-ledger-" })
      const store = `${dir}/ledger.db`
      const journal = `${dir}/journal.jsonl`
      const projectFailed = ledgerProject(store, "alpha")
      if (Option.isSome(projectFailed)) return yield* Effect.die(projectFailed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))

      const sheets = MemoryStore.empty()
      const sessions = MemoryCourier.empty("ses_root", "ses_child", "ses_orch")
      const ledgerLayer = Report.fromOptions(
        { ledgerStore: store, ledgerJournal: journal, ledgerRetryMs: 50, ledgerBinary: LEDGER_BINARY },
        alpha,
      ).pipe(Layer.provide(homed(dir)), Layer.provide(BunServices.layer))
      const reportBuilt = yield* Layer.build(Report.makeLayer(50).pipe(Layer.provide(ledgerLayer)))
      const report = Context.get(reportBuilt, Report.Report)
      const baseStore = Context.get(yield* Layer.build(MemoryStore.layer(sheets)), QuestionStore)
      const deps = Layer.mergeAll(
        Layer.succeed(QuestionStore, Report.wrapStore(baseStore, report)),
        MemoryCourier.layer(sessions),
        Layer.succeed(Changes, Changes.of({ changed: () => Effect.void })),
        MemoryDigest.writer(MemoryDigest.empty()),
      )
      const model = Context.get(yield* Layer.build(Model.layer.pipe(Layer.provide(deps))), Model.QuestionsModel)

      yield* model.ask("ses_root", {
        questions: [
          { question: "Which cache?", header: "Cache", assume: "Memory", options: [{ label: "Memory" }, { label: "Redis" }] },
          { question: "Drop this?", assume: "yes" },
        ],
      })
      yield* model.put("ses_child", { questions: [{ question: "Subagent ask?", assume: "wait" }] }, "ses_orch", "check please")
      yield* report.settled

      const askRows = queryRows(
        dir,
        store,
        "SELECT id, command_id, session_id, target_session, status, meta_json, repo FROM questions ORDER BY id",
      )
      expect(
        askRows.map((row) => [
          Option.getOrElse(Ledger.textAt(row, 1), () => ""),
          Option.getOrElse(Ledger.textAt(row, 2), () => ""),
          Option.getOrElse(Ledger.textAt(row, 3), () => ""),
          Option.getOrElse(Ledger.textAt(row, 4), () => ""),
          Option.getOrElse(Ledger.textAt(row, 6), () => ""),
        ]),
      ).toEqual([
        ["q:ses_root:q1", "ses_root", "owner", "open", "alpha"],
        ["q:ses_root:q2", "ses_root", "owner", "open", "alpha"],
        ["q:ses_child:q1", "ses_child", "ses_orch", "open", "alpha"],
      ])
      const meta1 = decodeMeta(Option.getOrElse(decodeJson(Option.getOrElse(Ledger.textAt(Option.getOrElse(Option.fromUndefinedOr(askRows[0]), () => []), 5), () => "{}")), () => ({})))
      expect(Option.getOrUndefined(meta1)).toEqual({
        id: "q1",
        header: "Cache",
        options: [{ label: "Memory" }, { label: "Redis" }],
      })

      const reviews = queryRows(dir, store, "SELECT kind, key, owner, review_by FROM reviews ORDER BY key")
      expect(reviews.map((row) => [Option.getOrElse(Ledger.textAt(row, 0), () => ""), Option.getOrElse(Ledger.textAt(row, 2), () => "")])).toEqual([
        ["question", Report.ACTOR],
        ["question", Report.ACTOR],
        ["question", Report.ACTOR],
      ])
      const leftoverOpen = cli(dir, store, ["leftover", "-repo", "alpha", "-at", "2099-01-01T00:00:00Z"])
      expect(leftoverOpen.exitCode).toBe(0)
      const leftoverParsed = decodeJson(leftoverOpen.stdout.toString())
      expect(Option.isSome(leftoverParsed) && Array.isArray(leftoverParsed.value) && leftoverParsed.value.length).toBe(3)

      yield* model.answer("ses_root", [{ id: "q1", answer: "Redis" }])
      yield* model.ask("ses_root", { withdraw: ["q2"] })
      yield* model.reply("ses_orch", [{ id: "ses_child:q1", text: "go ahead" }])
      yield* report.settled

      yield* model.ask("ses_root", { questions: [{ question: "Dismiss me?", assume: "skip" }] })
      yield* model.askFor(AskFor.make({ sessionID: "ses_root", from: { plugin: "pool", key: "h1" }, question: "Wait on pool?", assume: "yes" }))
      yield* model.ask("ses_child", { questions: [{ question: "Orphaned?", assume: "drop" }] })
      yield* report.settled
      yield* model.dismiss("ses_root", "q3")
      yield* model.withdrawFor({ plugin: "pool", key: "h1" })
      yield* model.forget("ses_child")
      yield* report.settled

      const finalRows = queryRows(dir, store, "SELECT command_id, status, answer FROM questions ORDER BY id")
      expect(
        finalRows.map((row) => [
          Option.getOrElse(Ledger.textAt(row, 0), () => ""),
          Option.getOrElse(Ledger.textAt(row, 1), () => ""),
          Option.getOrElse(Ledger.textAt(row, 2), () => ""),
        ]),
      ).toEqual([
        ["q:ses_root:q1", "answered", "Redis"],
        ["q:ses_root:q2", "withdrawn", "withdrawn"],
        ["q:ses_child:q1", "answered", "go ahead"],
        ["q:ses_root:q3", "withdrawn", "withdrawn"],
        ["q:ses_root:q4", "withdrawn", "withdrawn"],
        ["q:ses_child:q2", "withdrawn", "withdrawn"],
      ])
      const closes = queryRows(dir, store, "SELECT key, close_kind FROM closes ORDER BY key")
      expect(closes.map((row) => [Option.getOrElse(Ledger.textAt(row, 0), () => ""), Option.getOrElse(Ledger.textAt(row, 1), () => "")])).toEqual([
        ["1", "done"],
        ["2", "dropped"],
        ["3", "done"],
        ["4", "dropped"],
        ["5", "dropped"],
        ["6", "dropped"],
      ])

      const leftoverAfter = cli(dir, store, ["leftover", "-repo", "alpha", "-at", "2099-01-01T00:00:00Z"])
      expect(leftoverAfter.exitCode).toBe(0)
      expect(Option.getOrUndefined(decodeJson(leftoverAfter.stdout.toString()))).toEqual([])

      yield* report.opened({ id: "q1", sessionID: "ses_root", question: "Which cache?", assume: "Memory", askedAt: 0 })
      yield* report.settled
      expect(queryRows(dir, store, "SELECT id FROM questions")).toHaveLength(6)
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "with the ledger refusing writes (read-only store), ask and answer keep working, reports wait in the journal, and drain on recovery",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "questions-ledger-down-" })
      const store = `${dir}/ledger.db`
      const journal = `${dir}/journal.jsonl`
      const projectFailed = ledgerProject(store, "alpha")
      if (Option.isSome(projectFailed)) return yield* Effect.die(projectFailed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))

      yield* Effect.forEach([store, `${store}-wal`, `${store}-shm`], (path) => Effect.ignore(fs.chmod(path, 0o444)), { discard: true })

      const sheets = MemoryStore.empty()
      const sessions = MemoryCourier.empty("ses_root")
      const ledgerLayer = Report.fromOptions(
        { ledgerStore: store, ledgerJournal: journal, ledgerRetryMs: 50, ledgerBinary: LEDGER_BINARY },
        alpha,
      ).pipe(Layer.provide(homed(dir)), Layer.provide(BunServices.layer))
      const reportBuilt = yield* Layer.build(Report.makeLayer(50).pipe(Layer.provide(ledgerLayer)))
      const report = Context.get(reportBuilt, Report.Report)
      const baseStore = Context.get(yield* Layer.build(MemoryStore.layer(sheets)), QuestionStore)
      const deps = Layer.mergeAll(
        Layer.succeed(QuestionStore, Report.wrapStore(baseStore, report)),
        MemoryCourier.layer(sessions),
        Layer.succeed(Changes, Changes.of({ changed: () => Effect.void })),
        MemoryDigest.writer(MemoryDigest.empty()),
      )
      const model = Context.get(yield* Layer.build(Model.layer.pipe(Layer.provide(deps))), Model.QuestionsModel)

      yield* model.ask("ses_root", { questions: [{ question: "First?", assume: "one" }] })
      const heldJournal = yield* Effect.map(fs.readFileString(journal), (content) => content).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.repeat({ until: (text) => text.includes("q:ses_root:q1"), schedule: Schedule.spaced("25 millis"), times: 80 }),
      )
      expect(heldJournal).toContain("q:ses_root:q1")

      const answered = yield* model.answer("ses_root", [{ id: "q1", answer: "two" }])
      yield* model.ask("ses_root", { questions: [{ question: "Second?", assume: "three" }] })
      expect(answered.answered).toEqual(["q1"])
      expect((yield* model.open(["ses_root"])).map((question) => question.id)).toEqual(["q2"])
      expect(sessions.inboxes.get("ses_root")).toHaveLength(1)

      yield* Effect.forEach([store, `${store}-wal`, `${store}-shm`], (path) => Effect.ignore(fs.chmod(path, 0o644)), { discard: true })
      yield* Effect.sync(() => queryRows(dir, store, "SELECT command_id, status FROM questions ORDER BY id")).pipe(
        Effect.repeat({
          until: (rows) => rows.length === 2 && Option.contains(Ledger.textAt(Option.getOrElse(Option.fromUndefinedOr(rows[0]), () => []), 1), "answered"),
          schedule: Schedule.spaced("50 millis"),
          times: 80,
        }),
      )
      yield* report.settled

      expect((yield* fs.readFileString(journal)).trim()).toBe("")
      const finalRows = queryRows(dir, store, "SELECT command_id, status, answer FROM questions ORDER BY id")
      expect(
        finalRows.map((row) => [
          Option.getOrElse(Ledger.textAt(row, 0), () => ""),
          Option.getOrElse(Ledger.textAt(row, 1), () => ""),
          Option.getOrElse(Ledger.textAt(row, 2), () => ""),
        ]),
      ).toEqual([
        ["q:ses_root:q1", "answered", "two"],
        ["q:ses_root:q2", "open", ""],
      ])
    }),
    hangGuard("local-pair"),
  )

  effectTest(
    "buildReport returns noop when platform services are absent",
    Effect.gen(function* () {
      const options = Schema.decodeUnknownSync(Report.Options)({ ledgerStore: "/nonexistent/loop-probe-x/ledger.db", ledgerBinary: LEDGER_BINARY })
      const report = yield* Report.buildReport(options, "/nonexistent/loop-probe-x")
      expect(report).toBe(Report.noop)
    }).pipe(Effect.scoped),
    hangGuard("unit-law"),
  )

  platformTest(
    "buildReport wires from plugin options when platform services are present",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "questions-build-report-" })
      const store = `${dir}/ledger.db`
      const projectFailed = ledgerProject(store, "alpha")
      if (Option.isSome(projectFailed)) return yield* Effect.die(projectFailed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))

      const options = Schema.decodeUnknownSync(Report.Options)({ ledgerStore: store, ledgerBinary: LEDGER_BINARY })
      const liveReport = yield* Report.buildReport(options, alpha)
      yield* liveReport.opened({ id: "q1", sessionID: "ses_live", question: "Live wiring?", assume: "yes", askedAt: 0 })
      yield* liveReport.settled
      const rows = queryRows(dir, store, "SELECT command_id, target_session, status FROM questions")
      expect(
        rows.map((row) => [
          Option.getOrElse(Ledger.textAt(row, 0), () => ""),
          Option.getOrElse(Ledger.textAt(row, 1), () => ""),
          Option.getOrElse(Ledger.textAt(row, 2), () => ""),
        ]),
      ).toEqual([["q:ses_live:q1", "owner", "open"]])
    }).pipe(Effect.provide(scratchHomed)),
    hangGuard("local-pair"),
  )
})
