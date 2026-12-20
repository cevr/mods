// The law against the installed build: nothing the commitments tool of mods 6fecc6b4 (the build installed before this
// run's changes) refuses passes now, unless its only slip is one a later round forgave on purpose (FORGIVEN, each by
// name) or one the owner's ruling of 2026-12-20 opened (OPENED, each by name). 6fecc6b4's own tool is the model: its mods/orchestrate, read from git at that commit into the cache, runs in
// its own process (a runner beside it) on its own memory record, over the same record states and calls as today's
// (commitments-calls.fixture.ts: the refusal law's generators, with owner questions answered about this commitment and
// about another).
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Effect, Exit, FileSystem, Layer, Match, Option, Predicate, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput, FIELDS } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { KINDS_OF, REASON_CLASSES, type ReferentInput } from "@dotfiles/opencode-orchestrate/reasons"
import { Evidence } from "@dotfiles/opencode-orchestrate/service"
import { answer, asked, DOCUMENTS, drawn, EVIDENCE, MESSAGES, missing, type Pick, random, READS, RECEIPTS, reasons, ROOT, SETUP, T0, world } from "./commitments-calls.fixture.ts"

const INSTALLED = "6fecc6b4"
const decode = Schema.decodeUnknownSync(CommitmentsInput)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeAnswers = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ setup: Schema.Boolean, last: Schema.Boolean }))))

/** The runner the model's process runs: 6fecc6b4's tool on its own memory record, one fresh record per case. */
const RUNNER = "// Written by cmd/orchestrate/commitments-installed-model.test.ts: runs cases on mods 6fecc6b4's commitments tool.\nimport { Effect, Exit, Layer, Option, Schema } from \"effect\"\nimport * as Tool from \"./mods/orchestrate/commitments-tool.ts\"\nimport * as MemoryRecord from \"./mods/orchestrate/memory/record.ts\"\nimport * as Reasons from \"./mods/orchestrate/reasons.ts\"\nimport * as Service from \"./mods/orchestrate/service.ts\"\nimport { printable } from \"./mods/orchestrate/printable.ts\"\n\nconst input = JSON.parse(await Bun.file(process.argv[2]).text())\nconst ROOT = { id: \"ses_root\", role: \"root\" }\nconst decode = Schema.decodeUnknownSync(Tool.CommitmentsInput)\nconst evidence = Reasons.evidenceOf(new Map(input.receipts), new Map(input.documents))\nconst results = []\nfor (const each of input.cases) {\n  const questions = new Map(each.questions.map(([ref, held]) => [ref, { ref: held.ref, answered: Option.fromNullishOr(held.answered) }]))\n  const reads = {\n    facts: () => Effect.succeed({ now: input.t0, onMain: new Set(), gone: new Set() }),\n    register: () => Effect.fail(printable(\"the register is not a readable SQLite file\")),\n    checkout: \"/nonexistent/refusal-examples\",\n    question: (ref) => Effect.succeed(Option.fromUndefinedOr(questions.get(ref))),\n    turn: (ref) => Effect.succeed(Tool.userTurnOf(input.messages, ROOT.id, ref)),\n  }\n  const program = Effect.forEach(each.calls, (call, at) => Effect.exit(Effect.suspend(() => Tool.answerOf(decode(call), ROOT, each.now + at, reads))))\n  const answers = await Effect.runPromise(Effect.provide(program, Layer.merge(MemoryRecord.layer, Layer.succeed(Service.Evidence, evidence))))\n  results.push({ setup: answers.slice(0, -1).every(Exit.isSuccess), last: Exit.isSuccess(answers[answers.length - 1]) })\n}\nconsole.log(JSON.stringify(results))\n"

/** `command` in `cwd`: its exit code and its output. */
const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: "ignore", stderr: "inherit", forceKillAfter: "5 seconds" }))
      const [code, out] = yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText(), Stream.mkString)], { concurrency: 2 })
      return { code: Number(code), out }
    }),
  )

/** The model's folder: 6fecc6b4's mods/orchestrate as git holds it, its packages linked as today's, and the runner. */
const model = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const top = (yield* run("git", ["rev-parse", "--show-toplevel"], ".")).out.trim()
  const dir = `${top}/node_modules/.cache/commitments-model/${INSTALLED}`
  if (!(yield* fs.exists(`${dir}/runner.ts`))) {
    yield* fs.makeDirectory(dir, { recursive: true })
    expect((yield* run("git", ["-C", top, "archive", "--format=tar", "-o", `${dir}/orchestrate.tar`, INSTALLED, "mods/orchestrate"], top)).code).toBe(0)
    expect((yield* run("tar", ["-xf", `${dir}/orchestrate.tar`, "-C", dir], top)).code).toBe(0)
    yield* fs.symlink(`${top}/mods/orchestrate/node_modules`, `${dir}/mods/orchestrate/node_modules`)
    yield* fs.writeFileString(`${dir}/runner.ts`, RUNNER)
  }
  return dir
})

/** The owner's questions as the model reads them: the world's, their answers plain. */
const questionsNow = () => [...world.questions.entries()].map(([ref, held]) => [ref, { ref: held.ref, question: held.question, answered: Option.getOrNull(held.answered) }] as const)

interface Case {
  readonly calls: ReadonlyArray<Schema.Json>
  readonly now: number
  readonly questions: ReturnType<typeof questionsNow>
}

/** `cases` on 6fecc6b4's tool, a fresh record each: whether each setup all passed, and whether its last call passed. */
const installed = (cases: ReadonlyArray<Case>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* model
    const file = `${dir}/cases-${cases.length}-${cases.reduce((sum, each) => sum + each.calls.length, 0)}.json`
    yield* fs.writeFileString(file, encodeJson({ t0: T0, messages: MESSAGES, receipts: [...RECEIPTS], documents: [...DOCUMENTS], cases }))
    const done = yield* run("bun", ["runner.ts", file], dir)
    expect(done.code).toBe(0)
    return decodeAnswers(done.out)
  })

/** `calls` on a fresh record of today's tool: whether the last passed (its setup passing too). */
const today = (calls: ReadonlyArray<Schema.Json>, now: number) =>
  Effect.provide(
    Effect.gen(function* () {
      const answers = yield* Effect.forEach(calls, (each, at) => Effect.exit(Effect.suspend(() => answerOf(decode(each), ROOT, now + at, READS))))
      return Arr.every(answers.slice(0, -1), Exit.isSuccess) && Option.exists(Arr.last(answers), Exit.isSuccess)
    }),
    Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE)),
  )

/** The class a referent allows when the call names none (commitments-tool.ts `classOf`, as 6b002ef4 forgave it): a decide's guarantee when its kind takes one, a defer's only class. */
const classOf = (action: "decide" | "defer", referent: ReferentInput) => {
  const classes = REASON_CLASSES.filter((each) => KINDS_OF[each].includes(referent.kind))
  return Match.value(action).pipe(
    Match.when("decide", () => Option.liftPredicate("guarantee" as const, (each) => classes.includes(each))),
    Match.orElse(() => Option.flatMap(Option.liftPredicate(classes, (each) => each.length === 1), Arr.head)),
  )
}

/**
 * The slips later rounds forgave on purpose (6b002ef4: a call that lacks only a field the tool can derive succeeds and
 * records the same rows), each a rewrite of a call into the one 6fecc6b4 took. A call today passes that 6fecc6b4
 * refused only when 6fecc6b4 takes it with these rewrites made.
 */
const FORGIVEN: ReadonlyArray<readonly [string, (input: Schema.JsonObject) => Schema.JsonObject]> = [
  ["an unknown top-level key is ignored", (input) => Object.fromEntries(Object.entries(input).filter(([key]) => key === "action" || Arr.contains<string>(FIELDS[decode(input).action], key)))],
  ["ids are trimmed", (input) => ({ ...input, ...Option.getOrElse(Option.map(Option.liftPredicate(input.id, Predicate.isString), (id) => ({ id: id.trim() })), () => ({})) })],
  ["an owner add's source_ref is the session's newest user turn", (input) => ({ ...input, ...Option.getOrElse(Option.as(Option.liftPredicate(input, (each) => each.action === "add" && Predicate.isUndefined(each.source_ref) && (each.source_kind === "owner-ask" || each.source_kind === "owner-answer")), { source_ref: "ses_root/msg_1" }), () => ({})) })],
  ["an assign by the root with no owner is the root's", (input) => ({ ...input, ...Option.getOrElse(Option.as(Option.liftPredicate(input, (each) => each.action === "assign" && Predicate.isUndefined(each.owner_lane) && Predicate.isUndefined(each.owner_session)), { owner_lane: "root" }), () => ({})) })],
  ["a lane named by its workspace path is its unit", (input) => ({ ...input, ...Option.getOrElse(Option.map(Option.liftPredicate(input.owner_lane, (lane): lane is string => Predicate.isString(lane) && lane.includes("/")), (lane) => ({ owner_lane: Option.getOrElse(Arr.last(lane.split("/").filter((part) => part !== "")), () => lane) })), () => ({})) })],
  ["reason_class is the one its referent allows when not named", (input) => {
    const made = decode(input)
    const classed = (action: "decide" | "defer") =>
      Option.getOrElse(
        Option.map(Option.flatMap(Option.filter(Option.fromUndefinedOr(made.referent), () => Predicate.isUndefined(made.reason_class)), (referent) => classOf(action, referent)), (reason_class) => ({ ...input, reason_class })),
        () => input,
      )
    return Match.value(made.action).pipe(
      Match.when("decide", () => classed("decide")),
      Match.when("defer", () => classed("defer")),
      Match.orElse(() => input),
    )
  }],
  // As 6b002ef4 meant it: his answer is his word on the commitment its question asks about (names its id), never another's.
  ["a drop of an owner's commitment on his answered question about it takes that question as his word", (input) => {
    const made = decode(input)
    const question = Option.flatMap(Option.fromUndefinedOr(made.referent), (referent) => Match.value(referent).pipe(Match.when({ kind: "owner-question" }, (each) => Option.some(each.id)), Match.orElse(() => Option.none<string>())))
    return Option.getOrElse(
      Option.map(Option.filter(question, (id) => made.action === "decide" && Predicate.isUndefined(made.ref) && asksAbout(id, (made.id ?? "").trim())), (ref) => ({ ...input, ref })),
      () => input,
    )
  }],
]
/**
 * The calls the owner's ruling of 2026-12-20 opened on purpose ("let's just make it so the orchestrator can do this"):
 * the root closes any commitment, the owner's included, on its why and evidence, with no question to him first; a
 * unit of the run is a referent. Each by name; a call 6fecc6b4 refused that passes today must be one of them or forgiven.
 */
const OPENED: ReadonlyArray<readonly [string, (input: Schema.JsonObject) => boolean]> = [
  ["the root closes on its evidence: another commitment, a unit, a receipt, a commit or an owner question he answered", (input) => {
    const made = decode(input)
    return made.action === "decide" && Option.exists(Option.fromUndefinedOr(made.referent), (referent) => ["commitment", "unit", "receipt", "commit", "owner-question"].includes(referent.kind))
  }],
  ["the root closes the owner's commitment with no word of his asked for", (input) => {
    const made = decode(input)
    return made.action === "decide" && Option.exists(Option.fromUndefinedOr(made.id), (id) => ["o1", "o2"].includes(id.trim()))
  }],
  ["a defer waits on a unit of the run", (input) => {
    const made = decode(input)
    return made.action === "defer" && Option.exists(Option.fromUndefinedOr(made.referent), (referent) => referent.kind === "unit")
  }],
]
const openedOnPurpose = (input: Schema.Json): boolean =>
  Match.value(input).pipe(
    Match.when((each: Schema.Json): each is Schema.JsonObject => Predicate.isObjectKeyword(each) && !Arr.isArray(each), (each) => OPENED.some(([, opens]) => opens(each))),
    Match.orElse(() => false),
  )

/** Whether the owner question `id` (this session's) asks about commitment `row`: its words name its id, whole. */
const asksAbout = (id: string, row: string) =>
  Option.exists(Option.fromUndefinedOr(world.questions.get(`ses_root:${id}`)), (held) => held.question.split(/[^A-Za-z0-9._-]+/).some((word) => word.replace(/\.+$/, "") === row))
const forgiven = (input: Schema.Json): Schema.Json =>
  Match.value(input).pipe(
    Match.when((each: Schema.Json): each is Schema.JsonObject => Predicate.isObjectKeyword(each) && !Arr.isArray(each), (each) => Arr.reduce(FORGIVEN, each, (made, [, rewrite]) => rewrite(made))),
    Match.orElse((each) => each),
  )

/** For each seed, each call on a fresh record of both tools after the same setup: the calls 6fecc6b4 refused that pass today unforgiven. */
const lawOver = (seeds: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>) =>
  Effect.gen(function* () {
    const drafts: Array<{ readonly input: Schema.Json; readonly setup: ReadonlyArray<Schema.Json>; readonly questions: Case["questions"]; readonly today: boolean }> = []
    for (const seed of Arr.range(1, seeds)) {
      const pick = random(seed)
      asked(pick)
      const setup = SETUP(pick)
      for (const input of calls(pick)) drafts.push({ input, setup, questions: questionsNow(), today: yield* today([...setup, input], T0) })
    }
    const old = yield* installed(drafts.map((each) => ({ calls: [...each.setup, each.input], now: T0, questions: each.questions })))
    const compared = drafts.filter((_, at) => Option.exists(Arr.get(old, at), (each) => each.setup))
    const opened = drafts.filter((each, at) => each.today && !openedOnPurpose(each.input) && Option.exists(Arr.get(old, at), (seen) => seen.setup && !seen.last))
    const forgivenOld = yield* installed(opened.map((each) => ({ calls: [...each.setup, forgivenIn(each.input, each.questions)], now: T0, questions: each.questions })))
    return { opened: opened.flatMap((each, at) => Arr.filter([each.input], () => !Option.exists(Arr.get(forgivenOld, at), (seen) => seen.last))), compared: compared.length }
  })

/** `input` with every forgiven slip rewritten, over the questions its seed drew. */
const forgivenIn = (input: Schema.Json, held: Case["questions"]) => {
  world.questions = new Map(held.map(([ref, each]) => [ref, { ref: each.ref, question: each.question, answered: Option.fromNullishOr(each.answered) }]))
  return forgiven(input)
}

describe("nothing the installed build refuses passes now, but a slip a later round forgave", () => {
  const onHost = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>) => Effect.provide(body, BunServices.layer)

  it.effect("over every required field of every action", () =>
    onHost(
      Effect.gen(function* () {
        const seen = yield* lawOver(6, () => missing)
        expect(seen.opened).toEqual([])
        expect(seen.compared).toBeGreaterThan(100)
      }),
    ),
  )

  it.effect("over every reason class against every referent kind, with his answers about this commitment and about another", () =>
    onHost(
      Effect.gen(function* () {
        const seen = yield* lawOver(8, () => reasons)
        expect(seen.opened).toEqual([])
        expect(seen.compared).toBeGreaterThan(300)
      }),
    ),
  )

  it.effect("over seeded calls of real and unreal values", () =>
    onHost(
      Effect.gen(function* () {
        const seen = yield* lawOver(40, (pick) => Array.from({ length: 12 }, () => drawn(pick)))
        expect(seen.opened).toEqual([])
        expect(seen.compared).toBeGreaterThan(300)
      }),
    ),
  )

  it.effect("the verifier's case: o5 citing his answer about o4, refused by 6fecc6b4, is opened by the owner's ruling; his no about o5 holds it", () =>
    onHost(
      Effect.gen(function* () {
        asked(() => 1)
        answer("ses_root:q1", "May I drop o4: the owner asked for the dock row?", T0 + 60_000)
        const add = { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o4", title: "the owner asked for the dock row" }, { id: "o5", title: "the owner asked for the badge" }] }
        const across = { action: "decide", id: "o5", why: "the owner dropped it", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } }
        const old = yield* installed([{ calls: [add, across], now: T0 + 90_000, questions: questionsNow() }])
        expect(old).toEqual([{ setup: true, last: false }])
        expect(openedOnPurpose(across)).toBe(true)
        expect(yield* today([add, across], T0 + 90_000)).toBe(true)
        answer("ses_root:q2", "May I drop o5: the owner asked for the badge?", T0 + 70_000, "no, keep it")
        expect(yield* today([add, across], T0 + 90_000)).toBe(false)
        expect(yield* today([add, { ...across, id: "o4" }], T0 + 90_000)).toBe(true)
      }),
    ),
  )
})
