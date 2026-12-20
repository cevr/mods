// The staleness sweep: one pass reads this location's recently active root
// sessions' queues, finds the items that look stale (`stale.ts`) against what
// the host says now, and sends a short note to a session whose queue needs a
// look, so its agent checks each item and sets it done, removes it or
// restates it. It never changes a queue. The plugin runs a pass every
// SWEEP_EVERY; a session hears at most one note 52 minutes (GAP_MS, inside the
// hour's cache lifetime), and only when the digest of what it would report
// changed since its last note; one pass sends at most PER_PASS notes.
//
// Over the Sabbath's rest (`@dotfiles/decider/sabbath`, orchestrate's
// sabbath.ts) no staleness note is sent: each session's due note is kept, and
// a minute after the rest ends the newest report for each session goes as one
// coalesced note that wakes it. The owner's answer to an item is not the sweep
// and is never deferred.
import { Array as Arr, Clock, Context, Duration, Effect, FiberMap, Layer, Option, Ref, Semaphore } from "effect"
import { currentPlace, rest } from "@dotfiles/decider/sabbath"
import { acknowledgedOf, digestOf, due, GAP_MS, hashesOf, keyOf, type Linked, noteOf, openOf, type Sent, staleOf } from "./stale.ts"
import { type Lost, QueueHost, QueueStore, type Root } from "./service.ts"

/** How often the plugin sweeps, and how long after it starts the first pass runs. */
export const SWEEP_EVERY = "10 minutes"
export const FIRST_AFTER = "5 minutes"
/** A root session that has not changed in this long is left alone: nobody is reading its queue. */
export const ACTIVE_MS = 24 * 60 * 60_000
/** At most this many notes in one pass, the most recently active sessions first. */
export const PER_PASS = 3
/** How long after the rest's end the quiet sessions' coalesced notes fire. */
export const RELEASE_AFTER_MS = 60_000

/** A note one pass sent. */
export interface Noted {
  readonly sessionID: string
  /** The ids of the items it named as stale. */
  readonly stale: ReadonlyArray<string>
  readonly open: number
  /** Whether it woke the session (it was idle) or waits for its next turn. */
  readonly woke: boolean
}

export class Freshness extends Context.Service<
  Freshness,
  {
    /** One pass: the notes it sent. */
    readonly sweep: Effect.Effect<ReadonlyArray<Noted>>
  }
>()("dotfiles-opencode/queue/Freshness") {}

/** No lost work: orchestrate absent, or nothing to say. */
const NO_LOSS: Lost = { lines: [], keys: [], hashes: new Map() }

/** A note owed a session, kept over the rest until its release. */
interface Deferred {
  readonly text: string
  readonly description: string
  readonly key: string
  readonly digest: string
  readonly wake: boolean
  readonly releaseAt: number
}

/** What a session's queue would be told now. */
interface Report {
  readonly key: string
  readonly digest: string
  readonly text: string
  readonly description: string
  readonly wake: boolean
  readonly stale: ReadonlyArray<string>
  readonly open: number
}

const distinct = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(values)]

export const layer = Layer.effect(
  Freshness,
  Effect.gen(function* () {
    const store = yield* QueueStore
    const host = yield* QueueHost
    /** The last note each session got. */
    const sent = yield* Ref.make(new Map<string, Sent>())
    /** Every wake id each session was seen to have pending: one seen and pending no more has ended. */
    const seen = yield* Ref.make(new Map<string, ReadonlySet<string>>())
    /** The items each session restated after a note named them. */
    const answered = new Map<string, ReadonlySet<string>>()
    /** What each session is owed when the rest ends, by session. */
    const pending = yield* Ref.make(new Map<string, Deferred>())
    /** One release timer per session held over the rest. */
    const timers = yield* FiberMap.make<string>()
    /** One sweep or release at a time. */
    const lock = yield* Semaphore.make(1)

    /** The wake ids each session had pending before and has no more, remembering what is pending now. */
    const endedWakes = (sessionIDs: ReadonlyArray<string>) =>
      host.wakes(sessionIDs).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(new Map<string, ReadonlySet<string>>()),
            onSome: (pendingWakes) =>
              Ref.modify(seen, (before) => {
                const after = new Map(before)
                const ended = new Map<string, ReadonlySet<string>>()
                for (const sessionID of sessionIDs) {
                  const now = new Set(Option.getOrElse(Option.fromNullishOr(pendingWakes.get(sessionID)), Arr.empty))
                  const known = Option.getOrElse(Option.fromNullishOr(before.get(sessionID)), () => new Set<string>())
                  ended.set(sessionID, new Set([...known].filter((id) => !now.has(id))))
                  after.set(sessionID, new Set([...known, ...now]))
                }
                return [ended, after]
              }),
          }),
        ),
      )

    const linkedOf = (sessionIDs: ReadonlyArray<string>) =>
      Effect.forEach(
        sessionIDs,
        (id) => host.linked(id).pipe(Effect.map(Option.match({ onNone: () => [], onSome: (state): ReadonlyArray<readonly [string, Linked]> => [[id, state]] }))),
        { concurrency: 4 },
      ).pipe(Effect.map((found) => new Map(found.flat())))

    /** What the session's queue would be told at `now`, with the facts gathered in this pass. */
    const reportOf = (
      root: Root,
      snapshot: { readonly items: Parameters<typeof staleOf>[0]; readonly touched?: Readonly<Record<string, number>> },
      now: number,
      previous: Option.Option<Sent>,
      questions: Option.Option<ReadonlyMap<string, number>>,
      ended: ReadonlyMap<string, ReadonlySet<string>>,
    ) =>
      Effect.gen(function* () {
        const open = openOf(snapshot.items)
        const sessions = distinct(
          Arr.flatMap(snapshot.items, (item) => Arr.filter(Option.toArray(Option.fromNullishOr(item.session)), () => item.state !== "done")),
        )
        const touched = Option.getOrElse(Option.fromNullishOr(snapshot.touched), () => ({}))
        // Orchestrate's lost work: asked for a note that may go, at most once a tick a session.
        const lost = Option.getOrElse(yield* host.lost(root.id, hashesOf(snapshot.items)), () => NO_LOSS)
        // An item a note named and the agent restated after it stays answered: a commit it names is not asked of again.
        const acknowledged = new Set([...Option.getOrElse(Option.fromNullishOr(answered.get(root.id)), () => new Set<string>()), ...acknowledgedOf(previous, touched)])
        answered.set(root.id, acknowledged)
        const stale = staleOf(snapshot.items, {
          now,
          touched,
          linked: yield* linkedOf(sessions),
          openQuestions: Option.map(questions, (counts) => Option.getOrElse(Option.fromNullishOr(counts.get(root.id)), () => 0)),
          endedWakes: Option.getOrElse(Option.fromNullishOr(ended.get(root.id)), () => new Set<string>()),
          unlanded: lost.hashes,
          acknowledged,
        })
        const key = keyOf(stale, open, lost.keys)
        const reported = new Set(stale.map((each) => each.id))
        const digest = digestOf(stale, open, lost.lines, lost.keys, lost.hashes, snapshot.items.filter((item) => reported.has(item.id)))
        const text = noteOf(stale, open, lost.lines)
        const description = `Queue check: ${stale.length} stale of ${open} open${Arr.match(Arr.filter([lost.keys.length], (count) => count > 0), { onEmpty: () => "", onNonEmpty: ([count]) => `, ${count} not on main` })}`
        return { key, digest, text, description, wake: !root.busy, stale: stale.map((each) => each.id), open } satisfies Report
      })

    /** Send every note whose release has come, the newest report for its session when one is still due, else what was kept. */
    const flushUnlocked = (now: number) =>
      Effect.gen(function* () {
        const kept = yield* Ref.get(pending)
        const dueHeld = [...kept.entries()].filter(([, held]) => held.releaseAt <= now)
        if (dueHeld.length === 0) return
        const roots = yield* host.roots
        for (const [sessionID, held] of dueHeld) {
          let chosen: Deferred = held
          const root = Arr.findFirst(roots, (each) => each.id === sessionID)
          if (Option.isSome(root)) {
            const snapshot = yield* store.read(sessionID).pipe(
              Effect.map(Option.some),
              Effect.orElseSucceed(() => Option.none<Parameters<typeof reportOf>[1]>()),
            )
            if (Option.isSome(snapshot)) {
              const previous = Option.fromNullishOr((yield* Ref.get(sent)).get(sessionID))
              const ended = yield* endedWakes([sessionID])
              const questions = yield* host.questions([sessionID])
              const fresh = yield* reportOf(root.value, snapshot.value, now, previous, questions, ended)
              const before = Option.match(previous, {
                onNone: () => Option.none<string>(),
                onSome: (last) => Option.some(Option.getOrElse(Option.fromNullishOr(last.digest), () => last.key)),
              })
              // A report still different from the last sent one replaces the kept words; a queue that settled meanwhile keeps what woke.
              if (fresh.key !== "" && !Option.contains(before, fresh.digest)) chosen = { ...held, text: fresh.text, description: fresh.description, key: fresh.key, digest: fresh.digest, wake: fresh.wake }
            }
          }
          const reached = yield* host.note(sessionID, chosen.text, chosen.description, chosen.wake, "staleness").pipe(
            Effect.as(true),
            Effect.catchTag("NoteRefused", (refused) =>
              Effect.logWarning("queue: a staleness note did not reach its session", { sessionID: refused.sessionID, message: refused.message }).pipe(Effect.as(false)),
            ),
          )
          if (!reached) continue
          yield* Ref.update(sent, (before) => new Map(before).set(sessionID, { at: now, key: chosen.key, digest: chosen.digest }))
          yield* Ref.update(pending, (before) => {
            const after = new Map(before)
            after.delete(sessionID)
            return after
          })
        }
      })

    const flushNow = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* flushUnlocked(now)
    })

    /** One timer for the session's release, when the kept note's time comes. */
    const armTimer = (sessionID: string, releaseAt: number) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (releaseAt <= now) return
        yield* FiberMap.run(
          timers,
          sessionID,
          Effect.sleep(Duration.millis(releaseAt - now)).pipe(Effect.andThen(lock.withPermits(1)(flushNow))),
          { onlyIfMissing: true },
        ).pipe(Effect.asVoid)
      })

    const pass = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const span = rest(now, currentPlace())
      // The rest is over: anything kept for a release that came goes first.
      if (!span.on) yield* flushUnlocked(now)
      const roots = (yield* host.roots).filter((root) => now - root.updated < ACTIVE_MS)
      const queued = yield* Effect.forEach(roots, (root) =>
        store.read(root.id).pipe(
          Effect.map((snapshot) => [{ root, snapshot }]),
          Effect.orElseSucceed(() => []),
        ),
      ).pipe(Effect.map((all) => all.flat().filter(({ snapshot }) => openOf(snapshot.items) > 0)))
      if (queued.length === 0) return []
      const ids = queued.map(({ root }) => root.id)
      const ended = yield* endedWakes(ids)
      const questions = yield* host.questions(ids)
      const last = yield* Ref.get(sent)
      const held = yield* Ref.get(pending)
      const wanted: Array<{ readonly root: Root; readonly report: Report; readonly noted: Noted }> = []
      for (const { root, snapshot } of queued) {
        if (!span.on && wanted.length >= PER_PASS) break
        const previous = Option.fromNullishOr(last.get(root.id))
        // Within the gap nothing is sent, so nothing is read; outside the rest a session's kept note waits for its release.
        if (Option.exists(previous, (sent) => now - sent.at < GAP_MS)) continue
        if (!span.on && held.has(root.id)) continue
        const report = yield* reportOf(root, snapshot, now, previous, questions, ended)
        if (!due(report.key, previous, now, report.digest)) continue
        if (span.on) {
          const releaseAt = span.end + RELEASE_AFTER_MS
          yield* Ref.update(pending, (before) => new Map(before).set(root.id, { text: report.text, description: report.description, key: report.key, digest: report.digest, wake: report.wake, releaseAt }))
          yield* armTimer(root.id, releaseAt)
          continue
        }
        wanted.push({ root, report, noted: { sessionID: root.id, stale: report.stale, open: report.open, woke: report.wake } })
      }
      if (span.on) return []
      return yield* Effect.forEach(wanted, ({ root, report, noted }) =>
        host.note(root.id, report.text, report.description, report.wake, "staleness").pipe(
          Effect.andThen(Ref.update(sent, (before) => new Map(before).set(root.id, { at: now, key: report.key, digest: report.digest }))),
          Effect.as([noted]),
          Effect.catchTag("NoteRefused", (refused) =>
            Effect.logWarning("queue: a staleness note did not reach its session", { sessionID: refused.sessionID, message: refused.message }).pipe(Effect.as([])),
          ),
        ),
      ).pipe(Effect.map((all) => all.flat()))
    }).pipe(Effect.withSpan("Freshness.sweep"))

    return Freshness.of({ sweep: lock.withPermits(1)(pass) })
  }),
)
