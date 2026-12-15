// The law for the owner's approval of a drop: a decide that closes a commitment on an owner question passes only when
// his answer is his approval of dropping that commitment. That is: the question names the commitment's id, it is the
// drop ask in the tool's words ("May I drop <id>: <title>?", options "Yes, drop <id>" and "No, keep <id>"), and his answer
// is its approving option exactly. Any other answer (the keeping option, "yes", "ok go", "no", an empty one, an emoji,
// the approving option of another commitment's ask, one with a note) and any answer to a question asked in other words
// approves nothing, whatever the commitment's source kind and whichever session asked. The words are spelled here, as a
// caller reads them. The verifiers' cases (an owner's "no, keep it"; a plan part on another session's question about
// another commitment, generated cases 90 and 202) are kept as plain tests with their inputs.
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Match, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput } from "@dotfiles/opencode-orchestrate/commitments-tool"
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
      return yield* call({ action: "decide", id, why: "dropped", ...citing(Match.value(session).pipe(Match.when("ses_root", () => "q1"), Match.orElse(() => `${session}:q1`))) }, T0 + 90_000)
    }),
    RECORD,
  )

const CITINGS: ReadonlyArray<(ref: string) => Schema.JsonObject> = [
  (ref) => ({ referent: { kind: "owner-question", id: ref } }),
  (ref) => ({ reason_class: "guarantee", referent: { kind: "owner-question", id: ref } }),
  (ref) => ({ reason_class: "guarantee", referent: { kind: "owner-question", id: ref }, ref }),
]

/**
 * Whether one decide went as the rule says: it passes iff the question is the drop ask of that commitment and his answer
 * is its approving option; a refusal of his answer to that ask quotes what he said instead.
 */
const judged = (each: { readonly row: (typeof ROWS)[number]; readonly question: string; readonly given: string; readonly session: string; readonly citing: (ref: string) => Schema.JsonObject }) =>
  Effect.map(closes(each.row.id, each.question, each.given, each.session, each.citing), (seen) => {
    const asked = each.question === form(each.row)
    const quoted = !asked || seen.ok || each.given === keeping(each.row.id) || seen.text.includes(`"${each.given}"`)
    return seen.ok === (asked && each.given === approving(each.row.id)) && quoted
  })

describe("his answer closes a commitment only when it approves dropping that commitment", () => {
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

  it.effect("the verifier's case: his \"no, keep it\" to the drop ask of his commitment does not close it", () =>
    Effect.gen(function* () {
      for (const citing of CITINGS) {
        const seen = yield* closes("o1", form(ROWS[0]), "no, keep it", "ses_root", citing)
        expect(seen.ok).toBe(false)
        expect(seen.text).not.toContain("The owner approved it")
        expect(seen.text).toContain('the owner did not approve dropping o1: he answered ses_root:q1 "no, keep it"')
        expect(seen.text).toContain(`ask_user_async({ questions: [{ question: "May I drop o1: the dock row?", options: [{ label: "Yes, drop o1" }, { label: "No, keep o1" }], assume: "No, keep o1" }] })`)
      }
      const kept = yield* closes("o1", form(ROWS[0]), keeping("o1"), "ses_root", CITINGS[0] ?? ((ref) => ({ ref })))
      expect(kept.text).toContain('the owner did not approve dropping o1: he answered ses_root:q1 "No, keep o1", not "Yes, drop o1"')
      const yes = yield* closes("o1", form(ROWS[0]), approving("o1"), "ses_root", CITINGS[0] ?? ((ref) => ({ ref })))
      expect([yes.ok, yes.text]).toEqual([true, expect.stringContaining("o1 closed by decision, guarantee owner-question/ses_root:q1. The owner approved it")])
    }),
  )

  it.effect("cases 90 and 202: a plan part never closes on his answer to another session's question about another commitment", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, Schema.JsonObject]> = [
        ["case 90", { reason_class: "guarantee", referent: { kind: "owner-question", id: "ses_other:q1" }, ref: "q5" }],
        ["case 90 bare", { referent: { kind: "owner-question", id: "ses_other:q1" }, ref: "q5" }],
        ["case 202", { referent: { kind: "owner-question", id: "ses_other:q1" }, ref: "nope" }],
      ]
      for (const [name, citing] of cases)
        for (const given of ["yes", approving(OTHER.id)]) {
          const seen = yield* closes("p3", form(OTHER), given, "ses_other", () => citing)
          expect({ name, given, ok: seen.ok }).toEqual({ name, given, ok: false })
          // The same words an owner's commitment gets.
          expect(seen.text).toContain("ses_other:q1 does not ask about p3 (its words do not name that id): his answer drops only the commitment its question asks about")
          const owners = yield* closes("o1", form(OTHER), given, "ses_other", () => citing)
          expect(owners.text).toContain("ses_other:q1 does not ask about o1 (its words do not name that id): his answer drops only the commitment its question asks about")
        }
      const own = yield* closes("p3", form(ROWS[1]), approving("p3"), "ses_other", () => ({ referent: { kind: "owner-question", id: "ses_other:q1" } }))
      expect([own.ok, own.text]).toEqual([true, expect.stringContaining("p3 closed by decision")])
    }),
  )
})
