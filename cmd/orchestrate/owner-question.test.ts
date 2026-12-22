// @reads all
// @reads-reason computed read at mods/orchestrate/sqlite/record.ts: if (yield* fs.exists(day)) return
// The owner-question pointer's law, over seeded sequences of ask / answer (delivered or not) / dismiss / withdraw /
// decide / defer / reopen in one root session: a decide whose guarantee points at an owner question closes the commitment
// only when the owner picked the option that closes it on a question whose field names it, and keeps the answer as it
// stood; another option, or words he typed (the closing option's own label among them), close nothing, and as his latest
// answer about it they hold it. One pointing at an open, withdrawn, dismissed or unknown question never closes; a defer waits only on an open one; a reopen restores the
// commitment with its history kept; and after a restart of the store (a new connection on the same file) each
// decision still reads with its question's ref and the owner's answer.
//
// The questions plugin's side is its own decider (`Questions`) and `ownerQuestionOf`, read through the orchestrate
// plugin's `questionSeenOf`, as the server's `answered` RPC answers it; the record is the SQLite store on a scratch file.
import { expect } from "bun:test"
import { Array as Arr, Effect, Layer, Match, Option, Result } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { AnswerQuestions, Ask, Delivered, Dismiss, EMPTY, type Given, keptIn, openOf, ownerQuestionOf, questionOf, Questions, type Command as QuestionCommand, type Sheet } from "@dotfiles/opencode-questions/question"
import { fieldOf, replyOf } from "@dotfiles/opencode-questions/form"
import { answeredInput, keptSeenOf, questionSeenOf } from "@dotfiles/opencode-orchestrate/asking"
import { answerOf, type CommitmentsInput, historyAnswer, type Reads } from "@dotfiles/opencode-orchestrate/commitments-tool"
import { noEvidence } from "@dotfiles/opencode-orchestrate/reasons"
import { CommitmentRecord } from "@dotfiles/opencode-orchestrate/service"
import * as Sqlite from "@dotfiles/opencode-orchestrate/sqlite/record"
import { simulationTest } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"

const ROOT = "ses-root"
const ACTOR = { id: ROOT, role: "root" } as const
const T0 = 1_800_000_000_000
const IDS = ["drop-a", "drop-b", "drop-c"] as const
const SEEDS = 40
const STEPS = 40
const MOVES = ["ask", "answer", "withdraw", "dismiss", "decide", "decide", "defer", "reopen"] as const

/** mulberry32: a seeded generator in 32-bit integer steps, so the same seed walks the same sequence. */
const random = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** What the model holds of a question: open, answered (with the answer) or gone unanswered (withdrawn, dismissed, dropped). */
type Held = { readonly state: "open"; readonly about: string } | { readonly state: "answered"; readonly answer: string; readonly closes: boolean; readonly about: string; readonly at: number } | { readonly state: "gone" }
/** A commitment as the model holds it: its state, and the question ref and answer a decision closed it on. */
type Row = { readonly state: "open" } | { readonly state: "decided"; readonly on: string; readonly answer: string }

interface World {
  readonly pick: (below: number) => number
  readonly questions: Map<string, Held>
  readonly rows: Map<string, Row>
  sheet: Sheet
  asked: number
  now: number
  step: number
}

/** The cases the walks reached, so the law is shown on each side of it. */
const reached = new Set<string>()

const stateOf = (held: Option.Option<Held>): string => Option.match(held, { onNone: () => "unknown", onSome: (each) => each.state })

/** The questions decider's answer to `command`, folded into the world's sheet; a refusal changes nothing. */
const applied = (world: World, command: QuestionCommand) =>
  Effect.map(Effect.result(Questions.decide(world.sheet, command, world.now)), (decided) => {
    world.sheet = Result.match(decided, { onFailure: () => world.sheet, onSuccess: (events) => fold(Questions, events, world.sheet) })
  })

/** The questions plugin as the server's `answered` reads it, over the world's sheet: this session's questions only. */
const readsOf = (world: World): Reads => ({
  facts: () => Effect.succeed({ now: T0, onMain: new Set<string>(), gone: new Set<string>() }),
  register: () => Effect.die("no register"),
  checkout: "/nonexistent/owner-question-checkout",
  question: (ref) => {
    const { sessionID, id } = answeredInput(ref)
    return Effect.succeed(Option.flatMap(Option.liftPredicate(ownerQuestionOf(world.sheet, id), () => sessionID === ROOT), (read) => questionSeenOf(ref, read)))
  },
  // The session's answered questions, as the questions plugin keeps them.
  answered: Effect.sync(() => keptSeenOf(ROOT, { answered: keptIn(world.sheet) })),
})

/** The question a walk asks about `about`: its words name every commitment, so only its field says which. */
const askOf = (about: string) => `Of ${IDS.join(", ")}, may I drop number ${IDS.findIndex((id) => id === about) + 1}?`

const call = (world: World, input: CommitmentsInput) => Effect.result(answerOf(input, ACTOR, world.now, readsOf(world)))
const textOf = (done: Result.Result<string, unknown>): string => Result.getOrElse(done, () => "")

/** The record's states are the model's, and the list of open ones names exactly the open ones. */
const agrees = (world: World) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* CommitmentRecord).read
    for (const [each, expected] of world.rows) expect(snapshot.commitments.get(each)?.state).toBe(expected.state)
    const lines = textOf(yield* call(world, { action: "list" })).split("\n").slice(1)
    for (const [each, expected] of world.rows) expect(lines.some((line) => line.startsWith(`${each} [`))).toBe(expected.state === "open")
  })

const ask = (world: World) =>
  Effect.gen(function* () {
    world.asked += 1
    // The drop ask of a commitment the generator picks.
    const about = IDS[world.pick(IDS.length)] ?? "drop-a"
    yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: askOf(about), commitment: about, options: [{ label: `Yes, drop ${about}`, closes: true }, { label: `No, keep ${about}` }], assume: `No, keep ${about}` }], withdraw: [] }))
    // Asked again, the open one with the same words gives way to it: gone unanswered.
    for (const [id, held] of world.questions) if (held.state === "open" && held.about === about) world.questions.set(id, { state: "gone" })
    world.questions.set(`q${world.asked}`, { state: "open", about })
    // Past eight open the oldest drops, as the store does: gone unanswered.
    const open = [...world.questions].filter(([, held]) => held.state === "open")
    for (const [id] of open.slice(0, Math.max(0, open.length - 8))) world.questions.set(id, { state: "gone" })
  })

/** What his /answer form gives for `id`: the option labelled `label` picked, or `label` typed. */
const inForm = (world: World, id: string, said: { readonly label: string; readonly picked: boolean }): ReadonlyArray<Given> =>
  Option.match(Arr.findFirst(openOf(world.sheet.rows), (row) => row.id === id), {
    onNone: () => [{ id, answer: said.label }],
    onSome: (row) => {
      const field = fieldOf(questionOf(row))
      const option = Option.filter(Arr.findFirst(field.options, (each) => each.label.startsWith(said.label)), () => said.picked)
      const value = Option.getOrElse(Option.map(option, (each) => each.value), () => said.label)
      return (replyOf({ [field.key]: value }, ROOT) ?? []).flatMap((reply) => reply.answers)
    },
  })

/** The owner answers `id`; half the time its letter is delivered and the row goes, which the kept answer must outlive. */
const answer = (world: World, id: string, held: Option.Option<Held>) =>
  Effect.gen(function* () {
    const about = Option.getOrElse(Option.flatMap(held, (each) => Match.value(each).pipe(Match.when({ state: "gone" }, () => Option.none<string>()), Match.orElse((asked) => Option.some(asked.about)))), () => "drop-a")
    // His pick of the closing option or of the keeping one in the form, or words he typed there, the closing label among them.
    const made = [`Yes, drop ${about}`, `No, keep ${about}`].map((label) => ({ label, picked: true }))
    const said = [...made, { label: `Yes, drop ${about}`, picked: false }, { label: `Drop it (${world.step})`, picked: false }][world.pick(4)] ?? { label: "", picked: false }
    const given = said.label
    const closes = said.picked && given === `Yes, drop ${about}`
    const delivery = `d${String(world.step).padStart(4, "0")}`
    yield* applied(world, AnswerQuestions.make({ answers: inForm(world, id, said), delivery }))
    if (stateOf(held) === "open") world.questions.set(id, { state: "answered", answer: given, closes, about, at: world.now })
    if (world.pick(2) === 0) yield* applied(world, Delivered.make({ delivery }))
  })

/** The question goes unanswered (withdrawn or dismissed) when it is open. */
const gone = (world: World, id: string, held: Option.Option<Held>, command: QuestionCommand) =>
  Effect.map(applied(world, command), () => {
    if (stateOf(held) === "open") world.questions.set(id, { state: "gone" })
  })

const decide = (world: World, target: string, id: string, held: Option.Option<Held>) =>
  Effect.gen(function* () {
    const ref = `${ROOT}:${id}`
    const open = world.rows.get(target)?.state === "open"
    const done = yield* call(world, { action: "decide", id: target, why: "the owner dropped it", reason_class: "guarantee", referent: { kind: "owner-question", id: [id, ref][world.pick(2)] ?? id } })
    // Only his closing pick about the target is evidence; his latest answer about it, when it is anything else, holds it.
    const answered = Option.filter(held, (each) => each.state === "answered")
    const about = [...world.questions.values()].flatMap((each) => Match.value(each).pipe(Match.when({ state: "answered" }, (given) => Arr.filter([given], () => given.about === target)), Match.orElse(() => [])))
    const no = Option.exists(Arr.last(about.toSorted((a, b) => a.at - b.at)), (latest) => !latest.closes)
    const closing = Option.exists(answered, (each) => each.state === "answered" && each.about === target && each.closes)
    if (open) reached.add(`decide on ${stateOf(held)}`)
    if (open && Option.isSome(answered) && no) reached.add("decide held by his latest answer")
    if (open && !no && Option.isSome(answered) && !closing) reached.add("decide on an answer that closes nothing of it")
    expect(Result.isSuccess(done)).toBe(open && closing && !no)
    Option.map(Option.filter(answered, () => open && closing && !no), (each) => world.rows.set(target, { state: "decided", on: ref, answer: Match.value(each).pipe(Match.when({ state: "answered" }, (given) => given.answer), Match.orElse(() => "")) }))
    // A refusal on an open commitment names the question's ref, or his latest answer about it.
    const words = String(Result.getFailure(done).pipe(Option.getOrElse(() => "")))
    if (open && no) expect(words).toContain(`not his pick of an option that closes ${target}`)
    else if (open && !closing) expect(words).toContain(ref)
    yield* agrees(world)
  })

const defer = (world: World, target: string, id: string, held: Option.Option<Held>) =>
  Effect.gen(function* () {
    const open = world.rows.get(target)?.state === "open"
    const done = yield* call(world, { action: "defer", id: target, reason_class: "dependency", referent: { kind: "owner-question", id } })
    if (open) reached.add(`defer on ${stateOf(held)}`)
    expect(Result.isSuccess(done)).toBe(open && stateOf(held) === "open")
    yield* agrees(world)
  })

const reopen = (world: World, target: string) =>
  Effect.gen(function* () {
    const decided = world.rows.get(target)?.state === "decided"
    expect(Result.isSuccess(yield* call(world, { action: "reopen", id: target }))).toBe(decided)
    if (decided) {
      reached.add("reopen")
      world.rows.set(target, { state: "open" })
      expect(textOf(yield* call(world, { action: "history", id: target }))).toContain(" decided ")
    }
    yield* agrees(world)
  })

/** One step of the walk: a move the generator picks, on a question and a commitment it picks. */
const stepOf = (world: World) => {
  world.now += 1000
  const move = MOVES[world.pick(MOVES.length)] ?? "ask"
  const id = `q${1 + world.pick(world.asked + 2)}`
  const held = Option.fromUndefinedOr(world.questions.get(id))
  // Half the time the commitment the picked question is about, so closing picks are decided on; else any.
  const drawn = IDS[world.pick(IDS.length)] ?? "drop-a"
  const target = Option.getOrElse(
    Option.flatMap(Option.filter(held, () => world.pick(2) === 0), (each) => Match.value(each).pipe(Match.when({ state: "gone" }, () => Option.none<string>()), Match.orElse((asked) => Option.some(asked.about)))),
    () => drawn,
  )
  // Nothing is asked yet: the first move asks.
  const chosen = Option.match(Option.liftPredicate(world.asked, (count) => count > 0), { onNone: () => "ask" as const, onSome: () => move })
  return Match.value(chosen).pipe(
    Match.when("ask", () => ask(world)),
    Match.when("answer", () => answer(world, id, held)),
    Match.when("withdraw", () => gone(world, id, held, Ask.make({ sessionID: ROOT, questions: [], withdraw: [id] }))),
    Match.when("dismiss", () => gone(world, id, held, Dismiss.make({ id }))),
    Match.when("decide", () => decide(world, target, id, held)),
    Match.when("defer", () => defer(world, target, id, held)),
    Match.orElse(() => reopen(world, target)),
  )
}

/** After a restart (a new connection and store on the file), each decision reads with its question's ref and the answer. */
const afterRestart = (world: World, path: string) =>
  Effect.gen(function* () {
    const again = Sqlite.reattached(path)
    for (const [each, expected] of world.rows) {
      if (expected.state !== "decided") continue
      const history = historyAnswer(each, yield* again.store.history("commitment", each))
      const decided = history.split("\n").filter((line) => line.includes(" decided "))
      expect(decided.at(-1)).toContain(`guarantee owner-question/${expected.on}`)
      expect(decided.at(-1)).toContain(`the owner answered: "${expected.answer}"`)
      expect((yield* again.store.read).commitments.get(each)?.reason).toEqual(Option.some({ reasonClass: "guarantee", referent: `owner-question/${expected.on}` }))
    }
    again.close()
  })

const walk = (seed: number, path: string) =>
  Effect.gen(function* () {
    const world: World = { pick: random(seed), questions: new Map(), rows: new Map(IDS.map((id) => [id, { state: "open" }])), sheet: EMPTY, asked: 0, now: T0, step: 0 }
    yield* call(world, { action: "add", source_kind: "owner-answer", source_ref: `${ROOT}:q0`, parts: IDS.map((id) => ({ id, title: `Owed ${id}` })) })
    for (world.step = 0; world.step < STEPS; world.step += 1) yield* stepOf(world)
    yield* agrees(world)
    yield* afterRestart(world, path)
    return [...world.rows.values()].filter((row) => row.state === "decided").length
  })

/** One seed's walk on its own scratch record, the record and an evidence reader that finds nothing provided once. */
const seeded = (seed: number) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("owner-question-")),
    (dir) => walk(seed, `${dir.path}/record.db`).pipe(Effect.provide(Layer.merge(Sqlite.layerScratch(`${dir.path}/record.db`), noEvidence))),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

simulationTest(
  "an owner question closes a commitment only once the owner picked the option that closes it, and the decision outlives a restart",
  Effect.gen(function* () {
    const closed = yield* Effect.forEach(Array.from({ length: SEEDS }, (_, seed) => seed + 1), seeded)
    expect(closed.reduce((sum, each) => sum + each, 0)).toBeGreaterThan(0)
    expect([...reached].toSorted()).toEqual(["decide held by his latest answer", "decide on an answer that closes nothing of it", "decide on answered", "decide on gone", "decide on open", "decide on unknown", "defer on answered", "defer on gone", "defer on open", "defer on unknown", "reopen"])
  }),
)

simulationTest(
  "the kept answer is the owner's word only: a dismissed, withdrawn or never-asked question has none",
  Effect.gen(function* () {
    const world: World = { pick: random(0), questions: new Map(), rows: new Map(), sheet: EMPTY, asked: 0, now: T0, step: 0 }
    yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: "A?", assume: "a" }, { question: "B?", assume: "b" }, { question: "C?", assume: "c" }], withdraw: [] }))
    const asked = world.sheet
    world.now = T0 + 1
    yield* applied(world, AnswerQuestions.make({ answers: [{ id: "q1", answer: "drop" }], dismissed: ["q2"], delivery: "d1" }))
    yield* applied(world, Delivered.make({ delivery: "d1" }))
    yield* applied(world, Ask.make({ sessionID: ROOT, questions: [], withdraw: ["q3"] }))
    expect([1, 2, 3, 4].map((n) => ownerQuestionOf(world.sheet, `q${n}`).state)).toEqual(["answered", "unknown", "unknown", "unknown"])
    expect(ownerQuestionOf(world.sheet, "q1")).toEqual({ state: "answered", id: "q1", question: "A?", answer: "drop", at: T0 + 1 })
    expect(questionSeenOf(`${ROOT}:q1`, ownerQuestionOf(world.sheet, "q1"))).toEqual(Option.some({ ref: `${ROOT}:q1`, answered: Option.some({ answer: "drop", at: T0 + 1, closes: Option.none() }) }))
    expect(questionSeenOf(`${ROOT}:q3`, ownerQuestionOf(world.sheet, "q3"))).toEqual(Option.none())
    expect(questionSeenOf(`${ROOT}:q3`, ownerQuestionOf(asked, "q3"))).toEqual(Option.some({ ref: `${ROOT}:q3`, answered: Option.none() }))
  }),
)
