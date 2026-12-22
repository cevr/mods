// The queue check's notices line (mods/orchestrate/commitments-tool.ts `sectionOf`): a root's decision on what the
// owner asked for waits on the owner's sight, and the line names the call that records it. Over seeded sequences of
// add / decide / reopen / seen on a scratch record, a decided owner-sourced row is listed as not yet seen until the
// owner-seen event exists and never after; the call the line names is exactly the rows it lists, and making it clears
// them. The owner's answer to a question, even one naming the closings, is the questions decider's and records no
// sight: only the seen call does.
import { expect } from "bun:test"
import { Array as Arr, Effect, Layer, Match, Option, Result } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { AnswerQuestions, Ask, Delivered, EMPTY, ownerQuestionOf, Questions, type Command as QuestionCommand, type Sheet } from "@dotfiles/opencode-questions/question"
import { answeredInput, questionSeenOf } from "@dotfiles/opencode-orchestrate/asking"
import { answerOf, type CommitmentsInput, listedOf, type Reads, sectionKeys, sectionOf } from "@dotfiles/opencode-orchestrate/commitments-tool"
import { noEvidence } from "@dotfiles/opencode-orchestrate/reasons"
import type { Snapshot } from "@dotfiles/opencode-orchestrate/record"
import { CommitmentRecord } from "@dotfiles/opencode-orchestrate/service"
import * as Sqlite from "@dotfiles/opencode-orchestrate/sqlite/record"
import type { Facts } from "@dotfiles/opencode-orchestrate/standing"
import { simulationTest } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"

const ROOT = "ses-root"
const ACTOR = { id: ROOT, role: "root" } as const
const T0 = 1_800_000_000_000
const IDS = ["own-a", "own-b", "own-c", "own-d", "own-e"] as const
const SEEDS = 8
const STEPS = 24
const MOVES = ["decide", "decide", "seen", "reopen", "list"] as const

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

/** A row as the law's model holds it: open, or decided and seen (or not) by the owner. */
interface Row {
  state: "open" | "decided"
  seen: boolean
}

interface World {
  readonly pick: (below: number) => number
  readonly rows: Map<string, Row>
  sheet: Sheet
  now: number
  step: number
}

/** The cases the walks reached, so the law is shown on each side of it. */
const reached = new Set<string>()

/** The questions decider's answer to `command`, folded into the world's sheet; a refusal changes nothing. */
const applied = (world: World, command: QuestionCommand) =>
  Effect.map(Effect.result(Questions.decide(world.sheet, command, world.now)), (decided) => {
    world.sheet = Result.match(decided, { onFailure: () => world.sheet, onSuccess: (events) => fold(Questions, events, world.sheet) })
  })

/** The questions plugin as the server's `answered` reads it, over the world's sheet: this session's questions only. */
const readsOf = (world: World): Reads => ({
  facts: () => Effect.succeed(factsOf(world)),
  register: () => Effect.die("no register"),
  checkout: "/nonexistent/queue-check-seen",
  question: (ref) => {
    const { sessionID, id } = answeredInput(ref)
    return Effect.succeed(Option.flatMap(Option.liftPredicate(ownerQuestionOf(world.sheet, id), () => sessionID === ROOT), (read) => questionSeenOf(ref, read)))
  },
})

const factsOf = (world: World): Facts => ({ now: world.now, onMain: new Set<string>(), gone: new Set<string>() })
const call = (world: World, input: CommitmentsInput) => Effect.result(answerOf(input, ACTOR, world.now, readsOf(world)))
const snapshotNow = Effect.flatMap(CommitmentRecord, (record) => record.read)
const eventsNow = Effect.flatMap(CommitmentRecord, (record) => record.events)

/** The ids the section lists as not yet seen, in the order its keys give them. */
const noticeIdsOf = (snapshot: Snapshot): ReadonlyArray<string> =>
  sectionKeys(listedOf(snapshot, { now: T0, onMain: new Set<string>(), gone: new Set<string>() }))
    .filter((key) => key.startsWith("notice:"))
    .map((key) => key.slice("notice:".length))

/** The notices line, or none when nothing waits on the owner's sight. */
const noticeLineOf = (snapshot: Snapshot): Option.Option<string> =>
  Option.fromUndefinedOr(sectionOf(listedOf(snapshot, { now: T0, onMain: new Set<string>(), gone: new Set<string>() })).find((line) => line.startsWith("- closed by decision")))

/** The ids the line names in the seen call it says records them; the law reads the call it is told, never a shape it assumes. */
const seenCallOf = (line: string): ReadonlyArray<string> => {
  const match = /commitments\(\{ action: "seen", ids: (\[[^\]]*\]) \}\)/.exec(line)
  expect(match).not.toBeNull()
  const ids = Option.getOrElse(Option.map(Option.fromNullishOr(match), (found) => Option.getOrElse(Option.fromNullishOr(found[1]), () => "[]")), () => "[]")
  return [...ids.matchAll(/"([^"]*)"/g)].map((found) => Option.getOrElse(Option.fromNullishOr(found[1]), () => ""))
}

/** The record's states are the model's, and the line lists exactly the decided rows not yet seen, naming exactly them. */
const agrees = (world: World) =>
  Effect.gen(function* () {
    const snapshot = yield* snapshotNow
    for (const [id, expected] of world.rows) {
      const row = Option.map(Option.fromUndefinedOr(snapshot.commitments.get(id)), (each) => [each.state, Option.isSome(each.noticeUntil)] as const)
      expect(row).toEqual(Option.some([expected.state, expected.state === "decided" && !expected.seen] as const))
    }
    const expected = [...world.rows].flatMap(([id, row]) => Arr.filter([id], () => row.state === "decided" && !row.seen)).sort()
    expect(noticeIdsOf(snapshot)).toEqual(expected)
    const line = noticeLineOf(snapshot)
    if (expected.length === 0) {
      expect(line).toEqual(Option.none())
      reached.add("cleared")
      return
    }
    // The line names the rows it lists (at most ten a line), and no row it does not list.
    expect(seenCallOf(Option.getOrThrow(line))).toEqual(expected.slice(0, 10))
  })

/** The seen call the line names, made: it clears exactly the rows the line listed, and nothing else. */
const recordSeen = (world: World) =>
  Effect.gen(function* () {
    const line = noticeLineOf(yield* snapshotNow)
    if (Option.isNone(line)) return
    const before = noticeIdsOf(yield* snapshotNow)
    const named = seenCallOf(line.value)
    expect(named).toEqual(before.slice(0, 10))
    expect(Result.isSuccess(yield* call(world, { action: "seen", ids: named }))).toBe(true)
    for (const id of named) {
      const row = world.rows.get(id)
      if (row?.state === "decided") row.seen = true
    }
    reached.add("seen")
    yield* agrees(world)
  })

const pickRow = (world: World, keeps: (row: Row) => boolean): Option.Option<string> => {
  const ids = [...world.rows].flatMap(([id, row]) => Arr.filter([id], () => keeps(row)))
  return Option.flatMap(Arr.head(ids), () => Option.fromUndefinedOr(ids[world.pick(ids.length)]))
}

/** He approves dropping each of `ids`, one drop ask each in the commitments tool's words (q2 onwards): its question per id. */
const approved = (world: World, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const [at, id] of ids.entries()) {
      world.now += 1
      yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: `May I drop ${id}: Owed ${id}?`, commitment: id, options: [{ label: `Yes, drop ${id}`, closes: true }, { label: `No, keep ${id}` }], assume: `No, keep ${id}` }], withdraw: [] }))
      world.now += 1
      yield* applied(world, AnswerQuestions.make({ answers: [{ id: `q${at + 2}`, answer: `Yes, drop ${id}`, picked: 0 }], delivery: `a${at}` }))
      yield* applied(world, Delivered.make({ delivery: `a${at}` }))
    }
  })
const askOf = (id: string, ids: ReadonlyArray<string>) => `q${ids.indexOf(id) + 2}`

const decide = (world: World) =>
  Effect.gen(function* () {
    const picked = pickRow(world, (row) => row.state === "open")
    if (Option.isNone(picked)) return
    const id = picked.value
    const done = yield* call(world, { action: "decide", id, why: "the owner accepted it", reason_class: "guarantee", referent: { kind: "owner-question", id: askOf(id, IDS) } })
    expect(Result.isSuccess(done)).toBe(true)
    world.rows.set(id, { state: "decided", seen: false })
    reached.add("decided")
    yield* agrees(world)
  })

const reopen = (world: World) =>
  Effect.gen(function* () {
    const picked = pickRow(world, (row) => row.state === "decided")
    if (Option.isNone(picked)) return
    const id = picked.value
    expect(Result.isSuccess(yield* call(world, { action: "reopen", id }))).toBe(true)
    world.rows.set(id, { state: "open", seen: false })
    reached.add("reopened")
    yield* agrees(world)
  })

const list = (world: World) =>
  Effect.gen(function* () {
    const done = yield* call(world, { action: "list", all: true })
    expect(Result.isSuccess(done)).toBe(true)
    const lines = Result.getOrElse(done, () => "").split("\n")
    for (const [id, row] of world.rows) {
      const line = lines.find((each) => each.startsWith(`${id} [`))
      expect(line?.startsWith(`${id} [decided`)).toBe(row.state === "decided")
    }
    yield* agrees(world)
  })

/** One step of the walk: a move the generator picks. */
const stepOf = (world: World) => {
  world.now += 1000
  const move = Option.getOrElse(Option.fromUndefinedOr(MOVES[world.pick(MOVES.length)]), () => "list" as const)
  return Match.value(move).pipe(
    Match.when("decide", () => decide(world)),
    Match.when("seen", () => recordSeen(world)),
    Match.when("reopen", () => reopen(world)),
    Match.orElse(() => list(world)),
  )
}

const walk = (seed: number) =>
  Effect.gen(function* () {
    const world: World = { pick: random(seed), rows: new Map(IDS.map((id) => [id, { state: "open", seen: false }])), sheet: EMPTY, now: T0, step: 0 }
    yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: "Close these when done?", assume: "yes" }], withdraw: [] }))
    world.now += 1
    yield* applied(world, AnswerQuestions.make({ answers: [{ id: "q1", answer: "yes, close them" }], delivery: "d1" }))
    world.now += 1
    yield* applied(world, Delivered.make({ delivery: "d1" }))
    expect(Result.isSuccess(yield* call(world, { action: "add", source_kind: "owner-answer", source_ref: `${ROOT}:q1`, parts: IDS.map((id) => ({ id, title: `Owed ${id}` })) }))).toBe(true)
    yield* approved(world, IDS)
    yield* agrees(world)
    for (world.step = 0; world.step < STEPS; world.step += 1) yield* stepOf(world)
    // The walk ends with the call the line named made: nothing waits on the owner's sight any more.
    yield* recordSeen(world)
    expect(noticeIdsOf(yield* snapshotNow)).toEqual([])
  })

/** One seed's walk on its own scratch record, the record and an evidence reader that finds nothing provided once. */
const seeded = (seed: number) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("queue-check-seen-")),
    (dir) => walk(seed).pipe(Effect.provide(Layer.merge(Sqlite.layerScratch(`${dir.path}/record.db`), noEvidence))),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

simulationTest(
  "a decision the owner has not seen is listed until the seen call the line names records it, and never after",
  Effect.gen(function* () {
    yield* Effect.forEach(
      Array.from({ length: SEEDS }, (_, at) => at + 1),
      seeded,
      { concurrency: 1 },
    )
    expect([...reached].toSorted()).toEqual(["cleared", "decided", "reopened", "seen"])
  }),
)

/** The five closings the owner accepted in a question, as the fact reported them. */
const CLOSED = ["fork-form-digit", "fork-form-field", "fork-search-tools", "leaf-review-tools-port", "recall-both-hosts"] as const

simulationTest(
  "the owner's answer to a question naming the closings records no sight: only the call the line names clears them",
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("queue-check-seen-fact-")),
    (dir) =>
      Effect.gen(function* () {
        const world: World = { pick: random(1), rows: new Map(CLOSED.map((id) => [id, { state: "open", seen: false }])), sheet: EMPTY, now: T0, step: 0 }
        // The question they come from, and each one's drop ask he approved, which its decision cites.
        yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: "Close these when done?", assume: "yes" }], withdraw: [] }))
        world.now += 1
        yield* applied(world, AnswerQuestions.make({ answers: [{ id: "q1", answer: "yes, close them" }], delivery: "d1" }))
        world.now += 1
        yield* applied(world, Delivered.make({ delivery: "d1" }))
        expect(Result.isSuccess(yield* call(world, { action: "add", source_kind: "owner-answer", source_ref: `${ROOT}:q1`, parts: CLOSED.map((id) => ({ id, title: `Owed ${id}` })) }))).toBe(true)
        yield* approved(world, CLOSED)
        for (const id of CLOSED) {
          world.now += 1000
          expect(Result.isSuccess(yield* call(world, { action: "decide", id, why: "the owner accepted it", reason_class: "guarantee", referent: { kind: "owner-question", id: askOf(id, CLOSED) } }))).toBe(true)
          world.rows.set(id, { state: "decided", seen: false })
        }
        yield* agrees(world)
        expect(Option.getOrThrow(noticeLineOf(yield* snapshotNow))).toContain(`commitments({ action: "seen", ids: [${CLOSED.map((id) => `"${id}"`).join(",")}] })`)
        // His answer to a question naming the closings: the questions decider records it, the record gains no sight.
        world.now += 1000
        yield* applied(world, Ask.make({ sessionID: ROOT, questions: [{ question: "The five closings accepted — fine?", assume: "yes" }], withdraw: [] }))
        world.now += 1000
        yield* applied(world, AnswerQuestions.make({ answers: [{ id: `q${CLOSED.length + 2}`, answer: "accepted" }], delivery: "d2" }))
        world.now += 1000
        yield* applied(world, Delivered.make({ delivery: "d2" }))
        expect((yield* eventsNow).filter((event) => event.happening._tag === "seen")).toEqual([])
        yield* agrees(world)
        // The call the line names: exactly those five rows, and the record says so.
        const named = seenCallOf(Option.getOrThrow(noticeLineOf(yield* snapshotNow)))
        expect(named).toEqual([...CLOSED])
        expect(Result.isSuccess(yield* call(world, { action: "seen", ids: named }))).toBe(true)
        expect((yield* eventsNow).filter((event) => event.happening._tag === "seen").map((event) => event.subjectId)).toEqual([...CLOSED])
        expect(noticeLineOf(yield* snapshotNow)).toEqual(Option.none())
        // They stay decided: the sight closes nothing.
        const listed = yield* call(world, { action: "list", all: true })
        for (const id of CLOSED) expect(Result.getOrElse(listed, () => "").split("\n").some((line) => line.startsWith(`${id} [decided`))).toBe(true)
      }).pipe(Effect.provide(Layer.merge(Sqlite.layerScratch(`${dir.path}/record.db`), noEvidence))),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  ),
)
