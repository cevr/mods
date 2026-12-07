// What agy offers on this host, read from agy itself (`agy models`, process/cli.ts) over the logins it has, with
// a brief cache: the models tool's provider entry is rebuilt from it, never from a copy in code. A host where agy
// offers nothing says why in one line (not installed, not signed in, no login), so a caller is never told "nothing"
// without the reason.
import { Clock, Context, Effect, Layer, Option, Ref, Semaphore } from "effect"
import { AgyCli, LoginHomes, ModelsRead } from "./service.ts"

/** How long a list is kept before it is read again: agy's list moves when its account or version does, not per call. */
export const OFFERS_KEPT_MS = 300_000
/** How long "agy lists nothing" is kept: a sign-in made after it lasts, so that answer is read again sooner than a list. */
export const NOTHING_KEPT_MS = 30_000

/** What agy offers now: its model ids, or one line of why none is listed. */
export interface Offers {
  readonly models: ReadonlyArray<string>
  /** One line a caller is told instead of a list: agy is not installed, not signed in, or has no login here. */
  readonly why?: string
}

/** What a read that listed none says of why, when it says: one line, or nothing when it listed models. */
const cannotList = (read: ModelsRead): ReadonlyArray<string> => {
  if (read._tag !== "Unavailable") return []
  return [`agy cannot list its models: ${read.why}`]
}

/** One line for the states in which agy lists nothing. */
export const whyOf = (reads: ReadonlyArray<ModelsRead>, logins: number): string => {
  if (logins === 0) return "agy has no login on this host, so it offers no model here"
  if (reads.some((read) => read._tag === "SignedOut")) return "agy is not signed in on this host, so it offers no model here"
  const [why] = reads.flatMap(cannotList)
  return Option.getOrElse(Option.fromUndefinedOr(why), () => "agy lists no model on this host")
}

/** The ids one read lists: none when it listed none. */
const listed = (read: ModelsRead): ReadonlyArray<string> => {
  if (read._tag !== "Listed") return []
  return read.models
}

/** The ids agy lists, once per id, in the order it lists them. */
const union = (reads: ReadonlyArray<ModelsRead>): ReadonlyArray<string> => [...new Set(reads.flatMap(listed))]

/** How long a list is kept: a list for the full keep, "agy lists nothing" only briefly, so a sign-in made after it is seen. */
const keepFor = (offers: Offers, everyMs: number): number => {
  if (offers.models.length > 0) return everyMs
  return Math.min(everyMs, NOTHING_KEPT_MS)
}

/** The host's agy models, read from agy over its logins, cached for `everyMs`. */
export class AgyOffers extends Context.Service<AgyOffers, { readonly offers: Effect.Effect<Offers> }>()("@dotfiles/opencode-acp-agent/AgyOffers") {}

export const layer = (everyMs: number = OFFERS_KEPT_MS) =>
  Layer.effect(
    AgyOffers,
    Effect.gen(function* () {
      const cli = yield* AgyCli
      const homes = yield* LoginHomes
      const kept = yield* Ref.make(Option.none<{ readonly at: number; readonly offers: Offers }>())
      const reading = yield* Semaphore.make(1)
      const read = Effect.gen(function* () {
        const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        if (labels.length === 0) return { models: [], why: whyOf([], 0) } satisfies Offers
        const reads = yield* Effect.forEach(labels, (label) => cli.models(homes.home(label)))
        const models = union(reads)
        if (models.length > 0) return { models } satisfies Offers
        return { models: [], why: whyOf(reads, labels.length) } satisfies Offers
      })
      const fresh = () => {
        const now = Clock.currentTimeMillis
        return Effect.flatMap(now, (at) =>
          Effect.map(Ref.get(kept), (held) =>
            Option.match(held, {
              onNone: () => Option.none<Offers>(),
              onSome: (entry) => Option.liftPredicate(entry.offers, () => at - entry.at < keepFor(entry.offers, everyMs)),
            }),
          ),
        )
      }
      const offers = Effect.gen(function* () {
        const held = yield* fresh()
        if (Option.isSome(held)) return held.value
        return yield* reading.withPermits(1)(
          Effect.gen(function* () {
            const again = yield* fresh()
            if (Option.isSome(again)) return again.value
            const now = yield* Clock.currentTimeMillis
            const value = yield* read
            yield* Ref.set(kept, Option.some({ at: now, offers: value }))
            return value
          }),
        )
      })
      return AgyOffers.of({ offers })
    }),
  )
