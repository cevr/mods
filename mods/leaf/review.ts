// A Leaf review: one submission of a plan or a diff to the owner, opened in
// Leaf beside the session that asked, and the verdict Leaf writes for it. The
// `Review` aggregate holds what was asked (who, what kind, which series and
// round, the bytes' digest) and where it is: staging while the request that
// made it puts its files in place (no receipt exists yet), refused when that
// request ended in a refusal (a retry of the same call replays it), pending
// until Leaf's result (or a definitive end, or the expiry) settles it, settled
// with the inbox message id it goes under, delivered once the session's inbox
// admitted that message, or retired when it is never to be delivered (its
// session was deleted or archived). A settled review never reopens. The letter a settled review
// becomes is a pure function of the record, so a resend is byte-identical.
import { Effect, Match, Option, Schema } from "effect"
import type { Decider } from "@dotfiles/decider/decider"

/**
 * A review's host-local opaque id: `lr_` and the 40 hex digits of an identity (`Identity`), minted for this review alone
 * and never again: no review, series, generation or folder made after it was forgotten ever has it.
 */
export const ReviewId = Schema.String.check(Schema.isPattern(/^lr_[0-9a-f]{40}$/)).pipe(Schema.brand("LeafReviewId"))
export type ReviewId = typeof ReviewId.Type

/**
 * One staging of a review: `g` and the 40 hex digits of an identity, minted with its review and never reused. Leaf's
 * result, the launcher's claim and its end live under it, so a window opened on one generation has nowhere to write
 * for another, and a verdict can only answer the generation it was opened on.
 */
export const Generation = Schema.String.check(Schema.isPattern(/^g[0-9a-f]{40}$/)).pipe(Schema.brand("LeafReviewGeneration"))
export type Generation = typeof Generation.Type

/**
 * A tool call's dedupe key: `lc_` and 20 hex digits of sha256(session, message, call). It is no identity of a thing: a
 * retry of the call has it again on purpose, and it only ever finds the call's own record (`CallRecord`), which names the
 * review the call made.
 */
export const CallKey = Schema.String.check(Schema.isPattern(/^lc_[0-9a-f]{20}$/)).pipe(Schema.brand("LeafCallKey"))
export type CallKey = typeof CallKey.Type

/**
 * An epoch: 32 hex digits (128 bits) a plugin copy draws from the host's secure random source when it starts, and
 * again in the (never reached) case that its count runs out. No clock, counter file or store record goes into it.
 */
export const Epoch = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(Schema.brand("LeafReviewEpoch"))
export type Epoch = typeof Epoch.Type

/** How many identities one epoch hands out: the count is 8 hex digits. */
export const EPOCH_SIZE = 0xffff_ffff

/**
 * Identities. Every review id and generation is an identity: an epoch and a count in it, `<epoch><count, 8 hex>`. A
 * plugin copy draws a fresh epoch when it starts and counts in memory (one atomic reference) from 1; it never reads an
 * epoch or a count back from the store, the spool or the clock. So two identities are equal only when one copy drew the
 * same epoch twice (a lost counter, a store rebuilt or restored, a clock set either way change nothing of that), which
 * for k epochs ever drawn on a host has probability below k²/2^129; and within one epoch the count never repeats.
 */
export interface Identity {
  readonly epoch: Epoch
  readonly count: number
}

const digitsOf = (identity: Identity) => `${identity.epoch}${identity.count.toString(16).padStart(8, "0")}`

/** The review id of `identity`. */
export const reviewIdAt = (identity: Identity): ReviewId => Schema.decodeUnknownSync(ReviewId)(`lr_${digitsOf(identity)}`)
/** The generation of `identity`. */
export const generationAt = (identity: Identity): Generation => Schema.decodeUnknownSync(Generation)(`g${digitsOf(identity)}`)

/** The identity a review id or generation holds; none for any other name. */
export const identityOf = (name: string): Option.Option<Identity> =>
  Option.map(Option.fromNullishOr(/^(?:lr_|g)([0-9a-f]{32})([0-9a-f]{8})$/.exec(name)), (found) => ({
    epoch: Schema.decodeUnknownSync(Epoch)(found[1]),
    count: Number.parseInt(found[2] ?? "0", 16),
  }))

export const Kind = Schema.Literals(["plan", "changes"])
export type Kind = typeof Kind.Type

/** Leaf's verdicts, as its result file names them. */
export const Verdict = Schema.Literals(["approve", "approve_with_notes", "request_changes"])
export type Verdict = typeof Verdict.Type

/** How a review ended. Only `Sent` carries a verdict; nothing else is one. */
export const Outcome = Schema.TaggedUnion({
  /** The owner sent a verdict; `text` is Leaf's numbered review, verbatim. */
  Sent: { verdict: Verdict, text: Schema.String },
  /** Leaf closed with no verdict. */
  Closed: {},
  /** No verdict can come: the launcher or Leaf failed, or its result does not read. */
  Unavailable: { reason: Schema.String },
  /** Nothing came before the review's expiry. */
  Expired: {},
})
export type Outcome = typeof Outcome.Type

/** Why a request is refused: the tools' small set. */
export const RefusalCode = Schema.Literals(["subagent", "unavailable", "invalid_source", "empty", "conflict", "launch_uncertain", "storage"])
export type RefusalCode = typeof RefusalCode.Type

/** Why a settled review is never delivered: its session was deleted, or archived by its owner. */
export const RetiredWhy = Schema.Literals(["deleted", "archived"])
export type RetiredWhy = typeof RetiredWhy.Type

/** Where a review is. */
export const Phase = Schema.TaggedUnion({
  /** Recorded, its files not yet in place: no receipt was given. */
  Staging: {},
  /** The request ended in this refusal: no receipt was given, and a retry of the call gets the same refusal. */
  Refused: { code: RefusalCode, message: Schema.String, refusedAt: Schema.Finite },
  Pending: {},
  Settled: { outcome: Outcome, settledAt: Schema.Finite, delivery: Schema.String },
  Delivered: { outcome: Outcome, settledAt: Schema.Finite, delivery: Schema.String, deliveredAt: Schema.Finite },
  Retired: { outcome: Outcome, settledAt: Schema.Finite, why: RetiredWhy },
})
export type Phase = typeof Phase.Type

/** The stored record, version 1. */
export const Review = Schema.Struct({
  v: Schema.Literal(1),
  id: ReviewId,
  /** The call that made it: its record names this review until the review is pruned. */
  call: CallKey,
  sessionID: Schema.String,
  kind: Kind,
  /** Its series: the id of the series' first review (a minted identity, so a series made later never shares it). */
  series: ReviewId,
  round: Schema.Int,
  requestedAt: Schema.Finite,
  /** The launcher/result deadline (seven days), not the unaccepted request's staging deadline. */
  expiresAt: Schema.Finite,
  /** What was submitted, in words: `plan notes.md`, `changes (staged)`. */
  label: Schema.String,
  /** The SHA-256 of the staged bytes. */
  digest: Schema.String,
  /** The staging these files and any verdict for them belong to. */
  generation: Generation,
  phase: Phase,
})
export type Review = typeof Review.Type

/**
 * The newest review of a series. `closed`: the prune of that newest review closed the series, by compare-and-set,
 * before it removes any of the series' files: from then on no revision can take the head, and nothing writes it again
 * (a series id is never minted twice), so the prune removes it last.
 */
export const SeriesHead = Schema.Struct({ v: Schema.Literal(1), latest: ReviewId, closed: Schema.optionalKey(Schema.Literal(true)) })
export type SeriesHead = typeof SeriesHead.Type

/** The review a series' head names as its newest while the series is open; none once it is closed. */
export const openLatest = (head: SeriesHead): Option.Option<ReviewId> => Option.liftPredicate(head.latest, () => head.closed !== true)

/**
 * What a call is known by (`call:<key>`), one record per call, moved only by compare-and-set. `Made`: the call made
 * `review`, kept. `Pruned` (the call's tombstone): that review was pruned; who asked and which series and round it was are
 * kept, so a retry is refused while that series lives on and makes a new review once it is forgotten too, re-pointing
 * this record to it. `Swept`: `TOMBSTONE_MS` after the prune the sweep moves the tombstone here, by the same
 * compare-and-set as every other move, so a record a retry re-pointed after the sweep read it is never swept; it names
 * nothing, the call is unknown from then on, and a retry re-points it like an absent record.
 */
export const CallState = Schema.TaggedUnion({
  Made: { review: ReviewId },
  Pruned: { review: ReviewId, series: ReviewId, round: Schema.Int, prunedAt: Schema.Finite },
  Swept: {},
})
export type CallState = typeof CallState.Type

export const CallRecord = Schema.Struct({ v: Schema.Literal(1), key: CallKey, state: CallState })
export type CallRecord = typeof CallRecord.Type

/** How long a review may stay open with no result: 7 days. */
export const LAUNCH_RESULT_MS = 7 * 24 * 60 * 60 * 1_000

/** How long an unaccepted submission may stay staging: 10 minutes. */
export const STAGING_MS = 10 * 60 * 1_000
export const stagingDeadlineOf = (review: Review) => review.requestedAt + STAGING_MS

export const Open = Schema.TaggedStruct("Open", { review: Review })
export const Settle = Schema.TaggedStruct("Settle", { outcome: Outcome, delivery: Schema.String })
export const Admit = Schema.TaggedStruct("Admit", {})
export const Retire = Schema.TaggedStruct("Retire", { outcome: Outcome, why: RetiredWhy })
/** The staging request put the review's files in place: it is pending. */
export const Accept = Schema.TaggedStruct("Accept", {})
/** The staging request ended refused. */
export const Refuse = Schema.TaggedStruct("Refuse", { code: RefusalCode, message: Schema.String })
/** The staging deadline may have passed; this does not expire an accepted review. */
export const ExpireStaging = Schema.TaggedStruct("ExpireStaging", {})
export type Command = typeof Open.Type | typeof Settle.Type | typeof Admit.Type | typeof Retire.Type | typeof Accept.Type | typeof Refuse.Type | typeof ExpireStaging.Type

export const Opened = Schema.TaggedStruct("Opened", { review: Review })
export const Changed = Schema.TaggedStruct("Changed", { phase: Phase })
export type Event = typeof Opened.Type | typeof Changed.Type

/** Admitting a review that has not settled: there is no message to admit. */
export class NotSettled extends Schema.TaggedError<NotSettled>()("NotSettled", { id: Schema.String }) {}
/** A command for a review that does not exist. */
export class NoReview extends Schema.TaggedError<NoReview>()("NoReview", {}) {}

const settledOf = (phase: Phase) =>
  Match.valueTags(phase, {
    Staging: () => Option.none<{ readonly outcome: Outcome; readonly settledAt: number }>(),
    Refused: () => Option.none<{ readonly outcome: Outcome; readonly settledAt: number }>(),
    Pending: () => Option.none<{ readonly outcome: Outcome; readonly settledAt: number }>(),
    Settled: (settled) => Option.some(settled),
    Delivered: (delivered) => Option.some(delivered),
    Retired: (retired) => Option.some(retired),
  })

/** Whether the review has ended: a result, a close, an expiry, retired, or its request refused. */
export const terminal = (review: Review) => review.phase._tag === "Refused" || Option.isSome(settledOf(review.phase))

const change = (phase: Phase): ReadonlyArray<Event> => [Changed.make({ phase })]
const none = (): ReadonlyArray<Event> => []

const expiredStaging = (now: number) =>
  change(Phase.cases.Refused.make({ code: "storage", message: "the request stopped before its files were staged; submit it again", refusedAt: now }))

const decideStaging = (review: Review, now: number, whenFresh: () => ReadonlyArray<Event>) => {
  if (review.phase._tag !== "Staging") return none()
  if (now >= stagingDeadlineOf(review)) return expiredStaging(now)
  return whenFresh()
}

const decideSome = (review: Review, command: Command, now: number): Effect.Effect<ReadonlyArray<Event>, NotSettled> =>
  Match.valueTags(command, {
    Open: () => Effect.succeed(none()),
    Accept: () => Effect.succeed(decideStaging(review, now, () => change(Phase.cases.Pending.make({})))),
    ExpireStaging: () => Effect.succeed(decideStaging(review, now, none)),
    Refuse: (refuse) =>
      Effect.succeed(decideStaging(review, now, () => change(Phase.cases.Refused.make({ code: refuse.code, message: refuse.message, refusedAt: now })))),
    Settle: (settle) =>
      Effect.succeed(
        Match.value(review.phase).pipe(
          Match.tag("Pending", () => change(Phase.cases.Settled.make({ outcome: settle.outcome, settledAt: now, delivery: settle.delivery }))),
          Match.orElse(none),
        ),
      ),
    Admit: () =>
      Match.valueTags(review.phase, {
        Staging: () => Effect.fail(new NotSettled({ id: review.id })),
        Refused: () => Effect.fail(new NotSettled({ id: review.id })),
        Pending: () => Effect.fail(new NotSettled({ id: review.id })),
        Settled: (settled) => Effect.succeed(change(Phase.cases.Delivered.make({ outcome: settled.outcome, settledAt: settled.settledAt, delivery: settled.delivery, deliveredAt: now }))),
        Delivered: () => Effect.succeed(none()),
        Retired: () => Effect.succeed(none()),
      }),
    Retire: (retire) =>
      Effect.succeed(
        Match.value(review.phase).pipe(
          Match.tag("Pending", () => change(Phase.cases.Retired.make({ outcome: retire.outcome, settledAt: now, why: retire.why }))),
          Match.tag("Settled", (settled) => change(Phase.cases.Retired.make({ outcome: settled.outcome, settledAt: settled.settledAt, why: retire.why }))),
          Match.orElse(none),
        ),
      ),
  })

/**
 * The review aggregate: `Open` records a new review once (a replay records nothing); `Accept` makes a staging one
 * pending once its files are in place, `Refuse` ends a staging one refused; `Settle` ends a pending one with its outcome
 * and delivery id, and never touches an ended one; `Admit` marks a settled one delivered; `Retire` ends one for good
 * with no delivery.
 */
export const ReviewDecider: Decider<Option.Option<Review>, Command, Event, NotSettled | NoReview> = {
  initial: Option.none(),
  decide: (state, command, now) =>
    Option.match(state, {
      onNone: () =>
        Match.value(command).pipe(
          Match.tag("Open", (open): Effect.Effect<ReadonlyArray<Event>, NoReview> => Effect.succeed([Opened.make({ review: open.review })])),
          Match.orElse(() => Effect.fail(new NoReview())),
        ),
      onSome: (review) => decideSome(review, command, now),
    }),
  evolve: (state, event) =>
    Match.valueTags(event, {
      Opened: (opened) => Option.some(opened.review),
      Changed: (changed) => Option.map(state, (review) => ({ ...review, phase: changed.phase })),
    }),
}

/** Why a revision is refused. */
export const RevisionRefusal = Schema.Literals(["unknown", "forgotten", "foreign", "other-kind", "pending", "not-latest", "unchanged"])
export type RevisionRefusal = typeof RevisionRefusal.Type

export class RevisionRefused extends Schema.TaggedError<RevisionRefused>()("RevisionRefused", { revises: Schema.String, reason: RevisionRefusal }) {}

/** The series and round a new review takes. */
export interface Place {
  readonly series: ReviewId
  readonly round: number
}

/**
 * Where a revision of `prior` goes: the same series, the next round for changed bytes, the same round again for the
 * same bytes after a review that gave no verdict. The prior must be this session's, of this kind, ended, and the newest
 * of its series.
 */
export const revision = (input: {
  readonly prior: Review
  readonly latest: ReviewId
  readonly sessionID: string
  readonly kind: Kind
  readonly digest: string
}): Effect.Effect<Place, RevisionRefused> => {
  const refuse = (reason: RevisionRefusal) => Effect.fail(new RevisionRefused({ revises: input.prior.id, reason }))
  const { prior } = input
  return Match.value(prior).pipe(
    Match.when({ sessionID: (id: string) => id !== input.sessionID }, () => refuse("foreign")),
    Match.when({ kind: (kind: Kind) => kind !== input.kind }, () => refuse("other-kind")),
    Match.when((review) => !terminal(review), () => refuse("pending")),
    Match.when((review) => review.id !== input.latest, () => refuse("not-latest")),
    Match.when({ digest: input.digest }, (review) =>
      Match.value(verdictOf(review)).pipe(
        Match.when(Option.isSome, () => refuse("unchanged")),
        Match.orElse(() => Effect.succeed({ series: review.series, round: review.round })),
      ),
    ),
    Match.orElse((review) => Effect.succeed({ series: review.series, round: review.round + 1 })),
  )
}

/** The verdict a review ended with, when it ended with one. */
export const verdictOf = (review: Review): Option.Option<Verdict> =>
  Option.flatMap(settledOf(review.phase), (settled) =>
    Match.valueTags(settled.outcome, {
      Sent: (sent) => Option.some(sent.verdict),
      Closed: () => Option.none<Verdict>(),
      Unavailable: () => Option.none<Verdict>(),
      Expired: () => Option.none<Verdict>(),
    }),
  )

/** The outcome in the inbox notice's words. */
export const outcomeWords = (outcome: Outcome): string =>
  Match.valueTags(outcome, {
    Sent: (sent) =>
      Match.value(sent.verdict).pipe(
        Match.when("approve", () => "approved"),
        Match.when("approve_with_notes", () => "approved with notes"),
        Match.orElse(() => "changes requested"),
      ),
    Closed: () => "closed without verdict",
    Unavailable: () => "unavailable",
    Expired: () => "expired",
  })

const OUTCOME_KEYS = { Sent: "sent", Closed: "closed", Unavailable: "unavailable", Expired: "expired" } as const

const toolOf = (kind: Kind) => Match.value(kind).pipe(Match.when("plan", () => "leaf_review_plan"), Match.orElse(() => "leaf_review_changes"))

/** What to do after an outcome that is no verdict: never proceed on it. */
const againOf = (review: Review, outcome: Outcome) =>
  Match.valueTags(outcome, {
    Sent: () => "",
    Closed: () => `\n\nThis is not a verdict: do not proceed on it. To ask again, call ${toolOf(review.kind)} with revises: "${review.id}".`,
    Unavailable: (unavailable) =>
      `\n\nNo verdict could come (${unavailable.reason}). This is not a verdict: do not proceed on it. Fix the cause, then call ${toolOf(review.kind)} with revises: "${review.id}".`,
    Expired: () => `\n\nNo verdict came before the review expired. This is not a verdict: do not proceed on it. To ask again, call ${toolOf(review.kind)} with revises: "${review.id}".`,
  })

/** The inbox message a settled review becomes: the same bytes every time it is sent. */
export interface Letter {
  readonly description: string
  readonly text: string
  readonly metadata: {
    readonly kind: "leaf-review"
    readonly reviewId: string
    readonly reviewKind: Kind
    readonly round: number
    readonly outcome: "sent" | "closed" | "unavailable" | "expired"
    readonly verdict?: Verdict
  }
}

export const letterOf = (review: Review, outcome: Outcome): Letter => {
  const words = outcomeWords(outcome)
  const head = `Leaf review ${review.id} · ${words} · ${review.label}, round ${review.round}`
  const body = Match.valueTags(outcome, {
    Sent: (sent) => `\n\n${sent.text}`,
    Closed: () => "",
    Unavailable: () => "",
    Expired: () => "",
  })
  const base = { kind: "leaf-review" as const, reviewId: review.id, reviewKind: review.kind, round: review.round, outcome: OUTCOME_KEYS[outcome._tag] }
  return {
    description: `Leaf review ${review.id} · ${words}`,
    text: `${head}${body}${againOf(review, outcome)}`,
    metadata: Match.valueTags(outcome, {
      Sent: (sent) => ({ ...base, verdict: sent.verdict }),
      Closed: () => base,
      Unavailable: () => base,
      Expired: () => base,
    }),
  }
}
