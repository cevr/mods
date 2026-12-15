// Round 2's law for the commitments tool's refusals. Every refusal ends with a call to make next. Pasted back
// unchanged, that call either succeeds, or the refusal says in plain words that no call passes yet (FIRST_STEP) and the
// call is the one thing to do first, which itself passes: a commitments call that succeeds, or an ask_user_async call
// its tool takes. The calls are enumerated from the tool's own tables:
// - every required field of every action (REQUIRED) dropped from a full call;
// - every reason class against every referent kind (REASON_CLASSES x REFERENT_KINDS, the kinds KINDS_OF and UNAVAILABLE
//   refuse), on a plan's commitment and on an owner's;
// - seeded calls drawn from pools of real and unreal values.
// Each family runs over seeded record states (a memory record): open, owned, decided, deferred and owner rows, and a
// declared invariant. The two cases the verifier proved are kept as plain tests with its inputs.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Exit, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { AskInput } from "@dotfiles/opencode-questions/ask"
import { ACTIONS, answerOf, CommitmentsInput, type MessageSeen, type Reads, REQUIRED, userTurnOf } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { evidenceOf, type QuestionSeen, REASON_CLASSES, REFERENT_KINDS, type ReferentInput } from "@dotfiles/opencode-orchestrate/reasons"
import { printable } from "@dotfiles/opencode-orchestrate/printable"
import { CommitmentRecord, Evidence } from "@dotfiles/opencode-orchestrate/service"

/** The words a refusal says when no call passes yet (commitments-tool.ts FIRST_STEP), spelled here so the law reads the words a caller reads. */
const FIRST_STEP = "No call passes yet:"
const T0 = Date.parse("2026-12-15T10:00:00.000Z")
const ROOT = { id: "ses_root", role: "root" } as const
const RECEIPT = "tmp/orchestrate/r1/receipt.json"
const EVIDENCE = evidenceOf(
  new Map([[RECEIPT, { path: RECEIPT, receiptSha: "a".repeat(64), outputSha: "b".repeat(64), exit: 0, run: "r1", checkout: "c".repeat(40) }]]),
  new Map([["docs/record.md", { path: "docs/record.md", blob: "d".repeat(40), commit: "e".repeat(40) }]]),
)
const QUESTIONS: ReadonlyMap<string, QuestionSeen> = new Map([
  ["ses_root:q1", { ref: "ses_root:q1", answered: Option.some({ answer: "drop it", at: T0 + 60_000 }) }],
  ["ses_root:q2", { ref: "ses_root:q2", answered: Option.none() }],
])
const MESSAGES: ReadonlyArray<MessageSeen> = [{ id: "msg_1", type: "user", text: "ship the dock row", at: T0 - 1000 }]
const READS: Reads = {
  facts: () => Effect.succeed({ now: T0, onMain: new Set(), gone: new Set() }),
  register: () => Effect.fail(printable("the register is not a readable SQLite file")),
  checkout: "/nonexistent/refusal-examples",
  question: (ref) => Effect.succeed(Option.fromUndefinedOr(QUESTIONS.get(ref))),
  turn: (ref) => Effect.succeed(userTurnOf(MESSAGES, ROOT.id, ref)),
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

/** The record states the calls run over: always a declared invariant, three plan rows and an owner's row; some of them owned, decided or deferred. */
const SETUP = (pick: Pick): ReadonlyArray<Schema.Json> => [
  { action: "invariant", id: "one-writer", doc_path: "docs/record.md", anchor: "one-writer" },
  { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] },
  { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }] },
  ...Arr.filter([{ action: "assign", id: "p1", owner_lane: "lane-a" }], () => pick(2) === 0),
  ...Arr.filter([{ action: "decide", id: "p2", why: "held", referent: { kind: "invariant", id: "one-writer" } }], () => pick(2) === 0),
  ...Arr.filter([{ action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" } }], () => pick(3) === 0),
]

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

/** The checks on one refusal: what its call, pasted back, does on the same record. */
const pastedBack = (refusal: string, now: number) =>
  Effect.gen(function* () {
    const passes = refusal.indexOf(" A call that passes: ")
    const first = refusal.indexOf(" First: ")
    if (passes >= 0) {
      const next = parsed(refusal.slice(passes + " A call that passes: ".length))
      expect({ refusal, tool: next.tool }).toEqual({ refusal, tool: "commitments" })
      const answer = yield* call(next.input, now)
      expect({ refusal, answer }).toEqual({ refusal, answer: { ok: true, text: answer.text } })
      return "passes"
    }
    expect({ refusal, plain: refusal.includes(FIRST_STEP) && first >= 0 }).toEqual({ refusal, plain: true })
    const next = parsed(refusal.slice(first + " First: ".length))
    if (next.tool === "ask_user_async") {
      expect({ refusal, asks: Exit.isSuccess(decodeAsk(next.input)) }).toEqual({ refusal, asks: true })
      return "first: ask"
    }
    const answer = yield* call(next.input, now)
    expect({ refusal, tool: next.tool, answer: answer.ok }).toEqual({ refusal, tool: "commitments", answer: true })
    return "first: list"
  })

/** Runs `calls` over seeded states; every refusal's pasted call is checked. Answers how many refusals each way. */
const RECORD = Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE))

/** One seed's state and calls, each refusal's pasted call checked: the ways they went. */
const seeded = (seed: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>) =>
  Effect.gen(function* () {
    const pick = random(seed)
    const ways: Array<string> = []
    for (const [at, setup] of SETUP(pick).entries()) expect((yield* call(setup, T0 + at)).ok).toBe(true)
    for (const [at, input] of calls(pick).entries()) {
      const now = T0 + 100_000 + at * 1000
      const answer = yield* call(input, now)
      if (!answer.ok) ways.push(yield* pastedBack(answer.text, now))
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

describe("a commitments refusal's call, pasted back", () => {
  it.effect("passes, or is the first step the refusal names in plain words, for every required field of every action", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(8, () => missing)
      expect([...ways.keys()].sort()).toEqual(["first: list", "passes"])
    }),
  )

  it.effect("passes, or is the named first step, for every reason class against every referent kind", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(6, () => reasons)
      expect(ways.get("passes")).toBeGreaterThan(0)
      expect(ways.get("first: ask")).toBeGreaterThan(0)
    }),
  )

  it.effect("passes, or is the named first step, for seeded calls of real and unreal values", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(40, (pick) => Array.from({ length: 12 }, () => drawn(pick)))
      expect((ways.get("passes") ?? 0) + (ways.get("first: list") ?? 0) + (ways.get("first: ask") ?? 0)).toBeGreaterThan(100)
    }),
  )
})

describe("the two cases the verifier proved", () => {
  const onRecord = <A, E>(body: Effect.Effect<A, E, CommitmentRecord | Evidence>) => Effect.provide(body, RECORD)

  it.effect("an unknown id: no commitment has it, so the refusal lists them first, and that call passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call({ action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }] }, T0)).ok).toBe(true)
        const inputs: ReadonlyArray<Schema.JsonObject> = [{ action: "assign", id: "nope" }, { action: "assign", id: "nope", owner_lane: "root" }]
        for (const input of inputs) {
          const refused = yield* call(input, T0 + 1000)
          expect(refused.ok).toBe(false)
          expect(refused.text).toContain("nope is not an open commitment")
          expect(refused.text).toContain(`${FIRST_STEP} no open commitment has this id: list them first. First: commitments({ action: "list" })`)
          expect(yield* pastedBack(refused.text, T0 + 2000)).toBe("first: list")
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
          expect(yield* pastedBack(refused.text, T0 + 2000)).toBe("first: ask")
        }
        // He answered q1: the decide the refusal's words describe passes, and closes it.
        const closed = yield* call({ action: "decide", id: "o1", why: "the owner dropped it", referent: { kind: "owner-question", id: "q1" } }, T0 + 90_000)
        expect(closed.ok).toBe(true)
      }),
    ),
  )
})
