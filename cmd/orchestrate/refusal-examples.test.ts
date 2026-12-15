// The law for the commitments tool's refusals: every refusal leads the caller to what it wanted, or says it cannot.
// Each refusal of a call goes one of three ways, each checked on the same record by running what it says:
// - "A call that passes:" its call, pasted back unchanged, passes, and does what the refused call meant: the same
//   action, on the same commitment when it named one;
// - FIRST_STEP ("No call passes yet:") its words and its "First:" call, which passes as pasted; after it, the call its
//   "Then:" spells out in full (the same action on the same commitment), or with no "Then:" the refused call unchanged,
//   passes. "First: list" counts only when the call after it passes. Its first step on ask_user_async is the owner's
//   word asked for: once he answers, the decide its words describe, citing his answer, passes;
// - NO_CALL ("Nothing makes this call pass:") the words why; its read passes, and the refused call is still refused.
// The calls are enumerated from the tool's own tables:
// - every required field of every action (REQUIRED) dropped from a full call;
// - every reason class against every referent kind (REASON_CLASSES x REFERENT_KINDS, the kinds KINDS_OF and UNAVAILABLE
//   refuse), on a plan's commitment and on an owner's;
// - seeded calls drawn from pools of real and unreal values.
// Each family runs over seeded record states (a memory record): open, owned, decided, deferred and owner rows, a
// declared invariant or none, an owner question he answered about the owner's row or none. The cases the verifiers
// proved are kept as plain tests with their inputs.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Exit, Layer, Option, Predicate, Schema } from "effect"
import { it } from "effect-bun-test"
import { AskInput } from "@dotfiles/opencode-questions/ask"
import { ACTIONS, type AnsweredSeen, answerOf, CommitmentsInput, FIELDS, type MessageSeen, type Reads, REQUIRED, userTurnOf } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { evidenceOf, type QuestionSeen, REASON_CLASSES, REFERENT_KINDS, type ReferentInput } from "@dotfiles/opencode-orchestrate/reasons"
import { printable } from "@dotfiles/opencode-orchestrate/printable"
import { CommitmentRecord, Evidence } from "@dotfiles/opencode-orchestrate/service"

/** The words a refusal says (commitments-tool.ts FIRST_STEP, THEN, NO_CALL), spelled here so the law reads the words a caller reads. */
const FIRST_STEP = "No call passes yet:"
const THEN = " Then: "
const NO_CALL = "Nothing makes this call pass:"
const T0 = Date.parse("2026-12-15T10:00:00.000Z")
const ROOT = { id: "ses_root", role: "root" } as const
const RECEIPT = "tmp/orchestrate/r1/receipt.json"
const document = (path: string) => [path, { path, blob: "d".repeat(40), commit: "e".repeat(40) }] as const
const EVIDENCE = evidenceOf(
  new Map([[RECEIPT, { path: RECEIPT, receiptSha: "a".repeat(64), outputSha: "b".repeat(64), exit: 0, run: "r1", checkout: "c".repeat(40) }]]),
  new Map([document("docs/record.md"), document("README.md")]),
)
/** The owner's questions as the questions plugin holds them now: what a decide reads, and what a refusal's help lists. */
const world = { questions: new Map<string, QuestionSeen & { readonly question: string }>() }
/** q1 answered (about the owner's row o1), q2 open: the questions a run starts with, or none. */
const asked = (answered: boolean) => {
  world.questions = new Map(
    Arr.filter(
      [
        ["ses_root:q1", { ref: "ses_root:q1", question: "May I drop o1: the dock row?", answered: Option.some({ answer: "drop it", at: T0 + 60_000 }) }],
        ["ses_root:q2", { ref: "ses_root:q2", question: "Which port?", answered: Option.none() }],
      ] satisfies ReadonlyArray<readonly [string, QuestionSeen & { readonly question: string }]>,
      () => answered,
    ),
  )
}
const answer = (ref: string, question: string, at: number) => world.questions.set(ref, { ref, question, answered: Option.some({ answer: "yes, drop it", at }) })
const MESSAGES: ReadonlyArray<MessageSeen> = [{ id: "msg_1", type: "user", text: "ship the dock row", at: T0 - 1000 }]
const READS: Reads = {
  facts: () => Effect.succeed({ now: T0, onMain: new Set(), gone: new Set() }),
  register: () => Effect.fail(printable("the register is not a readable SQLite file")),
  checkout: "/nonexistent/refusal-examples",
  question: (ref) => Effect.sync(() => Option.map(Option.fromUndefinedOr(world.questions.get(ref)), ({ ref, answered }): QuestionSeen => ({ ref, answered }))),
  turn: (ref) => Effect.succeed(userTurnOf(MESSAGES, ROOT.id, ref)),
  answered: Effect.sync(() => [...world.questions.values()].flatMap((each): ReadonlyArray<AnsweredSeen> => Option.match(each.answered, { onNone: () => [], onSome: ({ at }) => [{ ref: each.ref, question: each.question, at }] }))),
}
const decode = Schema.decodeUnknownSync(CommitmentsInput)
const decodeAsk = Schema.decodeUnknownExit(AskInput)
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** mulberry32: a seeded generator. */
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

/** A call's answer: ok and its text, or its refusal's text. */
const call = (input: Schema.Json, now: number) =>
  Effect.map(Effect.exit(Effect.suspend(() => answerOf(decode(input), ROOT, now, READS))), (exit) =>
    Exit.match(exit, { onSuccess: (text) => ({ ok: true, text: String(text) }), onFailure: () => ({ ok: false, text: String(Option.getOrElse(Exit.findErrorOption(exit), () => "")) }) }),
  )

/** `tool({ key: value, … })` as written, read back: its tool and its input, the bare keys quoted. */
const parsed = (text: string) => {
  const open = text.indexOf("(")
  return { tool: text.slice(0, open), input: decodeJson(text.slice(open + 1, text.lastIndexOf(")")).replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')) }
}

/** The record states the calls run over: three plan rows and an owner's row; some of them owned, decided or deferred; a declared invariant or none. */
const SETUP = (pick: Pick): ReadonlyArray<Schema.Json> => {
  const declared = pick(3) !== 0
  return [
    ...Arr.filter([{ action: "invariant", id: "one-writer", doc_path: "docs/record.md", anchor: "one-writer" }], () => declared),
    { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] },
    { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }] },
    ...Arr.filter([{ action: "assign", id: "p1", owner_lane: "lane-a" }], () => pick(2) === 0),
    ...Arr.filter([{ action: "decide", id: "p2", why: "held", referent: { kind: "invariant", id: "one-writer" } }], () => declared && pick(2) === 0),
    ...Arr.filter([{ action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" } }], () => pick(3) === 0),
  ]
}

const FULL: Readonly<Record<(typeof ACTIONS)[number], Schema.JsonObject>> = {
  add: { action: "add", source_kind: "plan-part", source_ref: "plan.md:2", parts: [{ id: "n1", title: "new" }] },
  assign: { action: "assign", id: "p1", owner_lane: "lane-b" },
  order: { action: "order", owner_lane: "lane-a", ids: ["p1"] },
  release: { action: "release", id: "p1" },
  decide: { action: "decide", id: "p3", why: "held", referent: { kind: "invariant", id: "one-writer" } },
  defer: { action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" } },
  reopen: { action: "reopen", id: "p2" },
  seen: { action: "seen", ids: ["p2"] },
  word: { action: "word", word: "go" },
  route: { action: "route", hand_back: 1, as: "routed" },
  landed: { action: "landed", id: "p1", head: "abc1234" },
  invariant: { action: "invariant", id: "inv-2", doc_path: "docs/record.md", anchor: "inv-2" },
  list: { action: "list" },
  history: { action: "history", id: "p1" },
  import: { action: "import", from: "register-copy.db", map: "ergo-register" },
}

const REFERENT: Readonly<Record<(typeof REFERENT_KINDS)[number], ReferentInput>> = {
  invariant: { kind: "invariant", id: "one-writer" },
  "spec-item": { kind: "spec-item", id: "s1" },
  commitment: { kind: "commitment", id: "p1" },
  unit: { kind: "unit", id: "u1" },
  "owner-question": { kind: "owner-question", id: "q1" },
  receipt: { kind: "receipt", path: RECEIPT },
}

/** Every required field of every action, dropped from its full call. */
const missing: ReadonlyArray<Schema.Json> = ACTIONS.flatMap((action) => REQUIRED[action].map((field) => Object.fromEntries(Object.entries(FULL[action]).filter(([key]) => key !== field))))
/** Every class against every kind, as a decide and a defer, on a plan's row and an owner's. */
const reasons: ReadonlyArray<Schema.Json> = ["p3", "o1"].flatMap((id) =>
  REASON_CLASSES.flatMap((reason_class) => REFERENT_KINDS.flatMap((kind): ReadonlyArray<Schema.JsonObject> => [{ action: "decide", id, why: "x", reason_class, referent: REFERENT[kind] }, { action: "defer", id, reason_class, referent: REFERENT[kind] }])),
)
/** Calls drawn from pools of real and unreal values. */
const drawn = (pick: Pick): Schema.Json => {
  const id = oneOf(pick, ["p1", "p2", "p3", "o1", "nope", " p1 "])
  const referent = oneOf<Schema.Json>(pick, [...Object.values(REFERENT), { kind: "invariant", id: "never-declared" }, { kind: "owner-question", id: "q2" }, { kind: "owner-question", id: "q9" }, { kind: "receipt", path: "/nonexistent/elsewhere/r.json" }, { kind: "commitment", id: "nope" }])
  const fields: ReadonlyArray<Schema.JsonObject> = [
    { id },
    { owner_lane: oneOf(pick, ["lane-a", "/nonexistent/.work/mods/lane-c", "two words", "root"]) },
    { reason_class: oneOf(pick, REASON_CLASSES) },
    { referent },
    { why: oneOf(pick, ["done", ""]) },
    { ref: oneOf(pick, ["q1", "q2", "ses_root/msg_1", "ses_root/msg_9"]) },
    { head: oneOf(pick, ["abc1234", "not-a-commit"]) },
    { ids: [oneOf(pick, ["p1", "nope"])] },
    { word: oneOf(pick, ["go", "two words"]) },
    { after: [{ kind: oneOf(pick, ["manual", "commitment-closed"]), ref: oneOf(pick, ["go", "nope", "p1"]) }] },
    { source_kind: oneOf(pick, ["plan-part", "owner-ask", "owner-answer"]) },
    { parts: [{ id: oneOf(pick, ["p1", "n2"]), title: "a part" }] },
  ]
  return Object.fromEntries([["action", oneOf(pick, ACTIONS)], ...fields.filter(() => pick(3) === 0).flatMap((each) => Object.entries(each))])
}

/** Whether `next` does what `input` meant: its action, on its commitment when it named one its action takes. */
const sameIntent = (input: Schema.Json, next: Schema.Json) => {
  const wanted = decode(input)
  const made = decode(next)
  return made.action === wanted.action && (Predicate.isUndefined(wanted.id) || !Arr.contains<string>(FIELDS[wanted.action], "id") || made.id?.trim() === wanted.id.trim())
}

/** A call a refusal names, read back, and whether it is the commitments tool's. */
const commitmentsCall = (refusal: string, text: string) => {
  const next = parsed(text)
  expect({ refusal, tool: next.tool }).toEqual({ refusal, tool: "commitments" })
  return next.input
}

/** A decide that passed, reopened: the calls after it find the record's rows open as before. */
const restored = (done: Schema.Json, now: number) =>
  Effect.gen(function* () {
    const made = decode(done)
    if (made.action === "decide") expect((yield* call({ action: "reopen", id: made.id ?? "" }, now)).ok).toBe(true)
  })

/** The checks on one refusal of `input`: what it says to do, done on the same record. The way it went. */
const pastedBack = (input: Schema.Json, refusal: string, now: number) =>
  Effect.gen(function* () {
    const passes = refusal.indexOf(" A call that passes: ")
    const first = refusal.indexOf(" First: ")
    const none = refusal.indexOf(` ${NO_CALL} `)
    if (passes >= 0) {
      const next = commitmentsCall(refusal, refusal.slice(passes + " A call that passes: ".length))
      expect({ refusal, next, intent: sameIntent(input, next) }).toEqual({ refusal, next, intent: true })
      const answer = yield* call(next, now)
      expect({ refusal, answer }).toEqual({ refusal, answer: { ok: true, text: answer.text } })
      yield* restored(next, now + 1)
      return "passes"
    }
    if (none >= 0) {
      const look = commitmentsCall(refusal, refusal.slice(refusal.indexOf(" What it holds: ") + " What it holds: ".length))
      expect({ refusal, look: (yield* call(look, now)).ok }).toEqual({ refusal, look: true })
      expect({ refusal, still: (yield* call(input, now)).ok }).toEqual({ refusal, still: false })
      return "unpassable"
    }
    expect({ refusal, plain: refusal.includes(FIRST_STEP) && first >= 0 }).toEqual({ refusal, plain: true })
    const then = refusal.indexOf(THEN)
    const thenAt = Option.liftPredicate(then, (at) => at >= 0)
    const step = parsed(refusal.slice(first + " First: ".length, Option.getOrElse(thenAt, () => refusal.length)))
    if (step.tool === "ask_user_async") {
      expect({ refusal, asks: Exit.isSuccess(decodeAsk(step.input)) }).toEqual({ refusal, asks: true })
      // He answers the question asked: the decide the words describe, citing his answer, passes; reopened, the record is as it was.
      const question = Option.getOrElse(Option.map(Arr.get(Schema.decodeUnknownSync(AskInput)(step.input).questions ?? [], 0), (each) => each.question), () => "")
      const ref = `ses_root:q${world.questions.size + 10}`
      answer(ref, question, now + 1)
      const wanted = decode(input)
      const decided = yield* call({ action: "decide", id: wanted.id ?? "", why: wanted.why || "he said drop it", referent: { kind: "owner-question", id: ref.slice("ses_root:".length) } }, now + 2)
      expect({ refusal, decided }).toEqual({ refusal, decided: { ok: true, text: decided.text } })
      expect((yield* call({ action: "reopen", id: wanted.id ?? "" }, now + 3)).ok).toBe(true)
      return "first: ask"
    }
    expect({ refusal, tool: step.tool }).toEqual({ refusal, tool: "commitments" })
    const done = yield* call(step.input, now)
    expect({ refusal, first: done }).toEqual({ refusal, first: { ok: true, text: done.text } })
    const next = Option.match(thenAt, { onNone: () => input, onSome: (at) => commitmentsCall(refusal, refusal.slice(at + THEN.length)) })
    expect({ refusal, next, intent: sameIntent(input, next) }).toEqual({ refusal, next, intent: true })
    const after = yield* call(next, now + 1)
    expect({ refusal, after }).toEqual({ refusal, after: { ok: true, text: after.text } })
    yield* restored(next, now + 2)
    return "first, then"
  })

const RECORD = Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE))

/** One seed's state and calls, each refusal's pasted call checked: the ways they went. */
const seeded = (seed: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>) =>
  Effect.gen(function* () {
    const pick = random(seed)
    asked(pick(2) === 0)
    const ways: Array<string> = []
    for (const [at, setup] of SETUP(pick).entries()) expect((yield* call(setup, T0 + at)).ok).toBe(true)
    for (const [at, input] of calls(pick).entries()) {
      const now = T0 + 100_000 + at * 1000
      const answer = yield* call(input, now)
      if (answer.ok) yield* restored(input, now + 500)
      if (!answer.ok) ways.push(yield* pastedBack(input, answer.text, now))
    }
    return ways
  })

/** Runs `calls` over seeded states, each on a fresh record. Answers how many refusals went each way. */
const lawOver = (seeds: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>) =>
  Effect.map(Effect.forEach(Arr.range(1, seeds), (seed) => Effect.provide(seeded(seed, calls), RECORD)), (all) => {
    const ways = new Map<string, number>()
    for (const way of all.flat()) ways.set(way, (ways.get(way) ?? 0) + 1)
    return ways
  })

describe("a commitments refusal leads the caller to what it wanted", () => {
  it.effect("for every required field of every action", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(8, () => missing)
      expect([...ways.keys()].every((way) => ["passes", "first, then", "unpassable"].includes(way))).toBe(true)
      expect(ways.get("passes")).toBeGreaterThan(0)
      expect(ways.get("first, then")).toBeGreaterThan(0)
    }),
  )

  it.effect("for every reason class against every referent kind", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(8, () => reasons)
      expect(ways.get("passes")).toBeGreaterThan(0)
      expect(ways.get("first: ask")).toBeGreaterThan(0)
      expect(ways.get("first, then")).toBeGreaterThan(0)
    }),
  )

  it.effect("for seeded calls of real and unreal values", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(40, (pick) => Array.from({ length: 12 }, () => drawn(pick)))
      expect([...ways.values()].reduce((sum, each) => sum + each, 0)).toBeGreaterThan(100)
      expect(ways.get("first, then")).toBeGreaterThan(0)
      expect(ways.get("unpassable")).toBeGreaterThan(0)
    }),
  )
})

describe("the cases the verifiers proved", () => {
  const onRecord = <A, E>(body: Effect.Effect<A, E, CommitmentRecord | Evidence>) => Effect.provide(Effect.andThen(Effect.sync(() => asked(false)), body), RECORD)
  const plan = { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] }

  it.effect("an unknown id: no commitment has it, so nothing makes the call pass, and the refusal says so", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call({ action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }] }, T0)).ok).toBe(true)
        const inputs: ReadonlyArray<Schema.JsonObject> = [{ action: "assign", id: "nope" }, { action: "assign", id: "nope", owner_lane: "root" }]
        for (const input of inputs) {
          const refused = yield* call(input, T0 + 1000)
          expect(refused.ok).toBe(false)
          expect(refused.text).toContain("nope is not an open commitment")
          expect(refused.text).toContain(`${NO_CALL} no open commitment has the id nope (it is closed, or the record never held it), and a assign acts on an open one. What it holds: commitments({ action: "list" })`)
          expect(yield* pastedBack(input, refused.text, T0 + 2000)).toBe("unpassable")
        }
      }),
    ),
  )

  it.effect("an owner's commitment decided without his word: ask him first; once he answers, the decide on his question passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call({ action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }] }, T0)).ok).toBe(true)
        const inputs: ReadonlyArray<Schema.JsonObject> = [
          { action: "decide", id: "o1", why: "the owner dropped it" },
          { action: "decide", id: "o1", why: "the owner dropped it", reason_class: "guarantee", referent: { kind: "owner-question", id: "q3" } },
        ]
        for (const input of inputs) {
          const refused = yield* call(input, T0 + 1000)
          expect(refused.ok).toBe(false)
          expect(refused.text).toContain(`${FIRST_STEP} o1 is the owner's: it closes on his word. Ask him (ask_user_async)`)
          expect(yield* pastedBack(input, refused.text, T0 + 2000)).toBe("first: ask")
        }
        // He answered q1: the decide the refusal's words describe passes, and closes it.
        answer("ses_root:q1", "May I drop o1: the dock row?", T0 + 60_000)
        const closed = yield* call({ action: "decide", id: "o1", why: "the owner dropped it", referent: { kind: "owner-question", id: "q1" } }, T0 + 90_000)
        expect(closed.ok).toBe(true)
      }),
    ),
  )

  it.effect("I2a: a decide of a plan part with no invariant declared: declare the one it rests on first, then the decide passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        const refused = yield* call({ action: "decide", id: "p2", why: "not needed" }, T0 + 1000)
        expect(refused.ok).toBe(false)
        expect(refused.text).toContain(
          `${FIRST_STEP} a decide closes on a guarantee, an invariant of this repository or an owner question he answered about it, and the record holds neither for p2: declare the invariant the close rests on first (doc_path the committed document that states it, anchor its heading), then the decide passes. First: commitments({ action: "invariant", id: "not-needed", doc_path: "README.md", anchor: "not-needed" }) Then: commitments({ action: "decide", id: "p2", why: "not needed", referent: { kind: "invariant", id: "not-needed" } })`,
        )
        expect(yield* pastedBack({ action: "decide", id: "p2", why: "not needed" }, refused.text, T0 + 2000)).toBe("first, then")
        // The verifier's retry, with the invariant now declared: its call passes as pasted.
        const retried = yield* call({ action: "decide", id: "p2", why: "not needed", reason_class: "guarantee" }, T0 + 4000)
        expect(retried.ok).toBe(false)
        expect(yield* pastedBack({ action: "decide", id: "p2", why: "not needed", reason_class: "guarantee" }, retried.text, T0 + 5000)).toBe("passes")
      }),
    ),
  )

  it.effect("I2a: a decide naming an undeclared invariant, and an invariant short of its fields, lead to the declaration", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        const named = { action: "decide", id: "p2", why: "not needed", referent: { kind: "invariant", id: "one-writer" } }
        const refused = yield* call(named, T0 + 1000)
        expect(refused.text).toContain(`First: commitments({ action: "invariant", id: "one-writer", doc_path: "README.md", anchor: "one-writer" }) Then: commitments({ action: "decide", id: "p2", why: "not needed", referent: { kind: "invariant", id: "one-writer" } })`)
        const bare = yield* call({ action: "invariant", id: "two-writers" }, T0 + 2000)
        expect(bare.text).toContain(`A call that passes: commitments({ action: "invariant", id: "two-writers", doc_path: "README.md", anchor: "two-writers" })`)
        expect(yield* pastedBack({ action: "invariant", id: "two-writers" }, bare.text, T0 + 3000)).toBe("passes")
        const uncommitted = { action: "invariant", id: "three", doc_path: "docs/none.md", anchor: "three" }
        const refusedDoc = yield* call(uncommitted, T0 + 4000)
        expect(refusedDoc.text).toContain(NO_CALL)
        expect(yield* pastedBack(uncommitted, refusedDoc.text, T0 + 5000)).toBe("unpassable")
        expect(yield* pastedBack(named, refused.text, T0 + 6000)).toBe("first, then")
      }),
    ),
  )

  it.effect("I2b: with an owner question he answered about it, the refusal's call is the decide citing it, and it passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        answer("ses_root:q1", "May I drop p3?", T0 + 60_000)
        const input = { action: "decide", id: "p3", why: "the owner said drop it" }
        const refused = yield* call(input, T0 + 90_000)
        expect(refused.ok).toBe(false)
        expect(refused.text).toContain(`A call that passes: commitments({ action: "decide", id: "p3", why: "the owner said drop it", referent: { kind: "owner-question", id: "q1" } })`)
        expect(yield* pastedBack(input, refused.text, T0 + 91_000)).toBe("passes")
      }),
    ),
  )

  it.effect("I2c: landed of an unowned commitment: own it as the root's first (the call spelled out), then the landed passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        const input = { action: "landed", id: "p1", head: "0123abcd" }
        const refused = yield* call(input, T0 + 1000)
        expect(refused.ok).toBe(false)
        expect(refused.text).toContain(`p1 is unowned; own it first: commitments({ action: "assign", id: "p1", owner_lane: "root" })`)
        expect(refused.text).toContain(`${FIRST_STEP} p1 is unowned: own it first (as the root's, or name its lane), then the landed passes. First: commitments({ action: "assign", id: "p1", owner_lane: "root" }) Then: commitments({ action: "landed", id: "p1", head: "0123abcd" })`)
        expect(yield* pastedBack(input, refused.text, T0 + 2000)).toBe("first, then")
      }),
    ),
  )
})
