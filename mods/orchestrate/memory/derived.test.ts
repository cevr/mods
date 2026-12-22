// The commitments handler's derivable fields, over a memory record: a call that failed only for a field the tool can
// derive itself (an owner add's source_ref, the root's own owner_lane, an owner's drop's ref when its referent is his
// answered question, a lane named by its workspace's path, a receipt's path written absolute or with ./, an id with
// spaces, a key the tool does not know) now succeeds and records the same rows a fully spelled call would. Each cause
// comes from the commitments calls that failed on the owner's host (the unit's request). What must stay refused stays
// refused: closing an owner's commitment with no word of his, an unknown id, a land with no head that git has.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Exit, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, type CommitmentsInput, CommitmentsInput as CommitmentsSchema, type MessageSeen, type QuestionRead, type Reads, userTurnOf } from "../commitments-tool.ts"
import { type Actor, ROOT as ROOT_LANE } from "../record.ts"
import { evidenceOf, type ReceiptSeen, EVIDENCE_ROOT } from "../reasons.ts"
import { CommitmentRecord, Evidence } from "../service.ts"
import * as MemoryRecord from "./record.ts"

const T0 = Date.parse("2026-12-15T10:00:00.000Z")
const ROOT: Actor = { id: "ses_root", role: "root" }
const CHECKOUT = "/nonexistent/derived-checkout"
const RECEIPT = `${EVIDENCE_ROOT}/r1/receipt.json`
const SEEN: ReceiptSeen = { path: RECEIPT, receiptSha: "a".repeat(64), outputSha: "b".repeat(64), exit: 0, run: "r1", checkout: "c".repeat(40) }

/** What the host holds around the calls: the session's messages and the owner's questions, by ref. */
interface Host {
  readonly messages: ReadonlyArray<MessageSeen>
  readonly questions: ReadonlyMap<string, QuestionRead>
}
const NO_HOST: Host = { messages: [], questions: new Map() }

const readsOf = (host: Host): Reads => ({
  facts: () => Effect.succeed({ now: T0, onMain: new Set(), gone: new Set() }),
  register: () => Effect.die("no import in these calls"),
  checkout: CHECKOUT,
  question: (ref) => Effect.succeed(Option.fromUndefinedOr(host.questions.get(ref))),
  turn: (ref) => Effect.succeed(userTurnOf(host.messages, ROOT.id, ref)),
})

interface Answer {
  readonly ok: boolean
  readonly text: string
}

/** Each call's answer or refusal, in order, on one fresh record, and the record's rows after. */
const played = (inputs: ReadonlyArray<CommitmentsInput>, host: Host = NO_HOST) =>
  Effect.gen(function* () {
    const answers: Array<Answer> = []
    for (const [at, input] of inputs.entries()) {
      const exit = yield* Effect.exit(answerOf(input, ROOT, T0 + at * 1000, readsOf(host)))
      answers.push(Exit.match(exit, { onSuccess: (text) => ({ ok: true, text: String(text) }), onFailure: () => ({ ok: false, text: String(Option.getOrElse(Exit.findErrorOption(exit), () => "")) }) }))
    }
    const rows = [...(yield* (yield* CommitmentRecord).read).commitments.values()]
    return { answers, rows }
  }).pipe(Effect.provide(Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, evidenceOf(new Map([[RECEIPT, SEEN]]), new Map())))))

/** mulberry32: a seeded generator, so a seed walks the same cases. */
const random = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}
type Pick = ReturnType<typeof random>
const oneOf = <A>(pick: Pick, items: ReadonlyArray<A>): A => Option.getOrThrow(Arr.get(items, pick(items.length)))

const user = (id: string, at: number, text = `his words in ${id}`): MessageSeen => ({ id, type: "user", text, at })
const plan = (ids: ReadonlyArray<string>): CommitmentsInput => ({ action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: ids.map((id) => ({ id, title: `the ${id} part` })) })
const pathTo = (pick: Pick, lane: string) => oneOf(pick, [`/nonexistent/.work/mods/${lane}`, `/nonexistent/.work/mods/${lane}/`, `~/Developer/personal/.work/mods/${lane}`])

/** One cause: the calls a fully spelled caller makes, the calls the slip made, and the host both run on. */
interface Case {
  readonly cause: string
  readonly spelled: ReadonlyArray<CommitmentsInput>
  readonly slipped: ReadonlyArray<CommitmentsInput>
  readonly host: Host
}

const CAUSES: ReadonlyArray<(pick: Pick) => Case> = [
  // add needs source_ref: the caller cannot know its own turn's id; the tool reads the session's newest user turn.
  (pick) => {
    const turns = 1 + pick(4)
    const messages = Array.from({ length: turns }, (_, at) => user(`msg_${at + 1}`, T0 - (turns - at) * 1000)).flatMap((each) => [each, { ...each, id: `${each.id}a`, type: "assistant" }])
    const add: CommitmentsInput = { action: "add", source_kind: oneOf(pick, ["owner-ask", "owner-answer"] as const), parts: [{ id: "o1", title: "the owner's ask" }] }
    return { cause: "add without source_ref", spelled: [{ ...add, source_ref: `${ROOT.id}/msg_${turns}` }], slipped: [add], host: { messages, questions: new Map() } }
  },
  // assign needs owner_lane: the root owning it itself, its session its own or none.
  (pick) => {
    const session = oneOf(pick, [{}, { owner_session: ROOT.id }])
    const review = oneOf(pick, [{}, { review_by: "2026-12-20T00:00:00.000Z" }])
    return {
      cause: "assign without owner_lane",
      spelled: [plan(["a1"]), { action: "assign", id: "a1", owner_lane: ROOT_LANE, ...session, ...review }],
      slipped: [plan(["a1"]), { action: "assign", id: oneOf(pick, ["a1", " a1 "]), ...session, ...review }],
      host: NO_HOST,
    }
  },
  // the owner is not one token: the lane named by its workspace's path, on assign, order and a part.
  (pick) => ({
    cause: "owner_lane as a workspace path",
    spelled: [
      { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one", owner_lane: "lane-b" }, { id: "p2", title: "two" }] },
      { action: "assign", id: "p2", owner_lane: "lane-x" },
      { action: "order", owner_lane: "lane-x", ids: ["p2"] },
    ],
    slipped: [
      { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one", owner_lane: pathTo(pick, "lane-b") }, { id: "p2", title: "two" }] },
      { action: "assign", id: "p2", owner_lane: pathTo(pick, "lane-x") },
      { action: "order", owner_lane: pathTo(pick, "lane-x"), ids: [" p2"] },
    ],
    host: NO_HOST,
  }),
  // an owner's commitment dropped on his answered question: the referent names his word, so ref is that question.
  (pick) => {
    const question = oneOf(pick, ["q1", `${ROOT.id}:q1`])
    const questions = new Map([[`${ROOT.id}:q1`, { ref: `${ROOT.id}:q1`, question: "May I drop o1: the owner's ask?", answered: Option.some({ answer: "Yes, drop o1", at: T0 + 60_000 }) }]])
    const add: CommitmentsInput = { action: "add", source_kind: "owner-ask", source_ref: `${ROOT.id}/msg_1`, parts: [{ id: "o1", title: "the owner's ask" }] }
    const decide: CommitmentsInput = { action: "decide", id: "o1", why: "the owner dropped it", ...oneOf(pick, [{ reason_class: "guarantee" as const }, {}]), referent: { kind: "owner-question", id: question } }
    return { cause: "owner drop without ref", spelled: [add, { ...decide, ref: question }], slipped: [add, decide], host: { messages: [user("msg_1", T0 - 1000)], questions } }
  },
  // a receipt's path written absolute in the checkout, or with ./: the checkout's own form.
  (pick) => {
    const written = oneOf(pick, [`${CHECKOUT}/${RECEIPT}`, `./${RECEIPT}`, ` ${RECEIPT} `])
    const defer = (path: string): CommitmentsInput => ({ action: "defer", id: "m1", reason_class: "measured", referent: { kind: "receipt", path } })
    return { cause: "receipt path not in the checkout's form", spelled: [plan(["m1"]), defer(RECEIPT)], slipped: [plan(["m1"]), defer(written)], host: NO_HOST }
  },
]

const SEEDS = 60

describe("a call that failed only for a field the tool derives", () => {
  it.effect("succeeds, and records the same rows a fully spelled call would, for every cause the failures show", () =>
    Effect.gen(function* () {
      const reached = new Set<string>()
      for (let seed = 1; seed <= SEEDS; seed++) {
        const pick = random(seed)
        const made = oneOf(pick, CAUSES)(pick)
        reached.add(made.cause)
        const spelled = yield* played(made.spelled, made.host)
        const slipped = yield* played(made.slipped, made.host)
        expect({ seed, cause: made.cause, answers: spelled.answers.filter((each) => !each.ok) }).toEqual({ seed, cause: made.cause, answers: [] })
        expect({ seed, cause: made.cause, answers: slipped.answers.filter((each) => !each.ok) }).toEqual({ seed, cause: made.cause, answers: [] })
        expect({ seed, cause: made.cause, rows: slipped.rows }).toEqual({ seed, cause: made.cause, rows: spelled.rows })
      }
      expect(reached.size).toBe(CAUSES.length)
    }),
  )

  it.effect("a derived field is named in the answer", () =>
    Effect.gen(function* () {
      const owned = yield* played([plan(["a1"]), { action: "assign", id: "a1" }])
      expect(owned.answers[1]?.text).toContain("No owner_lane was given: the root owns it, owner_lane root.")
      const added = yield* played([{ action: "add", source_kind: "owner-ask", parts: [{ id: "o1", title: "t" }] }], { messages: [user("msg_1", T0), user("msg_2", T0)], questions: new Map() })
      expect(added.answers[0]?.text).toContain(`source_ref ${ROOT.id}/msg_2`)
    }),
  )

  test("a key the call's top level does not know is ignored, never read; one inside a referent or a part is still refused", () => {
    const decode = Schema.decodeUnknownExit(CommitmentsSchema)
    expect(decode({ action: "release", id: "a1", note: "extra", validated: true })).toEqual(decode({ action: "release", id: "a1" }))
    expect(Exit.isFailure(decode({ action: "defer", id: "a1", reason_class: "dependency", referent: { kind: "commitment", id: "b", validated: true } }))).toBe(true)
    expect(Exit.isFailure(decode({ action: "add", source_kind: "plan-part", source_ref: "p", parts: [{ id: "x", title: "t", note: "n" }] }))).toBe(true)
  })
})

describe("what stays refused", () => {
  const owner: CommitmentsInput = { action: "add", source_kind: "owner-ask", source_ref: `${ROOT.id}/msg_1`, parts: [{ id: "o1", title: "the owner's ask" }] }
  const host: Host = {
    messages: [user("msg_1", T0 - 1000)],
    questions: new Map([[`${ROOT.id}:q2`, { ref: `${ROOT.id}:q2`, answered: Option.none() }]]),
  }

  it.effect("closing an owner's commitment on no evidence: an invariant never declared, and a question he has not answered", () =>
    Effect.gen(function* () {
      const invariant = yield* played([owner, { action: "decide", id: "o1", why: "the work is done", reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } }], host)
      expect(invariant.answers.map((each) => each.ok)).toEqual([true, false])
      expect(invariant.answers[1]?.text).toContain("the invariant one-writer is not declared")
      expect(invariant.answers[1]?.text).not.toContain("his later word")
      const open = yield* played([owner, { action: "decide", id: "o1", why: "the work is done", referent: { kind: "owner-question", id: "q2" } }], host)
      expect(open.answers.map((each) => each.ok)).toEqual([true, false])
      expect(open.rows.map((row) => row.state)).toEqual(["open"])
    }),
  )

  it.effect("an unknown id, on assign, decide and order alike", () =>
    Effect.gen(function* () {
      const answers = (yield* played([
        plan(["a1"]),
        { action: "assign", id: "no-such" },
        { action: "decide", id: "no-such", why: "the work is done", reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } },
        { action: "order", owner_lane: "root", ids: ["no-such"] },
      ])).answers
      expect(answers.map((each) => each.ok)).toEqual([true, false, false, false])
      expect(answers[1]?.text).toContain("no-such is not an open commitment")
    }),
  )

  it.effect("a land with no head: landed names the commit, never derives one", () =>
    Effect.gen(function* () {
      const answers = (yield* played([plan(["a1"]), { action: "landed", id: "a1" }])).answers
      expect(answers.map((each) => each.ok)).toEqual([true, false])
      expect(answers[1]?.text).toContain("landed needs head")
    }),
  )

  it.effect("a path outside the checkout stays a refused receipt, and a measurement never closes", () =>
    Effect.gen(function* () {
      const answers = (yield* played([
        plan(["m1"]),
        { action: "defer", id: "m1", reason_class: "measured", referent: { kind: "receipt", path: `/nonexistent/elsewhere/${EVIDENCE_ROOT}/r1/receipt.json` } },
        { action: "decide", id: "m1", why: "the work is done", reason_class: "measured", referent: { kind: "receipt", path: RECEIPT } },
      ])).answers
      expect(answers.map((each) => each.ok)).toEqual([true, false, false])
      expect(answers[1]?.text).toContain("checkout-relative path")
      expect(answers[2]?.text).toContain("never closes it")
    }),
  )
})

describe("every refusal that remains", () => {
  // One call per cause the failures show that stays refused, each after the setup it needs, with the field it is about.
  const owner: CommitmentsInput = { action: "add", source_kind: "owner-ask", source_ref: `${ROOT.id}/msg_1`, parts: [{ id: "o1", title: "the owner's ask" }] }
  const host: Host = { messages: [user("msg_1", T0 - 1000)], questions: new Map() }
  const CASES: ReadonlyArray<readonly [CommitmentsInput, string, Host]> = [
    [{ action: "add", source_kind: "owner-ask", parts: [{ id: "x1", title: "t" }] }, "source_ref", NO_HOST],
    [{ action: "add", source_kind: "plan-part", source_ref: "plan.md:1" }, "parts", NO_HOST],
    [{ action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "a1", title: "again" }] }, "parts[].id", NO_HOST],
    [{ action: "assign", id: "a1", owner_session: "ses_other" }, "owner_lane", NO_HOST],
    [{ action: "assign", id: "no-such", owner_lane: "lane-a" }, "id", NO_HOST],
    [{ action: "assign", id: "a1", owner_lane: "lane-a", after: [{ kind: "manual", ref: "two words" }] }, "after", NO_HOST],
    [{ action: "order" }, "owner_lane", NO_HOST],
    [{ action: "decide", id: "a1", why: "the work is done" }, "referent", NO_HOST],
    [{ action: "decide", id: "a1", why: "the work is done", reason_class: "measured", referent: { kind: "receipt", path: RECEIPT } }, "reason_class", NO_HOST],
    [{ action: "decide", id: "a1", why: "the work is done", reason_class: "measured", referent: { kind: "unit", id: "u1" } }, "referent.kind", NO_HOST],
    [{ action: "decide", id: "a1", why: "the work is done", reason_class: "guarantee", referent: { kind: "commitment", id: "a1" } }, "referent.id", NO_HOST],
    [{ action: "decide", id: "a1", why: "done", reason_class: "guarantee", referent: { kind: "commitment", id: "o1" } }, "why", NO_HOST],
    [{ action: "decide", id: "a1", why: "the work is done", reason_class: "guarantee", referent: { kind: "owner-question", id: "q63" } }, "referent.id", NO_HOST],
    [{ action: "defer", id: "a1", reason_class: "dependency", referent: { kind: "unit", id: "u1" } }, "referent.id", NO_HOST],
    [{ action: "defer", id: "a1", reason_class: "guarantee", referent: { kind: "commitment", id: "o1" } }, "reason_class", NO_HOST],
    [{ action: "defer", id: "a1", reason_class: "measured", referent: { kind: "receipt", path: "/nonexistent/elsewhere/r.json" } }, "referent.path", NO_HOST],
    [{ action: "decide", id: "o1", why: "the work is done", reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } }, "referent.id", host],
    [{ action: "landed", id: "a1" }, "head", NO_HOST],
    [{ action: "word", word: "two words" }, "word", NO_HOST],
  ]

  it.effect("names the exact field it is about and ends with a call that passes, or the first step when none does, or why nothing does", () =>
    Effect.gen(function* () {
      for (const [input, field, around] of CASES) {
        const answers = (yield* played([plan(["a1"]), owner, input], around)).answers
        const refusal = Option.getOrElse(Option.map(Arr.get(answers, 2), (each) => each.text), () => "")
        expect({ input, ok: Option.map(Arr.get(answers, 2), (each) => each.ok) }).toEqual({ input, ok: Option.some(false) })
        expect({ input, refusal }).toEqual({ input, refusal: expect.stringContaining(` Field: ${field}. `) })
        expect({ input, ends: refusal.includes(" A call that passes: commitments({ ") || refusal.includes(" No call passes yet: ") || refusal.includes(" Nothing makes this call pass: ") }).toEqual({ input, ends: true })
      }
    }),
  )
})
