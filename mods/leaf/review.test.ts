// The review aggregate's stories, the revision rule over every case of a prior
// review, and the letter a settled review becomes.
import { expect } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { fold } from "@dotfiles/decider/decider"
import * as Seed from "../../sim/seed.ts"
import {
  Admit,
  CallKey,
  type Command,
  Epoch,
  EPOCH_SIZE,
  LAUNCH_RESULT_MS,
  Generation,
  generationAt,
  identityOf,
  letterOf,
  reviewIdAt,
  Open,
  Outcome,
  Phase,
  Retire,
  type Review,
  ReviewDecider,
  ReviewId,
  revision,
  Settle,
} from "./review.ts"

const ID = ReviewId.make("lr_0123456789abcdef0123456789abcdef00000001")
const OTHER = ReviewId.make("lr_ffffffffffffffffffffffffffffffff00000001")
const T0 = 1_800_000_000_000

const pending: Review = {
  v: 1,
  id: ID,
  call: CallKey.make("lc_0123456789abcdef0123"),
  sessionID: "ses_a",
  kind: "plan",
  series: ID,
  round: 1,
  requestedAt: T0,
  expiresAt: T0 + LAUNCH_RESULT_MS,
  label: "plan notes.md",
  digest: "d1",
  generation: Generation.make("g0123456789abcdef0123456789abcdef00000002"),
  phase: Phase.cases.Pending.make({}),
}

const APPROVED = Outcome.cases.Sent.make({ verdict: "approve", text: "1. Ship it." })

/** The state after `commands` from none, each at `T0 + its index`. */
const after = (commands: ReadonlyArray<Command>) =>
  Effect.reduce(commands, (): Option.Option<Review> => Option.none(), (state: Option.Option<Review>, command, index) =>
    Effect.map(ReviewDecider.decide(state, command, T0 + index), (events) => fold(ReviewDecider, events, state)),
  )

Seed.simulationTest(
  "a review opens once, settles once, is admitted once; a replayed open or a late result changes nothing",
  Effect.gen(function* () {
    const settled = yield* after([Open.make({ review: pending }), Settle.make({ outcome: APPROVED, delivery: "msg_1" })])
    expect(Option.map(settled, (review) => review.phase)).toEqual(Option.some(Phase.cases.Settled.make({ outcome: APPROVED, settledAt: T0 + 1, delivery: "msg_1" })))
    const replayed = yield* after([Open.make({ review: pending }), Settle.make({ outcome: APPROVED, delivery: "msg_1" }), Open.make({ review: pending }), Settle.make({ outcome: Outcome.cases.Closed.make({}), delivery: "msg_2" })])
    expect(replayed).toEqual(settled)
    const delivered = yield* after([Open.make({ review: pending }), Settle.make({ outcome: APPROVED, delivery: "msg_1" }), Admit.make({}), Admit.make({})])
    expect(Option.map(delivered, (review) => review.phase._tag)).toEqual(Option.some("Delivered"))
  }),
)

Seed.simulationTest(
  "admitting a pending review is refused; a command for no review is refused",
  Effect.gen(function* () {
    expect(Exit.isFailure(yield* Effect.exit(after([Open.make({ review: pending }), Admit.make({})])))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(after([Settle.make({ outcome: APPROVED, delivery: "msg_1" })])))).toBe(true)
  }),
)

Seed.simulationTest(
  "retiring keeps a settled outcome and its time; a delivered review never retires",
  Effect.gen(function* () {
    const retired = yield* after([Open.make({ review: pending }), Settle.make({ outcome: APPROVED, delivery: "msg_1" }), Retire.make({ outcome: Outcome.cases.Unavailable.make({ reason: "x" }), why: "deleted" })])
    expect(Option.map(retired, (review) => review.phase)).toEqual(Option.some(Phase.cases.Retired.make({ outcome: APPROVED, settledAt: T0 + 1, why: "deleted" })))
    const delivered = yield* after([Open.make({ review: pending }), Settle.make({ outcome: APPROVED, delivery: "msg_1" }), Admit.make({}), Retire.make({ outcome: APPROVED, why: "archived" })])
    expect(Option.map(delivered, (review) => review.phase._tag)).toEqual(Option.some("Delivered"))
  }),
)

const ended = (outcome: Outcome): Review => ({ ...pending, phase: Phase.cases.Delivered.make({ outcome, settledAt: T0, delivery: "msg_1", deliveredAt: T0 }) })

Seed.simulationTest(
  "a revision: the next round for changed bytes, the same round for the same bytes after no verdict, refused otherwise",
  Effect.gen(function* () {
    const input = (prior: Review, overrides: Partial<{ latest: ReviewId; sessionID: string; kind: "plan" | "changes"; digest: string }> = {}) =>
      Effect.exit(revision({ prior, latest: prior.id, sessionID: "ses_a", kind: "plan", digest: "d2", ...overrides }))
    const refusal = (prior: Review, overrides: Partial<{ latest: ReviewId; sessionID: string; kind: "plan" | "changes"; digest: string }> = {}) =>
      Effect.flip(revision({ prior, latest: prior.id, sessionID: "ses_a", kind: "plan", digest: "d2", ...overrides }))
    expect(yield* input(ended(APPROVED))).toEqual(Exit.succeed({ series: ID, round: 2 }))
    expect(yield* input(ended(Outcome.cases.Closed.make({})), { digest: "d1" })).toEqual(Exit.succeed({ series: ID, round: 1 }))
    expect(yield* input(ended(Outcome.cases.Expired.make({})), { digest: "d1" })).toEqual(Exit.succeed({ series: ID, round: 1 }))
    expect((yield* refusal(ended(APPROVED), { digest: "d1" })).reason).toBe("unchanged")
    expect((yield* refusal(ended(APPROVED), { sessionID: "ses_b" })).reason).toBe("foreign")
    expect((yield* refusal(ended(APPROVED), { kind: "changes" })).reason).toBe("other-kind")
    expect((yield* refusal(pending)).reason).toBe("pending")
    expect((yield* refusal(ended(APPROVED), { latest: OTHER })).reason).toBe("not-latest")
  }),
)

Seed.simulationTest(
  "the letter: its words and metadata for each outcome, Leaf's text verbatim, and never proceed without a verdict",
  Effect.sync(() => {
    const text = "## Review\n\n1. **Approve** looks fine.\n\n> Leaf review lr_x · approved\n"
    const sent = letterOf(pending, Outcome.cases.Sent.make({ verdict: "approve_with_notes", text }))
    expect(sent.description).toBe(`Leaf review ${ID} · approved with notes`)
    expect(sent.text.endsWith(`\n\n${text}`)).toBe(true)
    expect(sent.metadata).toEqual({ kind: "leaf-review", reviewId: ID, reviewKind: "plan", round: 1, outcome: "sent", verdict: "approve_with_notes" })
    expect(letterOf(pending, APPROVED)).toEqual(letterOf(pending, APPROVED))
    for (const [outcome, words, key] of [
      [Outcome.cases.Closed.make({}), "closed without verdict", "closed"],
      [Outcome.cases.Unavailable.make({ reason: "Leaf ended (exit 1) with no result" }), "unavailable", "unavailable"],
      [Outcome.cases.Expired.make({}), "expired", "expired"],
    ] as const) {
      const letter = letterOf(pending, outcome)
      expect(letter.description).toBe(`Leaf review ${ID} · ${words}`)
      expect(letter.metadata).toEqual({ kind: "leaf-review", reviewId: ID, reviewKind: "plan", round: 1, outcome: key })
      expect(letter.text).toContain("This is not a verdict: do not proceed on it.")
      expect(letter.text).toContain(`leaf_review_plan with revises: "${ID}"`)
    }
    expect(letterOf({ ...pending, kind: "changes" }, Outcome.cases.Closed.make({})).text).toContain("leaf_review_changes")
    expect(letterOf(pending, Outcome.cases.Sent.make({ verdict: "request_changes", text: "1. No." })).description).toBe(`Leaf review ${ID} · changes requested`)
  }),
)

Seed.simulationTest(
  "an identity is its epoch and its count: a review id and a generation hold it whole and read back; nothing else reads as one",
  Effect.sync(() => {
    const epoch = Epoch.make("0123456789abcdef0123456789abcdef")
    for (const count of [1, 0x1234, EPOCH_SIZE]) {
      expect(identityOf(reviewIdAt({ epoch, count }))).toEqual(Option.some({ epoch, count }))
      expect(identityOf(generationAt({ epoch, count }))).toEqual(Option.some({ epoch, count }))
    }
    // The same count in another epoch is another id.
    expect(reviewIdAt({ epoch: Epoch.make("f".repeat(32)), count: 1 })).not.toBe(reviewIdAt({ epoch, count: 1 }))
    expect([identityOf("lr_0123456789abcdef0123"), identityOf(`lc_${"0".repeat(40)}`), identityOf(`lr_${"0".repeat(39)}`)].map(Option.isNone)).toEqual([true, true, true])
  }),
)
