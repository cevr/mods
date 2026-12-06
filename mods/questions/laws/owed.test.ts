// A question work waits on cannot quietly close, and is put to the owner again when due (memory plan, row M2): the
// questions decider's laws over generated command sequences, against the one owed rule (@dotfiles/decider/owed).
import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Exit, Match, Option, Schema } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { owedOf, REASK_MS } from "@dotfiles/decider/owed"
import * as Seed from "../../../sim/seed.ts"
import {
  AnswerQuestions,
  Ask,
  asksOf,
  type Command,
  Delivered,
  Dismiss,
  EMPTY,
  type Event,
  lastAskedOf,
  openOf,
  owedAskOf,
  Questions,
  Reask,
  Row,
  type Sheet,
  Sheet as SheetSchema,
  UNREAD,
  type Waiting,
} from "../question.ts"


const HOUR = 3_600_000
/** A Monday afternoon: a week of hours on from it never meets the rest before Friday's sunset. */
const MONDAY = Date.parse("2026-12-07T15:00:00Z")
const TEXTS = ["Start units 2-7?", "Deploy now?", "Keep the flag?", "Which database?", "Rename the package?"]

/** A seeded generator: the same sequence on every run. */
const seededRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

/** One of `items`, by `random`. */
const oneOf = <A,>(random: () => number, items: ReadonlyArray<A>, fallback: A): A => items[Math.floor(random() * items.length)] ?? fallback

/** The decider's answer to `command` on `sheet` at `now`: its events, or none when it refuses. */
const decided = (sheet: Sheet, command: Command, now: number) =>
  Effect.map(Effect.exit(Questions.decide(sheet, command, now)), (exit) => Exit.match(exit, { onSuccess: (events): ReadonlyArray<Event> => events, onFailure: () => [] }))

/** A generated command over `sheet`: ask (texts repeat, so asks supersede and pass the cap), withdraw with or without why, dismiss, submit, deliver, the due pass. */
const commandOf = (random: () => number, sheet: Sheet, waiting: Waiting, deliveries: ReadonlyArray<string>, step: number): Command => {
  const any = () => oneOf(random, openOf(sheet.rows).map((row) => row.id), "q99")
  const kind = Math.floor(random() * 7)
  if (kind <= 1) return Ask.make({ sessionID: "ses_a", questions: [{ question: oneOf(random, TEXTS, "?"), assume: "wait" }], withdraw: [], waiting })
  if (kind === 2) return Ask.make({ sessionID: "ses_a", questions: [], withdraw: [any()], why: oneOf(random, ["", "  ", "the owner answered in chat"], ""), waiting })
  if (kind === 3) return Dismiss.make({ id: any(), waiting })
  if (kind === 4)
    return AnswerQuestions.make({ answers: Arr.filter([{ id: any(), answer: "yes" }], () => random() < 0.5), dismissed: [any()], delivery: `d${step}`, waiting })
  if (kind === 5) return Delivered.make({ delivery: oneOf(random, deliveries, "d0") })
  return Reask.make({ waiting, resting: false })
}

/** Why `event` closed an owed question wrongly, if it did: only its answer delivered, or a withdrawal saying why, may. */
const wrongClose = (event: Event, command: Command, before: Sheet, owed: ReadonlySet<string>): ReadonlyArray<string> => {
  if (event._tag !== "QuestionClosed" || !owed.has(event.id)) return []
  const given = Option.flatMap(Arr.findFirst(before.rows, (each) => each.id === event.id), (row) => Option.fromUndefinedOr(row.answered))
  const answered = event.reason === "delivered" && Option.exists(given, (answer) => answer.dismissed !== true)
  const withdrawn = event.reason === "withdrawn" && command._tag === "Ask" && Option.exists(Option.fromUndefinedOr(command.why), (why) => why.trim() !== "")
  return Arr.filter([`${event.id} closed as ${event.reason} by ${command._tag}`], () => !answered && !withdrawn)
}

describe("a question work waits on (M2)", () => {
  Seed.simulationTest(
    "over generated command sequences, an owed question stays open until answered or withdrawn with a reason: the cap, a dismissal and asking again leave it open",
    Effect.gen(function* () {
      const failures: Array<string> = []
      for (let seed = 1; seed <= 150; seed++) {
        const random = seededRandom(seed)
        let sheet: Sheet = EMPTY
        let now = MONDAY
        let waiting: Waiting = {}
        const deliveries: Array<string> = []
        for (let step = 0; step < 40; step++) {
          const command = commandOf(random, sheet, waiting, deliveries, step)
          now += Math.floor(random() * 6) * HOUR
          const events = yield* decided(sheet, command, now)
          const owed = new Set(Object.keys(waiting))
          for (const event of events) failures.push(...wrongClose(event, command, sheet, owed).map((what) => `seed ${seed} step ${step}: ${what}`))
          sheet = fold(Questions, events, sheet)
          if (command._tag === "AnswerQuestions" && events.length > 0) deliveries.push(command.delivery)
          // Each question opened is named by a queue item half the time: work waits on it from then on.
          for (const event of events)
            if (event._tag === "QuestionOpened" && random() < 0.5) waiting = { ...waiting, [event.question.id]: [`queue ses_a/item-${event.question.id}`] }
        }
      }
      expect(failures.slice(0, 5)).toEqual([])
    }),
  )

  Seed.simulationTest(
    "the due pass at now re-asks exactly owedOf(...).filter(due), once: the same pass again at now asks nothing",
    Effect.gen(function* () {
      const failures: Array<string> = []
      for (let seed = 1; seed <= 300; seed++) {
        const random = seededRandom(seed)
        const rows: ReadonlyArray<Row> = Array.from({ length: 1 + Math.floor(random() * 10) }, (_, index) => {
          const askedAt = MONDAY - Math.floor(random() * 100) * HOUR
          const reasked = random() < 0.5
          const row: Row = { id: `q${index + 1}`, sessionID: "ses_a", question: `Question ${index + 1}?`, assume: "wait", askedAt }
          const later = { lastAskedAt: askedAt + Math.floor(random() * 60) * HOUR, asks: 2 + Math.floor(random() * 3) }
          return Object.assign({}, row, Arr.filter([later], () => reasked)[0])
        })
        const waiting: Waiting = Object.fromEntries(rows.flatMap((row) => Arr.filter([[row.id, [`commitment c-${row.id}`]] as const], () => random() < 0.6)))
        const now = MONDAY + Math.floor(random() * 48) * HOUR
        const resting = random() < 0.2
        const sheet: Sheet = { next: rows.length + 1, rows }
        const expected = owedOf(rows.map((row) => owedAskOf(row, Option.some(waiting))), { now, resting }).filter((owed) => owed.due).map((owed) => owed.id)
        const events = yield* decided(sheet, Reask.make({ waiting, resting }), now)
        const got = events.map((event) => Match.value(event).pipe(Match.tag("QuestionReasked", (reasked) => reasked.id), Match.orElse((other) => `${other._tag}?`)))
        if (got.toSorted().join(",") !== [...expected].toSorted().join(",")) failures.push(`seed ${seed}: got [${got.join(", ")}], owedOf says [${expected.join(", ")}]`)
        const after = fold(Questions, events, sheet)
        for (const id of expected) {
          const counted = Option.all([Arr.findFirst(after.rows, (each) => each.id === id), Arr.findFirst(rows, (each) => each.id === id)])
          if (!Option.exists(counted, ([row, before]) => lastAskedOf(row) === now && asksOf(row) === asksOf(before) + 1)) failures.push(`seed ${seed}: ${id} not counted as asked at now`)
        }
        const again = yield* decided(after, Reask.make({ waiting, resting }), now)
        if (again.length > 0) failures.push(`seed ${seed}: the same pass again asked ${again.length} more`)
        const early = yield* decided(after, Reask.make({ waiting, resting: false }), now + REASK_MS - 1)
        if (early.some((event) => event._tag === "QuestionReasked" && expected.includes(event.id))) failures.push(`seed ${seed}: asked again before REASK_MS`)
      }
      expect(failures.slice(0, 5)).toEqual([])
    }),
  )

  Seed.simulationTest(
    "a source that did not answer holds every question owed: a dismissal is refused",
    Effect.gen(function* () {
      const sheet: Sheet = { next: 2, rows: [{ id: "q1", sessionID: "ses_a", question: "Deploy now?", assume: "wait", askedAt: MONDAY }] }
      const unread: Waiting = { [UNREAD]: ["the queue did not answer"] }
      const exit = yield* Effect.exit(Questions.decide(sheet, Dismiss.make({ id: "q1", waiting: unread }), MONDAY))
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  test("a stored sheet reads across versions: the new code reads an old row as asked once at its time, the old code reads a new row", () => {
    const old = { next: 2, rows: [{ id: "q1", sessionID: "ses_a", question: "Deploy now?", assume: "wait", askedAt: MONDAY }] }
    const read = Schema.decodeUnknownSync(SheetSchema)(old)
    expect([asksOf(read.rows[0] ?? old.rows[0]), lastAskedOf(read.rows[0] ?? old.rows[0])]).toEqual([1, MONDAY])
    const { lastAskedAt: _lastAskedAt, asks: _asks, ...oldFields } = Row.fields
    const OldSheet = Schema.Struct({ ...SheetSchema.fields, rows: Schema.Array(Schema.Struct(oldFields)) })
    const stored = { next: 2, rows: [{ ...old.rows[0], lastAskedAt: MONDAY + REASK_MS, asks: 2 }] }
    expect(Schema.decodeUnknownSync(OldSheet)(stored).rows.map((row) => [row.id, row.askedAt])).toEqual([["q1", MONDAY]])
  })
})
