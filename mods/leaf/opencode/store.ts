// The reviews in the plugin's storage: `review:<id>` holds a review and
// `series:<id>` the newest review of a series, each as `{ rev, value }`, and
// `call:<key>` the record a tool call is known by (the review it made, or its
// tombstone once that review was pruned, or swept), and `mint:<epoch>` the highest count
// handed out in that epoch.
// `layer` reads them through a plain view of the storage, so the tests run it
// over a stand-in; `fromContext` takes the view from the plugin context.
//
// Where it lives, in the fork: `ctx.storage` (packages/plugin/src/effect/storage.ts)
// is the global database's key-value table under a namespace made from the
// plugin id, so the reviews outlive a restart and every location's copy reads
// the same ones. Every write is a `setIf` on the `rev` kept in the value (none:
// only when absent), atomic across connections and server processes, so two
// copies never both settle or both claim a series.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Layer, Option, Schema } from "effect"
import { CallKey, CallRecord, EPOCH_SIZE, Review, ReviewId, SeriesHead } from "../review.ts"
import { ReviewStore, StoreUnreadable } from "../service.ts"

/** The plugin's storage, as the plugin context provides it. */
export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly setIf: (key: string, value: Schema.Json, rev?: number) => Effect.Effect<boolean>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: {
    readonly prefix: string
    readonly after?: string
    readonly limit?: number
  }) => Effect.Effect<{ readonly entries: ReadonlyArray<{ readonly key: string }>; readonly next?: string }>
}

export const REVIEW = "review:"
export const SERIES = "series:"
export const CALL = "call:"
/** `mint:<epoch>`: the highest count handed out in that epoch. */
export const MINT = "mint:"
const PAGE = 200

const Counter = Schema.Struct({ v: Schema.Literal(2), last: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: EPOCH_SIZE })) })
const StoredReview = Schema.Struct({ rev: Schema.Int, value: Review })
const StoredHead = Schema.Struct({ rev: Schema.Int, value: SeriesHead })
const StoredCall = Schema.Struct({ rev: Schema.Int, value: CallRecord })
const StoredCounter = Schema.Struct({ rev: Schema.Int, value: Counter })
const encodeReview = Schema.encodeSync(Review)
const encodeHead = Schema.encodeSync(SeriesHead)
const encodeCall = Schema.encodeSync(CallRecord)
const encodeCounter = Schema.encodeSync(Counter)

const readAs =
  <S extends Schema.Codec<{ readonly rev: number; readonly value: unknown }, unknown>>(storage: Storage, schema: S) =>
  (key: string) =>
    storage.get(key).pipe(
      Effect.flatMap((raw) =>
        Option.match(Option.fromNullishOr(raw), {
          onNone: () => Effect.succeed(Option.none<S["Type"]>()),
          onSome: (found) =>
            Schema.decodeUnknownEffect(schema)(found).pipe(
              Effect.map(Option.some),
              Effect.mapError((error) => new StoreUnreadable({ message: `${key} does not read: ${error.message}` })),
            ),
        }),
      ),
    )

const writeAs = (storage: Storage, key: string, value: Schema.Json, rev: Option.Option<number>) =>
  Option.match(rev, {
    onNone: () => storage.setIf(key, { rev: 1, value }),
    onSome: (read) => storage.setIf(key, { rev: read + 1, value }, read),
  })

export const layer = (storage: Storage) => {
  const review = readAs(storage, StoredReview)
  const head = readAs(storage, StoredHead)
  const call = readAs(storage, StoredCall)
  const counter = readAs(storage, StoredCounter)
  /** Every key under `prefix` that decodes as `schema`, page by page. */
  const idsUnder = <A>(prefix: string, schema: Schema.Codec<A, string>) =>
    Effect.gen(function* () {
      const found: Array<A> = []
      let after = Option.none<string>()
      do {
        const page = yield* storage.scan({ prefix, limit: PAGE, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }) })
        for (const entry of page.entries) Option.map(Schema.decodeUnknownOption(schema)(entry.key.slice(prefix.length)), (id) => found.push(id))
        after = Option.fromNullishOr(page.next)
      } while (Option.isSome(after))
      return found
    })
  return Layer.succeed(
    ReviewStore,
    ReviewStore.of({
      read: (id) => review(`${REVIEW}${id}`),
      write: (value, rev) => writeAs(storage, `${REVIEW}${value.id}`, encodeReview(value), rev),
      head: (series) => head(`${SERIES}${series}`),
      setHead: (series, value, rev) => writeAs(storage, `${SERIES}${series}`, encodeHead(value), rev),
      remove: (id) => storage.remove(`${REVIEW}${id}`),
      ids: idsUnder(REVIEW, ReviewId),
      call: (key) => call(`${CALL}${key}`),
      setCall: (value, rev) => writeAs(storage, `${CALL}${value.key}`, encodeCall(value), rev),
      calls: idsUnder(CALL, CallKey),
      minted: (epoch) => counter(`${MINT}${epoch}`).pipe(Effect.map(Option.map((stored) => ({ rev: stored.rev, value: stored.value.last })))),
      setMinted: (epoch, last, rev) => writeAs(storage, `${MINT}${epoch}`, encodeCounter({ v: 2, last }), rev),
    }),
  )
}

/** The reviews in the plugin context's storage. */
export const fromContext = (ctx: Plugin.Context) => layer(ctx.storage)
