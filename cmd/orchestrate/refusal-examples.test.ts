// The law for the commitments tool's refusals: every refusal leads the caller to what it wanted, or says it cannot.
// Each refusal of a call goes one of three ways, each checked on the same record by running what it says:
// - "A call that passes:" its call, pasted back unchanged, passes, and does what the refused call meant: the same
//   action, on the same commitment when it named one;
// - FIRST_STEP ("No call passes yet:") its words and its "First:" call, which passes as pasted; after it, the call its
//   "Then:" spells out in full (the same action on the same commitment), or with no "Then:" the refused call unchanged,
//   passes. "First: list" counts only when the call after it passes. Its first step on ask_user_async is the owner's
//   word asked for: once he answers, the decide its words describe, citing his answer, passes;
// - NO_CALL ("Nothing makes this call pass:") the words why; its read passes, and the refused call is still refused;
// - AUTHORED ("First, a shape you complete, not a call to paste:") the one first step the caller authors, an invariant's
//   declaration: pasted as shown it is refused; filled with a real heading of a committed document it passes, and then
//   its "Then:" (filled the same way), or with none the declaration itself, does what the refused call meant.
// A call the help offers names no referent the caller did not: only the caller's own, an owner question he answered
// about that commitment, or the commitment's own reason's referent.
// The calls are enumerated from the tool's own tables:
// - every required field of every action (REQUIRED) dropped from a full call;
// - every reason class against every referent kind (REASON_CLASSES x REFERENT_KINDS, the kinds KINDS_OF and UNAVAILABLE
//   refuse), on a plan's commitment and on an owner's;
// - seeded calls drawn from pools of real and unreal values.
// Each family runs over seeded record states (a memory record): open, owned, decided, deferred and owner rows, a
// declared invariant or none, an owner question he answered about the owner's row or none. The cases the verifiers
// proved are kept as plain tests with their inputs.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Exit, Layer, Match, Option, Predicate, Schema } from "effect"
import { it } from "effect-bun-test"
import { AskInput } from "@dotfiles/opencode-questions/ask"
import { answerOf, CommitmentsInput, FIELDS } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import type { ReferentInput } from "@dotfiles/opencode-orchestrate/reasons"
import { answer, asked, DOC, drawn, EVIDENCE, HEADING, missing, type Pick, random, READS, reasons, RECEIPT, ROOT, SETUP, T0, world } from "./commitments-calls.fixture.ts"
import { CommitmentRecord, Evidence } from "@dotfiles/opencode-orchestrate/service"

/** The words a refusal says (commitments-tool.ts FIRST_STEP, THEN, NO_CALL), spelled here so the law reads the words a caller reads. */
const FIRST_STEP = "No call passes yet:"
const THEN = " Then: "
const NO_CALL = "Nothing makes this call pass:"
const AUTHORED = "First, a shape you complete, not a call to paste:"
const decode = Schema.decodeUnknownSync(CommitmentsInput)
const decodeAsk = Schema.decodeUnknownExit(AskInput)
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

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

/** A shape's holes filled as its caller would: `id` for the invariant it names, a committed document and a real heading of it. */
let authored = 0
const HOLES: ReadonlyMap<string, string> = new Map([["doc_path", DOC], ["anchor", HEADING]])
const filled = (sketch: Schema.Json, id: string): Schema.Json => {
  const fill = (key: string, value: Schema.Json): Schema.Json =>
    Match.value(value).pipe(
      Match.when(
        (text: Schema.Json): text is string => Predicate.isString(text) && text.startsWith("<"),
        () => Option.getOrElse(Option.fromUndefinedOr(HOLES.get(key)), () => id),
      ),
      Match.when(
        (inner: Schema.Json): inner is Schema.JsonObject => Predicate.isObjectKeyword(inner) && !Arr.isArray(inner),
        (inner) => Object.fromEntries(Object.entries(inner).map(([each, field]) => [each, fill(each, field)])),
      ),
      Match.orElse((other) => other),
    )
  return fill("", sketch)
}

/** Whether `next`'s referent is one the help may offer: the caller's own, an owner question he answered about that commitment, or the commitment's own reason's. */
const namedReferent = (input: Schema.Json, next: Schema.Json) =>
  Effect.gen(function* () {
    const offered = decode(next).referent
    if (Predicate.isUndefined(offered)) return true
    const pointer = (referent: ReferentInput) =>
      Match.value(referent).pipe(
        Match.when({ kind: "receipt" }, (receipt) => `receipt/${receipt.path}`),
        Match.when({ kind: "owner-question" }, (question) => `owner-question/${Option.getOrElse(Option.liftPredicate(question.id, (id) => id.includes(":")), () => `ses_root:${question.id}`)}`),
        Match.orElse((named) => `${named.kind}/${named.id}`),
      )
    const wanted = decode(input)
    const row = Option.fromUndefinedOr((yield* (yield* CommitmentRecord).read).commitments.get(decode(next).id ?? ""))
    const own = Option.exists(Option.flatMap(row, (each) => each.reason), (reason) => reason.referent === pointer(offered))
    const caller = Predicate.isNotUndefined(wanted.referent) && pointer(wanted.referent) === pointer(offered)
    const about = offered.kind === "owner-question" && Option.exists(Option.fromUndefinedOr(world.questions.get(pointer(offered).slice("owner-question/".length))), (question) => Option.isSome(question.answered) && Option.exists(row, (each) => question.question.includes(each.id) || question.question.includes(each.title)))
    return own || caller || about
  })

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
      expect({ refusal, next, named: yield* namedReferent(input, next) }).toEqual({ refusal, next, named: true })
      const answer = yield* call(next, now)
      expect({ refusal, answer }).toEqual({ refusal, answer: { ok: true, text: answer.text } })
      yield* restored(next, now + 1)
      return "passes"
    }
    const draft = refusal.indexOf(` ${AUTHORED} `)
    if (draft >= 0) {
      const then = refusal.indexOf(THEN)
      const text = refusal.slice(draft + AUTHORED.length + 2, Option.getOrElse(Option.liftPredicate(then, (at) => at >= 0), () => refusal.length))
      const first = commitmentsCall(refusal, text)
      expect({ refusal, pasted: (yield* call(first, now)).ok }).toEqual({ refusal, pasted: false })
      const id = `authored-${(authored += 1)}`
      const declared = yield* call(filled(first, id), now)
      expect({ refusal, declared }).toEqual({ refusal, declared: { ok: true, text: declared.text } })
      const next = Option.match(Option.liftPredicate(then, (at) => at >= 0), { onNone: () => filled(first, id), onSome: (at) => filled(commitmentsCall(refusal, refusal.slice(at + THEN.length)), id) })
      expect({ refusal, next, intent: sameIntent(input, next) }).toEqual({ refusal, next, intent: true })
      const after = yield* Option.match(Option.liftPredicate(then, (at) => at >= 0), { onNone: () => Effect.succeed(declared), onSome: () => call(next, now + 1) })
      expect({ refusal, after }).toEqual({ refusal, after: { ok: true, text: after.text } })
      yield* restored(next, now + 2)
      return "authored"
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
      const ask = Arr.get(Schema.decodeUnknownSync(AskInput)(step.input).questions ?? [], 0)
      const question = Option.getOrElse(Option.map(ask, (each) => each.question), () => "")
      // He picks the option the asker did not assume: the drop it asks for.
      const picked = Option.flatMap(ask, (each) => Arr.findFirst(each.options ?? [], (option) => option.label !== each.assume))
      expect({ refusal, picked: Option.isSome(picked) }).toEqual({ refusal, picked: true })
      const ref = `ses_root:q${world.questions.size + 10}`
      answer(ref, question, now + 1, Option.getOrElse(Option.map(picked, (option) => option.label), () => ""))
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
    asked(pick)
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
      expect([...ways.keys()].every((way) => ["passes", "first, then", "unpassable", "authored"].includes(way))).toBe(true)
      expect(ways.get("passes")).toBeGreaterThan(0)
      expect(ways.get("first, then")).toBeGreaterThan(0)
    }),
  )

  it.effect("for every reason class against every referent kind", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(8, () => reasons)
      expect(ways.get("passes")).toBeGreaterThan(0)
      expect(ways.get("first: ask")).toBeGreaterThan(0)
      expect(ways.get("authored")).toBeGreaterThan(0)
      expect(ways.get("unpassable")).toBeGreaterThan(0)
    }),
  )

  it.effect("for seeded calls of real and unreal values", () =>
    Effect.gen(function* () {
      const ways = yield* lawOver(40, (pick) => Array.from({ length: 12 }, () => drawn(pick)))
      expect([...ways.values()].reduce((sum, each) => sum + each, 0)).toBeGreaterThan(100)
      expect(ways.get("first, then")).toBeGreaterThan(0)
      expect(ways.get("unpassable")).toBeGreaterThan(0)
      expect(ways.get("authored")).toBeGreaterThan(0)
    }),
  )
})

describe("the cases the verifiers proved", () => {
  const onRecord = <A, E>(body: Effect.Effect<A, E, CommitmentRecord | Evidence>) => Effect.provide(Effect.andThen(Effect.sync(() => asked(() => 1)), body), RECORD)
  const plan = { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] }
  const draftOfDecide = (id: string, why: string) =>
    `${AUTHORED} commitments({ action: "invariant", id: "<invariant id>", doc_path: "<a committed document that states it>", anchor: "<the anchor of its heading that states it>" }) Then: commitments({ action: "decide", id: "${id}", why: "${why}", referent: { kind: "invariant", id: "<invariant id>" } })`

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

  it.effect("I2-1: an owner's commitment never closes on his answer to a question about another commitment", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call({ action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o4", title: "the owner asked for the dock row" }, { id: "o5", title: "the owner asked for the badge" }] }, T0)).ok).toBe(true)
        answer("ses_root:q1", "May I drop o4: the owner asked for the dock row?", T0 + 60_000)
        const helped = yield* call({ action: "decide", id: "o5", why: "dropped" }, T0 + 90_000)
        expect(helped.text).not.toContain('id: "q1"')
        const across: ReadonlyArray<Schema.JsonObject> = [
          { action: "decide", id: "o5", why: "dropped", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } },
          { action: "decide", id: "o5", why: "dropped", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" }, ref: "q1" },
          { action: "decide", id: "o5", why: "dropped", referent: { kind: "owner-question", id: "q1" } },
        ]
        for (const input of across) {
          const refused = yield* call(input, T0 + 90_000)
          expect({ input, ok: refused.ok }).toEqual({ input, ok: false })
          expect(refused.text).toContain("q1 does not ask about o5")
        }
        const own = yield* call({ action: "decide", id: "o4", why: "dropped", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } }, T0 + 91_000)
        expect([own.ok, own.text]).toEqual([true, expect.stringContaining("o4 closed by decision")])
      }),
    ),
  )
  it.effect("an owner's commitment closes on his answer only when the question names its id: a title inside another's question, or an id that begins another's, is not it", () =>
    onRecord(
      Effect.gen(function* () {
        const pairs: ReadonlyArray<readonly [string, string, string, string]> = [
          ["o6", "the banner", "o7", "the banner row"],
          ["o8", "the dock", "o80", "a wider tray"],
          ["o9", "row", "p1", "the narrow row of the dock"],
        ]
        let at = T0
        let asked = 0
        for (const [id, title, other, otherTitle] of pairs) {
          expect((yield* call({ action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id, title }, { id: other, title: otherTitle }] }, at)).ok).toBe(true)
          asked += 1
          const question = `q${asked}`
          answer(`ses_root:${question}`, `May I drop ${other}: ${otherTitle}?`, at + 60_000)
          const helped = yield* call({ action: "decide", id, why: "dropped" }, at + 90_000)
          expect({ id, ok: helped.ok }).toEqual({ id, ok: false })
          expect(helped.text).not.toContain(`id: "${question}"`)
          const across = yield* call({ action: "decide", id, why: "dropped", reason_class: "guarantee", referent: { kind: "owner-question", id: question } }, at + 90_000)
          expect({ id, ok: across.ok }).toEqual({ id, ok: false })
          expect(across.text).toContain(`${question} does not ask about ${id}`)
          const own = yield* call({ action: "decide", id: other, why: "dropped", reason_class: "guarantee", referent: { kind: "owner-question", id: question } }, at + 91_000)
          expect([other, own.ok, own.text]).toEqual([other, true, expect.stringContaining(`${other} closed by decision`)])
          at += 200_000
        }
      }),
    ),
  )

  it.effect("I2a and I2-2: a decide of a plan part with no invariant shows the declaration's shape, and no pasted help call closes or defers on a made-up guarantee", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call({ ...plan, parts: [...plan.parts, { id: "a5", title: "five" }, { id: "a11", title: "eleven" }, { id: "a12", title: "twelve" }] }, T0)).ok).toBe(true)
        const refused = yield* call({ action: "decide", id: "p2", why: "not needed" }, T0 + 1000)
        expect(refused.ok).toBe(false)
        expect(refused.text).toContain(`${FIRST_STEP} a guarantee rests on an invariant declared first at a real heading of a committed document that states it.`)
        expect(refused.text).toContain(draftOfDecide("p2", "not needed"))
        expect(refused.text).not.toContain("not-needed")
        expect(yield* pastedBack({ action: "decide", id: "p2", why: "not needed" }, refused.text, T0 + 2000)).toBe("authored")
        // The verifier's later calls, with an invariant now declared: none is offered a referent it did not name.
        const later: ReadonlyArray<Schema.JsonObject> = [
          { action: "decide", id: "a5", why: "measured fast enough", reason_class: "measured", referent: { kind: "receipt", path: RECEIPT } },
          { action: "defer", id: "a11", reason_class: "dependency", referent: { kind: "receipt", path: RECEIPT } },
          { action: "decide", id: "a12", why: "x", reason_class: "guarantee", referent: { kind: "commitment", id: "p1" } },
          { action: "defer", id: "p3", referent: { kind: "unit", id: "u1" } },
          { action: "decide", id: "p3", why: "x" },
          { action: "defer", id: "p3" },
        ]
        for (const [at, input] of later.entries()) {
          const answer = yield* call(input, T0 + 10_000 + at * 1000)
          expect({ input, ok: answer.ok }).toEqual({ input, ok: false })
          expect({ input, made: /kind: "invariant", id: "authored-/.test(answer.text) }).toEqual({ input, made: false })
          yield* pastedBack(input, answer.text, T0 + 10_000 + at * 1000)
        }
        const measured = yield* call(later[0] ?? {}, T0 + 20_000)
        expect(measured.text).toContain(NO_CALL)
      }),
    ),
  )

  it.effect("I2a: a decide naming an undeclared invariant, and an invariant short of its fields or at no heading, show the declaration's shape", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        const named = { action: "decide", id: "p2", why: "not needed", referent: { kind: "invariant", id: "one-writer" } }
        const refused = yield* call(named, T0 + 1000)
        expect(refused.text).toContain(`${AUTHORED} commitments({ action: "invariant", id: "one-writer", doc_path: "<a committed document that states it>", anchor: "<the anchor of its heading that states it>" }) Then: commitments({ action: "decide", id: "p2", why: "not needed", referent: { kind: "invariant", id: "one-writer" } })`)
        const bare = { action: "invariant", id: "two-writers" }
        const drafted = yield* call(bare, T0 + 2000)
        expect(drafted.text).toContain(`${AUTHORED} commitments({ action: "invariant", id: "two-writers", doc_path: "<a committed document that states it>", anchor: "<the anchor of its heading that states it>" })`)
        expect(yield* pastedBack(bare, drafted.text, T0 + 3000)).toBe("authored")
        const ghost = { action: "invariant", id: "ghost", doc_path: "README.md", anchor: "ghost" }
        const noHeading = yield* call(ghost, T0 + 4000)
        expect(noHeading.text).toContain("commitments: ghost is not a heading's anchor in README.md at HEAD; its headings: scratch-project")
        expect(noHeading.text).toContain(`${AUTHORED} commitments({ action: "invariant", id: "ghost", doc_path: "README.md", anchor: "<the anchor of its heading that states it, as scratch-project>" })`)
        const uncommitted = { action: "invariant", id: "three", doc_path: "docs/none.md", anchor: "three" }
        const refusedDoc = yield* call(uncommitted, T0 + 5000)
        expect(refusedDoc.text).toContain(NO_CALL)
        expect(yield* pastedBack(uncommitted, refusedDoc.text, T0 + 6000)).toBe("unpassable")
        expect(yield* pastedBack(named, refused.text, T0 + 7000)).toBe("authored")
      }),
    ),
  )

  it.effect("I2b: with an owner question he answered about it, the refusal's call is the decide citing it, and it passes", () =>
    onRecord(
      Effect.gen(function* () {
        expect((yield* call(plan, T0)).ok).toBe(true)
        answer("ses_root:q1", "May I drop p3: three?", T0 + 60_000)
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
