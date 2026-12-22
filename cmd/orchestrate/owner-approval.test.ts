// The law of the owner's word on a commitment: only an option he picks closes it. The question names its commitment as a
// field and marks the option that closes it; a decide that rests on an owner question passes only on his pick of that
// option for that very commitment, and while his latest answer to such a question is anything else (another option, or
// words he typed, "yes" among them) the decide is refused whatever it cites. No question's or answer's text is read: a
// question that only says a commitment's id is about none. With no such question answered, the root closes on its why and
// other evidence (another commitment here), no question to him first.
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Match, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { Evidence } from "@dotfiles/opencode-orchestrate/service"
import { type About, answer, dropAsk, EVIDENCE, keeps, picks, plainAsk, READS, ROOT, type Said, T0, types, world } from "./commitments-calls.fixture.ts"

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
const WHY = "the owner answered about it"
const SETUP: ReadonlyArray<Schema.Json> = [
  { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }, { id: OTHER.id, title: OTHER.title }] },
  { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p3", title: "three" }] },
]


type Cites = (ref: string) => Schema.JsonObject
interface Case {
  readonly row: { readonly id: string; readonly title: string }
  readonly about: About
  readonly said: Said
  readonly session: string
  readonly citing: Cites
}

/** One decide on a fresh record after SETUP, with his answer to one question asked in `session`: whether it passed, and its words. */
const closes = ({ row, about, said, session, citing }: Case) =>
  Effect.provide(
    Effect.gen(function* () {
      world.questions = new Map()
      for (const [at, setup] of SETUP.entries()) expect((yield* call(setup, T0 + at)).ok).toBe(true)
      answer(`${session}:q1`, about, T0 + 60_000, said)
      return yield* call({ action: "decide", id: row.id, why: WHY, ...citing(Match.value(session).pipe(Match.when("ses_root", () => "q1"), Match.orElse(() => `${session}:q1`))) }, T0 + 90_000)
    }),
    RECORD,
  )

const ON_QUESTION: Cites = (ref) => ({ referent: { kind: "owner-question", id: ref } })
const ON_GUARANTEE: Cites = (ref) => ({ reason_class: "guarantee", referent: { kind: "owner-question", id: ref } })
const ON_COMMITMENT: Cites = () => ({ referent: { kind: "commitment", id: "o2" } })
const CITINGS = [ON_QUESTION, ON_GUARANTEE, ON_COMMITMENT]

/** What one decide must do: closed on his pick for that commitment, or on other evidence when no answer of his about it stands. */
const judged = (each: Case) =>
  Effect.map(closes(each), (seen) => {
    const asked = Option.contains(each.about.commitment, each.row.id)
    const closing = asked && each.said.closes
    const held = asked && !closing
    const ok = closing || (!held && each.citing === ON_COMMITMENT)
    return seen.ok === ok && (ok || seen.text.includes(`closes ${each.row.id}`)) && (!held || seen.text.includes(`"${each.said.answer}"`))
  })

describe("only an option he picks closes a commitment", () => {
  it.effect("over his picks and his typed words, the commitments and the questions, asked in this session and in another", () =>
    Effect.gen(function* () {
      const cases = ROWS.flatMap((row) =>
        [dropAsk(row.id, row.title), dropAsk(OTHER.id, OTHER.title), plainAsk(`May I drop ${row.id}: ${row.title}?`), plainAsk("Which port?")].flatMap((about) =>
          [picks(row.id), keeps(row.id), ...["yes", `Yes, drop ${row.id}`, "ok go", "no", "", "👍", "no, keep it"].map(types)].flatMap((said) =>
            ["ses_root", "ses_other"].flatMap((session) => CITINGS.map((citing): Case => ({ row, about, said, session, citing }))),
          ),
        ),
      )
      const wrong = yield* Effect.filter(cases, (each) => Effect.map(judged(each), (fits) => !fits))
      expect(wrong.map((each) => ({ id: each.row.id, about: each.about, said: each.said, session: each.session, input: each.citing("q1") }))).toEqual([])
      expect(cases.length).toBeGreaterThan(400)
    }),
  )

  it.effect("the same words typed and picked: typed they hold it and the refusal says how to ask, picked they close it", () =>
    Effect.gen(function* () {
      const base = { row: ROWS[0], about: dropAsk("o1", "the dock row"), session: "ses_root" }
      for (const citing of CITINGS) {
        const typed = yield* closes({ ...base, said: types("Yes, drop o1"), citing })
        expect([typed.ok, typed.text]).toEqual([false, expect.stringContaining('his latest answer about o1 (ses_root:q1) is "Yes, drop o1", not his pick of an option that closes o1')])
        expect(typed.text).toContain("ask_user_async, the question's commitment o1 and closes: true on the option that closes it")
        expect(typed.text).not.toContain("ask_user_async({")
      }
      const picked = yield* closes({ ...base, said: picks("o1"), citing: ON_QUESTION })
      expect([picked.ok, picked.text]).toEqual([true, expect.stringContaining("o1 closed by decision, guarantee owner-question/ses_root:q1. It is the owner's")])
    }),
  )

  it.effect("his pick closes the commitment its question names and no other", () =>
    Effect.gen(function* () {
      const seen = yield* closes({ row: ROWS[1], about: dropAsk(OTHER.id, OTHER.title), said: picks(OTHER.id), session: "ses_other", citing: ON_QUESTION })
      expect([seen.ok, seen.text]).toEqual([false, expect.stringContaining("the owner question ses_other:q1 is answered, but not by his pick of an option that closes p3")])
    }),
  )
})
