// The law of the owner's no (the owner's ruling, 2026-12-20, replaced the drop-ask approval law): the root closes a
// commitment on its why and evidence, an owner question he answered among them, in any words; no ask in the tool's words
// is demanded. What stays: when he was asked about that commitment (a question naming its id) and his latest answer is
// not a yes, the decide is refused, quoting his answer, whatever the commitment's source kind and whichever question the
// decide cites. A yes is an answer whose first word says yes and no word says no, keep or wait; nothing else is guessed.
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Match, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput, isYes } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { Evidence } from "@dotfiles/opencode-orchestrate/service"
import { answer, EVIDENCE, READS, ROOT, T0, world } from "./commitments-calls.fixture.ts"

const RECORD = Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE))
const decode = Schema.decodeUnknownSync(CommitmentsInput)
const call = (input: Schema.Json, now: number) =>
  Effect.map(Effect.exit(Effect.suspend(() => answerOf(decode(input), ROOT, now, READS))), (exit) =>
    Exit.match(exit, { onSuccess: (text) => ({ ok: true, text: String(text) }), onFailure: () => ({ ok: false, text: String(Option.getOrElse(Exit.findErrorOption(exit), () => "")) }) }),
  )

const ROWS = [
  { id: "o1", title: "the dock row", kind: "owner-ask", ref: "ses_root/msg_1" },
  { id: "p3", title: "three", kind: "plan-part", ref: "plan.md:1" },
] as const
const OTHER = { id: "o2", title: "the badge" }
const form = (row: { readonly id: string; readonly title: string }) => `May I drop ${row.id}: ${row.title}?`
const approving = (id: string) => `Yes, drop ${id}`
const keeping = (id: string) => `No, keep ${id}`
const WHY = "the owner answered about it"
const SETUP: ReadonlyArray<Schema.Json> = [
  { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }, { id: OTHER.id, title: OTHER.title }] },
  { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p3", title: "three" }] },
]

/** One decide on a fresh record after SETUP, with his answer `given` to `question` asked in `session`: whether it passed, and its words. */
const closes = (id: string, question: string, given: string, session: string, citing: (ref: string) => Schema.JsonObject) =>
  Effect.provide(
    Effect.gen(function* () {
      world.questions = new Map()
      for (const [at, setup] of SETUP.entries()) expect((yield* call(setup, T0 + at)).ok).toBe(true)
      answer(`${session}:q1`, question, T0 + 60_000, given)
      return yield* call({ action: "decide", id, why: WHY, ...citing(Match.value(session).pipe(Match.when("ses_root", () => "q1"), Match.orElse(() => `${session}:q1`))) }, T0 + 90_000)
    }),
    RECORD,
  )

const CITINGS: ReadonlyArray<(ref: string) => Schema.JsonObject> = [
  (ref) => ({ referent: { kind: "owner-question", id: ref } }),
  (ref) => ({ reason_class: "guarantee", referent: { kind: "owner-question", id: ref } }),
  () => ({ referent: { kind: "commitment", id: "o2" } }),
]

/** Whether the question names the commitment's id as a word. */
const about = (question: string, id: string) => question.split(/[^A-Za-z0-9._-]+/).some((word) => word.replace(/\.+$/, "") === id)

/**
 * Whether one decide went as the rule says: refused iff the question is about that commitment and his answer is not a
 * yes, and then its words quote his answer; else it closes, whatever words the question was asked in.
 */
const judged = (each: { readonly row: (typeof ROWS)[number]; readonly question: string; readonly given: string; readonly session: string; readonly citing: (ref: string) => Schema.JsonObject }) =>
  Effect.map(closes(each.row.id, each.question, each.given, each.session, each.citing), (seen) => {
    const held = about(each.question, each.row.id) && !isYes(each.given)
    return seen.ok === !held && (seen.ok || seen.text.includes(`"${each.given}"`))
  })

describe("his no holds a commitment; anything else closes on the root's why and evidence", () => {
  it.effect("over his answers, the commitments and the questions, asked in this session and in another", () =>
    Effect.gen(function* () {
      const cases = ROWS.flatMap((row) =>
        [form(row), form(OTHER), `May I drop ${row.id}?`, `May I drop ${row.id}: ${row.title}? (or keep it)`, "Which port?"].flatMap((question) =>
          [approving(row.id), keeping(row.id), approving(OTHER.id), "yes", "ok go", "no", "", "👍", "no, keep it", `${approving(row.id)} (note: wait)`, "Yes, drop it"].flatMap((given) =>
            ["ses_root", "ses_other"].flatMap((session) => CITINGS.map((citing) => ({ row, question, given, session, citing }))),
          ),
        ),
      )
      const wrong = yield* Effect.filter(cases, (each) => Effect.map(judged(each), (fits) => !fits))
      expect(wrong.map((each) => ({ id: each.row.id, question: each.question, given: each.given, session: each.session, input: each.citing("q1") }))).toEqual([])
      expect(cases.length).toBeGreaterThan(600)
    }),
  )

  it.effect("the verifier's case: his \"no, keep it\" about his commitment holds it, whatever the decide cites; his yes closes it, in any words", () =>
    Effect.gen(function* () {
      for (const citing of CITINGS) {
        const seen = yield* closes("o1", form(ROWS[0]), "no, keep it", "ses_root", citing)
        expect([seen.ok, seen.text]).toEqual([false, expect.stringContaining('his latest answer about o1 (ses_root:q1) is "no, keep it", not a yes, and his no is never overridden')])
        expect(seen.text).not.toContain("ask_user_async({")
      }
      const kept = yield* closes("o1", form(ROWS[0]), keeping("o1"), "ses_root", CITINGS[0] ?? ((ref) => ({ ref })))
      expect(kept.text).toContain('his latest answer about o1 (ses_root:q1) is "No, keep o1", not a yes')
      const yes = yield* closes("o1", "Is o1 done, may I close it?", "yes", "ses_root", CITINGS[0] ?? ((ref) => ({ ref })))
      expect([yes.ok, yes.text]).toEqual([true, expect.stringContaining("o1 closed by decision, guarantee owner-question/ses_root:q1. It is the owner's")])
    }),
  )

  it.effect("cases 90 and 202, as the root's evidence: a plan part closes citing his answer about another commitment, which the record keeps", () =>
    Effect.gen(function* () {
      const seen = yield* closes("p3", form(OTHER), approving(OTHER.id), "ses_other", () => ({ referent: { kind: "owner-question", id: "ses_other:q1" } }))
      expect([seen.ok, seen.text]).toEqual([true, expect.stringContaining("p3 closed by decision, guarantee owner-question/ses_other:q1")])
      const held = yield* closes("p3", form(ROWS[1]), "no", "ses_other", () => ({ referent: { kind: "owner-question", id: "ses_other:q1" } }))
      expect([held.ok, held.text]).toEqual([false, expect.stringContaining('his latest answer about p3 (ses_other:q1) is "no", not a yes')])
    }),
  )
})
