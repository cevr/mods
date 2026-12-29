// The runs' documents and verify batches in memory, for the simulated tests: the RunDocs laws (laws.ts) as the ledger
// adapter keeps them (ledger/run-docs.ts), times from the Effect clock to the whole second, as the ledger records them.
import { Array as Arr, Clock, Effect, Layer, Option } from "effect"
import { inProcess, QueueLock, type QueueLocks } from "../merge-queue.ts"
import { type BatchSeen, type DocKey, LedgerUnavailable, RunDocs } from "../service.ts"
import { acceptedVerdictAt, type DocSeen, newestVerified, ownVerdictsOf, unitDocsOf, verdictsInBatch } from "../tools.ts"

/** What the memory ledger holds: each document's revisions (oldest first), each batch, each run's notes. */
export interface Store {
  readonly docs: Map<string, Array<{ readonly body: string; readonly at: number }>>
  readonly batches: Map<string, BatchSeen>
  readonly notes: Array<{ readonly run: string; readonly line: string }>
  /** Why the ledger does not answer now; none while it does. */
  down: Option.Option<string>
  /** The merge queue's locks: one store is one host's ledger, and a host's locks are its own. */
  readonly locks: QueueLocks
}

export const empty = (): Store => ({ docs: new Map(), batches: new Map(), notes: [], down: Option.none(), locks: inProcess() })

/** A document's key in `Store.docs`: its run, unit (empty for the run's own) and name, joined by a NUL. */
export const keyOf = (key: DocKey): string => [key.run, Option.getOrElse(key.unit, () => ""), key.name].join("\u0000")

/** A document put at `at` (epoch ms), as a test seeds the store. */
export const seed = (store: Store, key: DocKey, body: string, at: number): void => {
  store.docs.set(keyOf(key), [...(store.docs.get(keyOf(key)) ?? []), { body, at }])
}

/** `now` (default: the Effect clock) is the time each write records, to the whole second. */
export const layer = (store: Store = empty(), now: Effect.Effect<number> = Clock.currentTimeMillis) => {
  const second = Effect.map(now, (ms) => Math.floor(ms / 1000) * 1000)
  const up = Effect.suspend(() => Option.match(store.down, { onNone: () => Effect.void, onSome: (reason) => Effect.fail(new LedgerUnavailable({ reason })) }))
  /** A unit's documents in `run` (every run when none), newest revision each. */
  const docsOf = (unit: string, run: Option.Option<string>) =>
    Arr.fromIterable(store.docs.entries()).flatMap(([key, revisions]) => {
      const [docRun = "", docUnit = "", name = ""] = key.split("\u0000")
      const newest = Arr.last(revisions)
      if (docUnit !== unit || Option.isNone(newest) || !Option.getOrElse(Option.map(run, (each) => each === docRun), () => true)) return []
      return [{ run: docRun, doc: { name, body: newest.value.body, at: newest.value.at } satisfies DocSeen }]
    })
  const docs = Layer.succeed(
    RunDocs,
    RunDocs.of({
      put: (key, body) =>
        Effect.andThen(up, second).pipe(
          Effect.map((at) => {
            const revisions = store.docs.get(keyOf(key)) ?? []
            if (Option.exists(Arr.last(revisions), (newest) => newest.body === body)) return
            store.docs.set(keyOf(key), [...revisions, { body, at }])
          }),
        ),
      get: (key) => Effect.andThen(up, Effect.sync(() => Option.map(Arr.last(store.docs.get(keyOf(key)) ?? []), (newest) => newest.body))),
      unit: (run, unit) => Effect.andThen(up, Effect.sync(() => unitDocsOf(run, unit, docsOf(unit, Option.some(run)).map((each) => each.doc)))),
      open: (batch) =>
        Effect.andThen(up, second).pipe(
          Effect.map((at) => {
            // Opened again while undecided it holds what the newest open says; a decided one stays as it was decided.
            if (!Option.exists(Option.fromUndefinedOr(store.batches.get(batch.id)), (held) => Option.isSome(held.verdict))) store.batches.set(batch.id, { ...batch, verdict: Option.none(), findings: Option.none(), at })
            const revisions = store.docs.get(keyOf({ run: batch.run, unit: Option.none(), name: batch.id })) ?? []
            if (!Option.exists(Arr.last(revisions), (newest) => newest.body === batch.text)) store.docs.set(keyOf({ run: batch.run, unit: Option.none(), name: batch.id }), [...revisions, { body: batch.text, at }])
          }),
        ),
      batch: (id) => Effect.andThen(up, Effect.sync(() => Option.fromUndefinedOr(store.batches.get(id)))),
      decide: (decided) =>
        Effect.andThen(up, second).pipe(
          Effect.map((at) => {
            const found = Option.filter(Option.fromUndefinedOr(store.batches.get(decided.id)), (batch) => batch.run === decided.run && Option.isNone(batch.verdict))
            if (Option.isNone(found)) return
            store.batches.set(decided.id, { ...found.value, verdict: Option.some(decided.verdict), findings: Option.some(decided.findings), at })
          }),
        ),
      verified: Effect.andThen(
        up,
        Effect.sync(() =>
          newestVerified(
            Arr.fromIterable(store.batches.values())
              .filter((batch) => Option.isSome(batch.verdict))
              .map((batch) => ({ run: batch.run, batch: batch.id, heads: batch.heads, at: batch.at })),
          ),
        ),
      ),
      verdictAt: (unit, head) =>
        Effect.andThen(
          up,
          Effect.sync(() => {
            const batches = Arr.fromIterable(store.batches.values()).flatMap((batch) => verdictsInBatch({ ...batch }))
            const own = docsOf(unit, Option.none()).flatMap((each) => ownVerdictsOf(each.run, unit, [each.doc]))
            return acceptedVerdictAt([...batches, ...own], unit, head)
          }),
        ),
      batchesOf: (unit) => Effect.andThen(up, Effect.sync(() => [...store.batches.values()].filter((batch) => batch.heads.some((each) => each.unit === unit)))),
      note: (run, line) => Effect.andThen(up, Effect.sync(() => void store.notes.push({ run, line }))),
    }),
  )
  return Layer.merge(docs, Layer.succeed(QueueLock, store.locks))
}
