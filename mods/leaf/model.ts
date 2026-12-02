// The Leaf review handlers. `request` is the tools' one entry: it refuses a
// subagent before reading anything, replays a call it has seen, checks Leaf,
// captures the bytes, records the review (the durable claim) and only then
// stages the spool, and answers with a receipt: an acknowledgment, never a
// verdict. `reconcile` is the plugin's background fiber's one step: it settles
// each pending review from Leaf's result (or the launcher's end, or the
// expiry), mints the message id with the winning write, and delivers each
// settled review's letter under that id until the inbox admits it once.
import { Cause, Clock, Context, Effect, Layer, Match, Option, Result, Schema, SynchronizedRef } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import { fold } from "@dotfiles/decider/decider"
import { outcomeOf } from "./result.ts"
import {
  Accept,
  CallKey,
  CallState,
  type Command as ReviewCommand,
  Epoch,
  EPOCH_SIZE,
  ExpireStaging,
  generationAt,
  identityOf,
  type Kind,
  type Identity,
  LAUNCH_RESULT_MS,
  reviewIdAt,
  letterOf,
  Admit,
  Outcome,
  Phase,
  type Place,
  Refuse,
  RefusalCode,
  Retire,
  Settle,
  STAGING_MS,
  stagingDeadlineOf,
  Review,
  ReviewDecider,
  ReviewId,
  openLatest,
  revision,
  RevisionRefused,
  type RevisionRefusal,
} from "./review.ts"

/** A call's tombstone: what is kept of it once its review was pruned. */
type Pruned = Extract<CallState, { readonly _tag: "Pruned" }>
import { type Captured, type ChangeSource, type Command, type Folder, Launcher, Leaf, ReviewStore, Session, Sources, Spool, type Stored } from "./service.ts"

/** The tool call a request comes from: a retry of it is the same review. */
export interface Call {
  readonly sessionID: string
  readonly messageID: string
  readonly callID: string
}

export type Ask =
  | { readonly kind: "plan"; readonly path: string; readonly revises: Option.Option<string> }
  | { readonly kind: "changes"; readonly source: ChangeSource; readonly revises: Option.Option<string> }

/** The tool's answer: the review exists and opens by the command (U1 opens no pane itself). */
export const Receipt = Schema.Struct({
  status: Schema.Literal("manual"),
  reviewId: Schema.String,
  kind: Schema.Literals(["plan", "changes"]),
  round: Schema.Int,
  expiresAt: Schema.Finite,
  reason: Schema.Literals(["no_rex", "no_safe_anchor", "rex_unavailable"]),
  command: Schema.Struct({ argv: Schema.Array(Schema.String), display: Schema.String }),
})
export type Receipt = typeof Receipt.Type

export { RefusalCode, STAGING_MS } from "./review.ts"

/** A request refused, with a code from the tools' small set and the review id when one was recorded. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  code: RefusalCode,
  message: Schema.String,
  reviewId: Schema.optional(Schema.String),
}) {}

export const SUBAGENT_MESSAGE =
  "Only an orchestrator's root session opens an owner review. Hand your plan or diff to your orchestrator as your work product (its path in your hand-back), and use ask_orchestrator only if a decision is needed."

const REVISION_WORDS = {
  unknown: "no review has that id",
  forgotten: "that review was forgotten after its retention (or its request never finished) and nothing answers for it now; submit without revises for a new review",
  foreign: "that review belongs to another session",
  "other-kind": "that review is of another kind",
  pending: "that review is still open; wait for its verdict",
  "not-latest": "a newer review of that series exists; revise the newest",
  unchanged: "the bytes are unchanged since that verdict; change them for a new round",
} as const

export class LeafReviews extends Context.Service<
  LeafReviews,
  {
    readonly request: (call: Call, ask: Ask) => Effect.Effect<Receipt, Refused>
    /** One pass over the durable obligations, including those with no spool directory. */
    readonly reconcile: Effect.Effect<Pass>
    /** A timer (not an event) fired: recheck time, then probe for peer allocations if otherwise idle. */
    readonly reconcileAfterWait: (last: Pass) => Effect.Effect<Pass>
  }
>()("dotfiles-opencode/leaf/LeafReviews") {}

/**
 * When this copy must run again: the earliest absolute deadline, and whether there is pending I/O to check on its
 * active interval. Another copy's writes and wall clock steps are discovered on the server's bounded backstop.
 */
interface Deadlines {
  readonly poll: boolean
  readonly due: Option.Option<number>
  readonly staging: boolean
}

export interface Pass extends Deadlines {
  readonly seen: ReadonlySet<ReviewId>
}

/** The earlier of two instants, either possibly none. */
const earlier = (a: Option.Option<number>, b: Option.Option<number>): Option.Option<number> =>
  Option.match(a, { onNone: () => b, onSome: (first) => Option.some(Option.match(b, { onNone: () => first, onSome: (second) => Math.min(first, second) })) })

const encoder = new TextEncoder()

/**
 * How long an ended review that is no longer its series' newest is kept: 7 days. A retry of its call replays its
 * answer until then; after, its tombstone answers (README, "What a retry of a call gets").
 */
export const RETAIN_MS = 7 * 24 * 60 * 60 * 1_000
/** How long the newest review of a series is kept after it ended, revisable: 30 days. The series goes with it. */
export const SERIES_RETAIN_MS = 30 * 24 * 60 * 60 * 1_000
/**
 * How long a spool folder no record names is left be after its last change, before the reconciler removes it. The
 * plugin makes a review's and a series' folders only after it recorded the review and took the series' head
 * (`finish`), and must finish within `STAGING_MS` of the record; the launcher and Leaf never make one (they write
 * only into a generation folder already there). So a folder younger than this may still be a request in flight.
 */
export const ORPHAN_GRACE_MS = STAGING_MS

/** How long a pruned review's tombstone keeps its call known: 90 days after the prune. */
export const TOMBSTONE_MS = 90 * 24 * 60 * 60 * 1_000
/** How soon a pass tries again a call's record it could not read, when nothing else is due sooner. */
export const RETRY_MS = 60 * 60 * 1_000

/** When a review ended for good (delivered, retired or refused); none while anything is owed. */
const endedAt = (review: Review): Option.Option<number> =>
  Match.valueTags(review.phase, {
    Staging: () => Option.none<number>(),
    Pending: () => Option.none<number>(),
    Settled: () => Option.none<number>(),
    Refused: (refused) => Option.some(refused.refusedAt),
    Delivered: (delivered) => Option.some(delivered.deliveredAt),
    Retired: (retired) => Option.some(retired.settledAt),
  })

/** The decider's step over a stored record: the record after `command`, or none when nothing changes. */
const step = (review: Review, command: ReviewCommand, now: number) =>
  ReviewDecider.decide(Option.some(review), command, now).pipe(
    Effect.map((events) =>
      Match.value(events.length).pipe(
        Match.when(0, () => Option.none<Review>()),
        Match.orElse(() => fold(ReviewDecider, events, Option.some(review))),
      ),
    ),
  )

const receiptOf = (review: Review, command: Command): Receipt => ({
  status: "manual",
  reviewId: review.id,
  kind: review.kind,
  round: review.round,
  expiresAt: review.expiresAt,
  reason: "no_rex",
  command: { argv: [...command.argv], display: command.display },
})

/** The ask's kind and revises, apart from its source. */
const kindOf = (ask: Ask): Kind => ask.kind

/**
 * A verdict that answers no live request: Leaf's result sits in the live generation's folder, but what is staged there
 * now is not what the review recorded (another generation's descriptor, other bytes, nothing). It is never delivered as
 * the review's answer: the review ends unavailable, saying so, and the result file stays where Leaf wrote it, for
 * diagnosis, until the review's files are pruned. A verdict a window writes for any other generation (one pruned, one a
 * retry superseded) is never read at all: its folder is not the live one.
 */
export class StaleVerdict extends Schema.TaggedError<StaleVerdict>()("StaleVerdict", {
  reviewId: Schema.String,
  generation: Schema.String,
  why: Schema.String,
}) {}

/** `wake` lets the owning worker see the first durable write even if the request is still blocked on I/O. */
export const layerNotifying = (wake: Effect.Effect<void>) => Layer.effect(
  LeafReviews,
  Effect.gen(function* () {
    const store = yield* ReviewStore
    const session = yield* Session
    const spool = yield* Spool
    const sources = yield* Sources
    const leaf = yield* Leaf
    const launcher = yield* Launcher
    const digest = yield* Digest.Digest
    const random = yield* SecureRandom.SecureRandom

    const hex = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes)
    const storage = (message: string) => new Refused({ code: "storage", message })

    /** The call's dedupe key: a retry of the call has it again, and finds the call's record by it, nothing else. */
    const keyOf = (call: Call) =>
      hex(encoder.encode(`${call.sessionID}\u0000${call.messageID}\u0000${call.callID}`)).pipe(
        Effect.map((full) => Schema.decodeUnknownSync(CallKey)(`lc_${full.slice(0, 20)}`)),
      )

    /** A fresh epoch from the host's secure random source. */
    const drawEpoch = random.randomBytes(16).pipe(Effect.map((bytes) => Schema.decodeUnknownSync(Epoch)(Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""))))
    /** This copy's place in its epoch: drawn when it starts, counted in memory, never read back from anywhere. */
    const counted = yield* SynchronizedRef.make<Identity>({ epoch: yield* drawEpoch, count: 0 })

    /**
     * Records that `identity` was handed out (`mint:<epoch>` keeps the highest count): what tells a forgotten id from one
     * never handed out. A lower count than the stored one is already covered; a lost race reads again.
     */
    const note = (identity: Identity): Effect.Effect<void, Refused> =>
      Effect.gen(function* () {
        const kept = yield* store.minted(identity.epoch).pipe(Effect.mapError((error) => storage(error.message)))
        if (Option.exists(kept, (found) => found.value >= identity.count)) return
        if (!(yield* store.setMinted(identity.epoch, identity.count, Option.map(kept, (found) => found.rev)))) return yield* note(identity)
      })

    /**
     * The next identity (review.ts, `Identity`): the next count of this copy's epoch, or the first of a fresh epoch when
     * the count ran out; noted in the store before anyone is given it.
     */
    const nextIdentity: Effect.Effect<Identity, Refused> = SynchronizedRef.updateAndGetEffect(counted, (last) =>
      Match.value(last.count >= EPOCH_SIZE).pipe(
        Match.when(true, () => Effect.map(drawEpoch, (epoch): Identity => ({ epoch, count: 1 }))),
        Match.orElse(() => Effect.succeed({ epoch: last.epoch, count: last.count + 1 })),
      ),
    ).pipe(Effect.tap(note))

    /** A review id never handed out before. */
    const mintReview = Effect.map(nextIdentity, reviewIdAt)
    /** A generation never handed out before: the record pairs it with the digest of what it stages, as the launch descriptor does. */
    const mintGeneration = Effect.map(nextIdentity, generationAt)

    const rootOf = (sessionID: string) =>
      session.origin(sessionID).pipe(
        Effect.mapError((error) => new Refused({ code: "unavailable", message: `cannot tell whether this session is a root: ${error.message}` })),
        Effect.flatMap((found) =>
          Option.match(found, {
            onNone: () => Effect.fail(new Refused({ code: "unavailable", message: "this session is not known to the host" })),
            onSome: (origin) =>
              Option.match(origin.parentID, {
                onNone: () => Effect.succeed(origin.directory),
                onSome: () => Effect.fail(new Refused({ code: "subagent", message: SUBAGENT_MESSAGE })),
              }),
          }),
        ),
      )

    const capture = (directory: string, ask: Ask) =>
      Match.value(ask).pipe(
        Match.when({ kind: "plan" }, (plan) => sources.plan(directory, plan.path)),
        Match.orElse((changes) => sources.changes(directory, changes.source)),
        Effect.mapError((refused) => new Refused({ code: refused.code, message: refused.message })),
      )

    const revisionRefused = (error: RevisionRefused) =>
      new Refused({ code: "conflict", message: `revises ${error.revises}: ${REVISION_WORDS[error.reason]}` })

    /**
     * Why a review id names no kept review: `forgotten` when the store knows it was handed out (its epoch's noted count
     * is at or above its count: pruned after its retention, or a request that never finished), `unknown` otherwise
     * (never handed out, or handed out before the store lost what it knew). Either way it names nothing now: no later
     * review ever has it.
     */
    const gone = (id: ReviewId) =>
      Option.match(identityOf(id), {
        onNone: () => Effect.succeed<RevisionRefusal>("unknown"),
        onSome: (identity) =>
          store.minted(identity.epoch).pipe(
            Effect.mapError((error) => storage(error.message)),
            Effect.map((kept): RevisionRefusal =>
              Match.value(Option.exists(kept, (found) => identity.count <= found.value)).pipe(
                Match.when(true, (): RevisionRefusal => "forgotten"),
                Match.orElse((): RevisionRefusal => "unknown"),
              ),
            ),
          ),
      })

    /** The series and round, and the series head's revision to replace. */
    const placeOf = (
      id: ReviewId,
      kind: Kind,
      sessionID: string,
      bytesDigest: string,
      revises: Option.Option<string>,
    ): Effect.Effect<{ readonly place: Place; readonly headRev: Option.Option<number> }, Refused> =>
      Option.match(revises, {
        onNone: () => Effect.succeed({ place: { series: id, round: 1 }, headRev: Option.none<number>() }),
        onSome: (raw) =>
          Effect.gen(function* () {
            const priorId = yield* Schema.decodeUnknownEffect(ReviewId)(raw).pipe(
              Effect.mapError(() => new Refused({ code: "conflict", message: `revises ${raw}: ${REVISION_WORDS.unknown}` })),
            )
            const prior = yield* store.read(priorId).pipe(Effect.mapError((error) => storage(error.message)))
            const stored = yield* Option.match(prior, {
              onNone: () => Effect.flatMap(gone(priorId), (reason) => Effect.fail(revisionRefused(new RevisionRefused({ revises: raw, reason })))),
              onSome: Effect.succeed,
            })
            // The head is never removed, and is made only by the call that minted the series' id (or closed by its prune), so
            // its revisions only rise: the head read here is compared, by its revision, when the head is moved. None means the
            // series' first request never finished (no receipt named it); closed means the series is being forgotten.
            const head = yield* store.head(stored.value.series).pipe(Effect.mapError((error) => storage(error.message)))
            const open = Option.flatMap(head, (found) => Option.map(openLatest(found.value), (latest) => ({ latest, rev: found.rev })))
            if (Option.isNone(open)) return yield* revisionRefused(new RevisionRefused({ revises: raw, reason: "forgotten" }))
            const place = yield* revision({ prior: stored.value, latest: open.value.latest, sessionID, kind, digest: bytesDigest }).pipe(Effect.mapError(revisionRefused))
            return { place, headRev: Option.some(open.value.rev) }
          }),
      })

    const read = (id: ReviewId) => store.read(id).pipe(Effect.mapError((error) => storage(error.message)))

    /**
     * Whether series `series` itself lives on: its head is kept and names a review that is kept and is of that series. A
     * series id is the id of its first review, minted, so no series made later is ever this one.
     */
    const seriesLives = (series: ReviewId) =>
      Effect.gen(function* () {
        const head = yield* store.head(series)
        const open = Option.flatMap(head, (found) => openLatest(found.value))
        if (Option.isNone(open)) return false
        const latest = yield* store.read(open.value)
        return Option.exists(latest, (found) => found.value.series === series)
      }).pipe(Effect.mapError((error) => storage(error.message)))

    const forgottenRefusal = (tombstone: Pruned) =>
      new Refused({
        code: "conflict",
        message: `review ${tombstone.review} (round ${tombstone.round}) ended and was pruned after its retention, and its series has moved on; revise the newest review of the series`,
        reviewId: tombstone.review,
      })

    /**
     * Moves the staging record `stored` by `command` (Accept or Refuse) with a conditional write; when another writer
     * moved it first (a concurrent retry, the reconciler), the record as that writer left it.
     */
    const conclude = (stored: Stored<Review>, command: ReviewCommand) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const next = yield* step(stored.value, command, now).pipe(Effect.orDie)
        const wrote = yield* Option.match(next, { onNone: () => Effect.succeed(false), onSome: (value) => store.write(value, Option.some(stored.rev)) })
        if (wrote) return Option.getOrElse(next, () => stored.value)
        const found = yield* read(stored.value.id)
        return yield* Option.match(found, { onNone: () => Effect.fail(storage("the review's record vanished")), onSome: (again) => Effect.succeed(again.value) })
      })

    /** Use the deadline even when the background worker has never seen this record. */
    const expireBeforeUse = (stored: Stored<Review>) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => {
          if (now < stagingDeadlineOf(stored.value)) return Effect.succeedNone
          return conclude(stored, ExpireStaging.make({})).pipe(Effect.map(Option.some))
        }),
      )

    /** What a record says to a call that made it: its receipt once accepted, the same refusal once refused. */
    const answerOf = (review: Review): Effect.Effect<Receipt, Refused> =>
      Match.value(review.phase).pipe(
        Match.tag("Refused", (refused) => Effect.fail(new Refused({ code: refused.code, message: refused.message, reviewId: review.id }))),
        Match.tag("Staging", () => Effect.fail(storage("the review is still being staged; call again"))),
        Match.orElse(() => Effect.succeed(receiptOf(review, launcher.manual(review.id, review.generation)))),
      )

    /**
     * Puts the staging review's files in place and accepts it: the series head first (a lost race refuses the review),
     * then the spool, then the conditional move to pending. A failure before the record says refused leaves it staging,
     * so a retry of the call tries again; a refusal that is recorded is replayed.
     */
    const finish = (stored: Stored<Review>, captured: Captured, binary: string, headRev: Option.Option<number>) =>
      Effect.gen(function* () {
        const review = stored.value
        const stale = yield* expireBeforeUse(stored)
        if (Option.isSome(stale)) return yield* answerOf(stale.value)
        const advanced = yield* store.setHead(review.series, { v: 1, latest: review.id }, headRev)
        const head = yield* Match.value(advanced).pipe(
          Match.when(true, () => Effect.succeed(true)),
          // A concurrent retry of the same call may have moved the head to this review already.
          Match.orElse(() => store.head(review.series).pipe(Effect.map((found) => Option.exists(found, (each) => Option.contains(openLatest(each.value), review.id))), Effect.mapError((error) => storage(error.message)))),
        )
        if (!head) return yield* answerOf(yield* conclude(stored, Refuse.make({ code: "conflict", message: "another request for this series came first; revise the newest review" })))
        const late = yield* expireBeforeUse(stored)
        if (Option.isSome(late)) return yield* answerOf(late.value)
        yield* spool
          .stage({
            id: review.id,
            series: review.series,
            kind: review.kind,
            bytes: captured.bytes,
            title: captured.title,
            binary,
            expiresAt: review.expiresAt,
            generation: review.generation,
            digest: review.digest,
          })
          .pipe(Effect.mapError((error) => storage(`the review's files could not be staged: ${error.message}`)))
        return yield* answerOf(yield* conclude(stored, Accept.make({})))
      })

    const readCall = (key: CallKey) => store.call(key).pipe(Effect.mapError((error) => storage(error.message)))

    /**
     * One attempt of call `key`. Its record says what the call is: `Made` names its review (replayed, or finished while
     * still staging); `Pruned` is its tombstone (refused while that series lives on, a new review once it is forgotten
     * too); none is a call never seen, or forgotten with its tombstone. A new review gets ids minted for it alone; its
     * record is written first, then the call's record is moved to it by compare-and-set: a concurrent attempt of the same
     * call that moved it first wins, and this one's record, never staged and named to no one, goes.
     */
    const attempt = (key: CallKey, call: Call, ask: Ask, directory: string): Effect.Effect<Receipt, Refused> =>
      Effect.gen(function* () {
        const known = yield* readCall(key)
        const state = Option.map(known, (found) => found.value.state)
        const made = Option.flatMap(state, (each) =>
          Match.valueTags(each, { Made: (found) => Option.some(found.review), Pruned: () => Option.none<ReviewId>(), Swept: () => Option.none<ReviewId>() }),
        )
        const seen = yield* Option.match(made, {
          onNone: () => Effect.succeedNone,
          onSome: (id) =>
            Effect.flatMap(read(id), (found) =>
              Option.match(found, {
                // A call record moves to its tombstone before its review's record goes: this is a store that lost records.
                onNone: () => Effect.fail(storage(`the call's record names review ${id}, which the store does not keep`)),
                onSome: (stored) => Effect.succeed(Option.some(stored)),
              }),
            ),
        })
        // A call seen before gets what it got, unless it never finished staging: then it is finished now.
        if (Option.isSome(seen)) {
          if (seen.value.value.phase._tag !== "Staging") return yield* answerOf(seen.value.value)
          const stale = yield* expireBeforeUse(seen.value)
          if (Option.isSome(stale)) return yield* answerOf(stale.value)
        }
        const buried = Option.flatMap(state, (each) => Match.valueTags(each, { Made: () => Option.none<Pruned>(), Pruned: (found) => Option.some(found), Swept: () => Option.none<Pruned>() }))
        if (Option.isSome(buried) && (yield* seriesLives(buried.value.series))) return yield* forgottenRefusal(buried.value)

        const binary = yield* leaf.binary.pipe(Effect.mapError((error) => new Refused({ code: "unavailable", message: error.message })))
        const captured = yield* capture(directory, ask)
        const bytesDigest = yield* hex(captured.bytes)
        const kind = kindOf(ask)
        if (Option.isSome(seen)) return yield* resume(seen.value, captured, bytesDigest, binary, ask.revises)

        const id = yield* mintReview
        // A forgotten call's review starts a series of its own: what it once revised is gone, and is not consulted.
        const { place, headRev } = yield* Option.match(buried, {
          onSome: () => Effect.succeed({ place: { series: id, round: 1 }, headRev: Option.none<number>() }),
          onNone: () => placeOf(id, kind, call.sessionID, bytesDigest, ask.revises),
        })
        const generation = yield* mintGeneration
        const now = yield* Clock.currentTimeMillis
        const review: Review = {
          v: 1,
          id,
          call: key,
          sessionID: call.sessionID,
          kind,
          series: place.series,
          round: place.round,
          digest: bytesDigest,
          requestedAt: now,
          expiresAt: now + LAUNCH_RESULT_MS,
          label: captured.label,
          generation,
          phase: Phase.cases.Staging.make({}),
        }
        // The durable claim, before any file and any receipt: the review's record, then the call's record naming it.
        if (!(yield* store.write(review, Option.none()).pipe(Effect.onExit(() => wake)))) return yield* storage("the review could not be recorded")
        const claimed = yield* store.setCall({ v: 1, key, state: CallState.cases.Made.make({ review: id }) }, Option.map(known, (found) => found.rev))
        if (!claimed) {
          yield* store.remove(id)
          return yield* attempt(key, call, ask, directory)
        }
        const mine = yield* read(id)
        return yield* Option.match(mine, {
          onNone: () => Effect.fail(storage("the review could not be recorded")),
          onSome: (stored) => finish(stored, captured, binary, headRev),
        })
      })

    const request = Effect.fn("LeafReviews.request")(function* (call: Call, ask: Ask) {
      const directory = yield* rootOf(call.sessionID)
      return yield* attempt(yield* keyOf(call), call, ask, directory)
    })

    /** A retry of a call whose record exists: replays an answer, or finishes a staging one with the same bytes. */
    const resume = (stored: Stored<Review>, captured: Captured, bytesDigest: string, binary: string, revises: Option.Option<string>): Effect.Effect<Receipt, Refused> =>
      Match.value(stored.value).pipe(
        Match.when((review: Review) => review.phase._tag === "Staging" && review.digest === bytesDigest, (review) =>
          Effect.gen(function* () {
            // The head names this review once an earlier attempt moved it; else the place is taken again, as at first.
            const head = yield* store.head(review.series).pipe(Effect.mapError((error) => storage(error.message)))
            if (Option.exists(head, (found) => Option.contains(openLatest(found.value), review.id))) return yield* finish(stored, captured, binary, Option.map(head, (found) => found.rev))
            // A first round revises nothing, whatever the call said (a forgotten call's new review is one).
            const again = yield* Effect.result(placeOf(review.id, review.kind, review.sessionID, bytesDigest, Option.filter(revises, () => review.round > 1)))
            if (Result.isFailure(again) && again.failure.code === "storage") return yield* again.failure
            if (Result.isFailure(again)) return yield* answerOf(yield* conclude(stored, Refuse.make({ code: again.failure.code, message: again.failure.message })))
            if (again.success.place.series !== review.series || again.success.place.round !== review.round)
              return yield* answerOf(yield* conclude(stored, Refuse.make({ code: "conflict", message: "another request for this series came first; revise the newest review" })))
            return yield* finish(stored, captured, binary, again.success.headRev)
          }),
        ),
        Match.when((review: Review) => review.phase._tag === "Staging", () =>
          conclude(stored, Refuse.make({ code: "conflict", message: "the submission changed between attempts of the same call; submit it again" })).pipe(Effect.flatMap(answerOf)),
        ),
        Match.orElse((review) => answerOf(review)),
      )

    /**
     * Fails with a stale verdict unless what is staged for the review now is what it recorded: the descriptor names its
     * generation and its digest, and the staged bytes hash to that digest.
     */
    const bound = (review: Review) =>
      Effect.gen(function* () {
        const stale = (why: string) => new StaleVerdict({ reviewId: review.id, generation: review.generation, why })
        const staged = yield* spool.snapshot(review.id, review.series, review.kind)
        if (Option.isNone(staged)) return yield* stale("its staged files are gone")
        if (staged.value.generation !== review.generation) return yield* stale(`the staged descriptor names another generation (${staged.value.generation})`)
        const bytesDigest = yield* hex(staged.value.bytes)
        if (staged.value.digest !== review.digest || bytesDigest !== review.digest) return yield* stale("the staged bytes are not the ones the review recorded")
      })

    /** Leaf's result in the review's own generation, as its outcome: a verdict only for the snapshot the review recorded. */
    const boundOutcome = (review: Review, bytes: Uint8Array) => bound(review).pipe(Effect.andThen(outcomeOf(bytes)), Effect.map(Option.some))

    /** What Leaf's result, or the launcher's end, or the clock says of a pending review; none while it is still open. */
    const observe = (review: Review, now: number) =>
      Effect.gen(function* () {
        // Only the review's own generation is read: a window opened on any other has written somewhere else.
        const file = yield* spool.result(review.id, review.generation)
        const read = Match.valueTags(file, {
          Bytes: (bytes) => boundOutcome(review, bytes.bytes),
          Refused: (refused) => Effect.succeed(Option.some(Outcome.cases.Unavailable.make({ reason: refused.reason }))),
          Absent: () => Effect.succeed(Option.none<Outcome>()),
        })
        const found = yield* read
        if (Option.isSome(found)) return found
        const ended = yield* spool.ended(review.id, review.generation)
        if (Option.isSome(ended)) {
          // Leaf may have renamed its result in just before the launcher recorded the end: read it once more.
          const again = yield* spool.result(review.id, review.generation)
          return yield* Match.valueTags(again, {
            Bytes: (bytes) => boundOutcome(review, bytes.bytes),
            Refused: (refused) => Effect.succeed(Option.some(Outcome.cases.Unavailable.make({ reason: refused.reason }))),
            Absent: () => Effect.succeed(Option.some(Outcome.cases.Unavailable.make({ reason: `Leaf ended (exit ${ended.value.code}) with no result` }))),
          })
        }
        if (now >= review.expiresAt) return Option.some(Outcome.cases.Expired.make({}))
        return Option.none<Outcome>()
      })

    const settle = (stored: Stored<Review>, now: number) =>
      Effect.gen(function* () {
        const outcome = yield* observe(stored.value, now).pipe(
          // A stale verdict never answers: the review ends unavailable, and says why.
          Effect.catchTag("StaleVerdict", (stale) =>
            Effect.logWarning("leaf: a verdict for another snapshot was not delivered", { reviewId: stale.reviewId, generation: stale.generation, why: stale.why }).pipe(
              Effect.as(Option.some(Outcome.cases.Unavailable.make({ reason: `the verdict Leaf wrote is not for the bytes this review recorded (${stale.why}); it was not delivered` }))),
            ),
          ),
        )
        if (Option.isNone(outcome)) return
        const delivery = yield* session.newDelivery
        const next = yield* step(stored.value, Settle.make({ outcome: outcome.value, delivery }), now)
        yield* Option.match(next, { onNone: () => Effect.void, onSome: (value) => store.write(value, Option.some(stored.rev)).pipe(Effect.asVoid) })
      })

    const deliver = (stored: Stored<Review>, now: number) =>
      Match.valueTags(stored.value.phase, {
        Settled: (settled) =>
          session.deliver(stored.value.sessionID, settled.delivery, letterOf(stored.value, settled.outcome)).pipe(
            Effect.flatMap(() => step(stored.value, Admit.make({}), now)),
            Effect.catchTag("DeliveryRefused", (refused) =>
              Match.value(refused.fate).pipe(
                // A deleted or archived session never reroutes: the review retires undelivered, saying which.
                Match.when("deleted", (why) => step(stored.value, Retire.make({ outcome: settled.outcome, why }), now)),
                Match.when("archived", (why) => step(stored.value, Retire.make({ outcome: settled.outcome, why }), now)),
                Match.orElse(() => Effect.logWarning("leaf: a review's letter was not admitted; it goes again", { reviewId: stored.value.id, message: refused.message }).pipe(Effect.as(Option.none<Review>()))),
              ),
            ),
            Effect.flatMap((next) => Option.match(next, { onNone: () => Effect.void, onSome: (value) => store.write(value, Option.some(stored.rev)).pipe(Effect.asVoid) })),
          ),
        Staging: () => Effect.void,
        Refused: () => Effect.void,
        Pending: () => Effect.void,
        Delivered: () => Effect.void,
        Retired: () => Effect.void,
      })

    /**
     * Moves the call's record from naming `review` to its tombstone, by compare-and-set. A record that names another
     * review (the call made a new one since), or is this review's tombstone already, or is gone, is left as it is: a
     * review never touches a record that is not its own.
     */
    const entomb = (review: Review, now: number) =>
      Effect.gen(function* () {
        const known = yield* store.call(review.call)
        if (Option.isNone(known)) return
        const state = known.value.value.state
        if (state._tag !== "Made" || state.review !== review.id) return
        const tombstone = CallState.cases.Pruned.make({ review: review.id, series: review.series, round: review.round, prunedAt: now })
        const moved = yield* store.setCall({ v: 1, key: review.call, state: tombstone }, Option.some(known.value.rev))
        if (!moved) return yield* storage("the call's record moved while its review was pruned; the prune is tried again")
      })

    /**
     * Forgets an ended review past its retention, in an order where a crash between any two steps leaves nothing a later
     * call can inherit: the newest review of a series closes it first (so no revision stages into files about to go, and
     * the closed head stays as the series' tombstone); its files, while a retry in between still finds the record and
     * replays it; then its call's record moves to the tombstone; its record last, which the next pass prunes again when a
     * crash left it. An earlier round goes `RETAIN_MS` after its end (it can no longer be revised: only the newest can);
     * the newest of a series stays revisable `SERIES_RETAIN_MS` after its end, then goes with its plan and Leaf's data.
     * Nothing staging, pending or settled is ever pruned. When it is still kept, the instant its prune falls due (at the
     * earliest: an earlier round's, until the pass that reads the head finds it the newest).
     */
    const prune = (review: Review, now: number) =>
      Option.match(endedAt(review), {
        onNone: () => Effect.succeed(Option.none<number>()),
        onSome: (ended) =>
          Effect.gen(function* () {
            // Kept at least `RETAIN_MS` whichever round it is: the series' head is read only once that much passed.
            const least = Math.min(RETAIN_MS, SERIES_RETAIN_MS)
            if (now - ended < least) return Option.some(ended + least)
            const head = yield* store.head(review.series)
            const newest = Option.match(head, { onNone: () => true, onSome: (found) => found.value.latest === review.id })
            const kept = Match.value(newest).pipe(
              Match.when(true, () => SERIES_RETAIN_MS),
              Match.orElse(() => RETAIN_MS),
            )
            if (now - ended < kept) return Option.some(ended + kept)
            // The newest closes its series first, by compare-and-set from the head this pass read (or, for a series whose
            // first request never finished, by creating it closed): a revision that took the head after that read wins,
            // and this review is then an earlier round, pruned on that clock. The closed head is kept for good: it is the
            // series' tombstone, so no later write can make that key anew and restart its revisions.
            if (newest && !Option.exists(head, (found) => found.value.closed === true))
              if (!(yield* store.setHead(review.series, { v: 1, latest: review.id, closed: true }, Option.map(head, (found) => found.rev)))) return Option.some(now)
            yield* spool.discard(review.id, Option.filter(Option.some(review.series), () => newest))
            yield* entomb(review, now)
            yield* store.remove(review.id)
            return Option.none<number>()
          }),
      })

    /**
     * Forgets the tombstones `TOMBSTONE_MS` past their prune: those calls are unknown from then on. Each goes by one
     * compare-and-set from the revision this pass read it at, to `Swept`, which names nothing: the check (this record,
     * this tombstone, still expired) and the forgetting are one write, so a record a retry re-pointed or another pass
     * moved after this one read it is left as it is. The instant the next tombstone left falls due.
     */
    const sweep = (now: number) =>
      Effect.gen(function* () {
        const keys = yield* store.calls
        const dues = yield* Effect.forEach(keys, (key) =>
          store.call(key).pipe(
            Effect.flatMap((found) => {
              const pruned = Option.flatMap(found, (each) => Option.map(Option.liftPredicate(each.value.state, (state) => state._tag === "Pruned"), (state) => ({ rev: each.rev, at: state.prunedAt + TOMBSTONE_MS })))
              return Option.match(Option.filter(pruned, (each) => now >= each.at), {
                onNone: () => Effect.succeed(Option.map(pruned, (each) => each.at)),
                onSome: (expired) => store.setCall({ v: 1, key, state: CallState.cases.Swept.make({}) }, Option.some(expired.rev)).pipe(
                  Effect.map((wrote) => Option.liftPredicate(now + RETRY_MS, () => !wrote)),
                ),
              })
            }),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
              return Effect.logWarning("leaf: a call's record could not be read; it is tried again", { key, cause }).pipe(Effect.as(Option.some(now + RETRY_MS)))
            }),
          ),
        )
        return dues.reduce(earlier, Option.none<number>())
      })

    /**
     * Whether no record names a spool folder: a review's when its record is gone; a series' when it has no head, or a
     * closed head whose newest review is gone too (a prune removes the files before the record, so a folder the prune
     * still owes is never one).
     */
    const orphaned = (each: Folder) =>
      Match.value(each.kind).pipe(
        Match.when("review", () => store.read(each.id).pipe(Effect.map(Option.isNone))),
        Match.orElse(() =>
          store.head(each.id).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeed(true),
                onSome: (head) =>
                  Option.match(openLatest(head.value), {
                    onSome: () => Effect.succeed(false),
                    onNone: () => store.read(head.value.latest).pipe(Effect.map(Option.isNone)),
                  }),
              }),
            ),
          ),
        ),
      )

    /**
     * Removes the spool folders no record names once `ORPHAN_GRACE_MS` passed since their last change, each reported once,
     * as it goes: the spool holds nothing its records do not. When a younger one is waiting, the instant it falls due.
     */
    const clear = (now: number) =>
      spool.folders.pipe(
        Effect.flatMap((all) =>
          Effect.forEach(
            all,
            (each) =>
              orphaned(each).pipe(
                Effect.flatMap((orphan) => {
                  const due = each.modifiedAt + ORPHAN_GRACE_MS
                  if (!orphan) return Effect.succeed(Option.none<number>())
                  if (now < due) return Effect.succeed(Option.some(due))
                  // Another location's pass may forget it at the same moment: only the pass that removed it reports it.
                  return spool.forget(each).pipe(
                    Effect.tap((removed) =>
                      Effect.when(Effect.logWarning("leaf: removed a spool folder no record names").pipe(Effect.annotateLogs({ kind: each.kind, id: each.id })), Effect.succeed(removed)),
                    ),
                    Effect.as(Option.none<number>()),
                  )
                }),
              ),
            { concurrency: 1 },
          ),
        ),
        Effect.map((dues) => dues.reduce(earlier, Option.none<number>())),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          return Effect.logWarning("leaf: the spool's folders could not be cleared; they are tried again", { cause }).pipe(Effect.as(Option.some(now + RETRY_MS)))
        }),
      )

    const idle: Deadlines = { poll: false, due: Option.none(), staging: false }
    const retry: Deadlines = { ...idle, poll: true }
    const schedule = (review: Review, now: number) => {
      const pruneDue = () => prune(review, now).pipe(Effect.map((due) => ({ ...idle, due })))
      return Match.valueTags(review.phase, {
        Staging: () => Effect.succeed({ ...idle, due: Option.some(stagingDeadlineOf(review)), staging: true }),
        Pending: () => Effect.succeed({ ...retry, due: Option.some(review.expiresAt) }),
        Settled: () => Effect.succeed(retry),
        Refused: pruneDue,
        Delivered: pruneDue,
        Retired: pruneDue,
      })
    }

    /** One review's step, with the next due time taken from the remaining durable phase, never from spool presence. */
    const advance = (id: ReviewId) =>
      Effect.gen(function* () {
        const before = yield* store.read(id)
        if (Option.isNone(before)) return idle
        const now = yield* Clock.currentTimeMillis
        const review = before.value.value
        if (review.phase._tag === "Staging") {
          if (now < stagingDeadlineOf(review)) return yield* schedule(review, now)
          const after = yield* conclude(before.value, ExpireStaging.make({}))
          // A refused CAS (or a wall adjustment) can leave it staging: retry at the interval, not in a hot loop.
          if (after.phase._tag === "Staging") return retry
          return yield* schedule(after, now)
        }
        if (review.phase._tag !== "Pending" && review.phase._tag !== "Settled") return yield* schedule(review, now)
        if (review.phase._tag === "Pending") yield* settle(before.value, now)
        const after = yield* Match.value(review.phase._tag).pipe(
          Match.when("Settled", () => Effect.succeed(before)),
          Match.orElse(() => store.read(id)),
        )
        if (Option.isNone(after)) return idle
        // A failed settlement CAS leaves Pending, including when its deadline has already passed.
        if (after.value.value.phase._tag === "Pending" && now >= after.value.value.expiresAt) return retry
        if (after.value.value.phase._tag !== "Settled") return yield* schedule(after.value.value, now)
        yield* deliver(after.value, now)
        const last = yield* store.read(id)
        return yield* Option.match(last, { onNone: () => Effect.succeed(idle), onSome: (row) => schedule(row.value, now) })
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          return Effect.logWarning("leaf: a review could not be reconciled; it is tried again", { reviewId: id, cause }).pipe(Effect.as(retry))
        }),
      )

    const keepTrying = { ...retry, seen: new Set<ReviewId>() }
    const onScanFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
      return Effect.logWarning("leaf: reconciliation could not read the store; it is tried again", { cause }).pipe(Effect.as(keepTrying))
    }
    const pass = (ids: ReadonlyArray<ReviewId>) =>
      Effect.gen(function* () {
        const each = yield* Effect.forEach(ids, advance, { concurrency: 1 })
        const now = yield* Clock.currentTimeMillis
        const swept = yield* sweep(now)
        const cleared = yield* clear(now)
        return { staging: each.some((one) => one.staging), seen: new Set(ids), poll: each.some((one) => one.poll), due: each.map((one) => one.due).reduce(earlier, earlier(swept, cleared)) }
      })
    const reconcile = store.ids.pipe(
      Effect.flatMap(pass),
      Effect.catchCause(onScanFailure),
      Effect.withSpan("LeafReviews.reconcile"),
    )

    const reconcileAfterWait = Effect.fn("LeafReviews.reconcileAfterWait")(function* (last: Pass) {
      const now = yield* Clock.currentTimeMillis
      if (last.poll || last.staging || Option.exists(last.due, (due) => due <= now)) return yield* reconcile
      // Only a new review can create a new staging/pending obligation, or move an old review's series head.
      // Removed rows can add a sweep obligation. In an idle pass unchanged keys mean no new work:
      // there are no known nonterminal rows. Never scan/decode call tombstones or ended reviews on an idle probe.
      const ids = yield* store.ids
      if (ids.length !== last.seen.size || ids.some((id) => !last.seen.has(id))) return yield* pass(ids)
      return last
    }, Effect.catchCause(onScanFailure))

    return LeafReviews.of({ request, reconcile, reconcileAfterWait })
  }),
)

export const layer = layerNotifying(Effect.void)

/** A POSIX shell word for `word`: quoted unless it is plainly safe. */
export const shellWord = (word: string): string =>
  Match.value(/^[A-Za-z0-9_./:=@%+-]+$/.test(word)).pipe(
    Match.when(true, () => word),
    Match.orElse(() => `'${word.replaceAll("'", `'\\''`)}'`),
  )

/** The command a person runs, with its display line. */
export const commandOf = (argv: ReadonlyArray<string>): Command => ({ argv, display: argv.map(shellWord).join(" ") })

/** The receipt in words, for the tool's content. */
export const receiptText = (receipt: Receipt): string =>
  [
    `Leaf review ${receipt.reviewId} (${receipt.kind}, round ${receipt.round}) is recorded. This is an acknowledgment, not a verdict.`,
    `No Rex pane opens for it here: ask the owner to run this in a terminal on this host: ${receipt.command.display}`,
    "The verdict arrives later in this session as a message. Continue unrelated work or end your turn; do not wait or poll.",
  ].join("\n")
