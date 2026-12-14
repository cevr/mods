// Whether a keep-warm ping reads the cache the session's newest primary request
// wrote, or would write a new one: the same model, the same lifetime on every
// cache marker (the provider keeps a cache per lifetime: a request asking
// another reads none of it), and the request's prefix unchanged up to its
// last segment. The plugin takes both footprints at the same hook, so they
// compare whichever side of the auth plugin's rewrite it runs on. What a restart keeps of a footprint
// (`KeptFootprint`) is its model, lifetimes and one digest of its segments: the ping is held to the same prefix.
import { Option, Schema } from "effect"
import { firstChange, hash, type Segment } from "./fingerprint.ts"

/** What a request reads from the cache. */
export interface Footprint {
  readonly segments: ReadonlyArray<Segment>
  /** Its cache markers' lifetimes, in order: "" for a marker that names none (the provider's default). */
  readonly lifetimes: ReadonlyArray<string>
  /** `providerID/modelID`. */
  readonly model: string
  /** The lifetime the pool named for it in `model.request`, when it named one. */
  readonly named: Option.Option<string>
}

const MARKER = /"cache_control"\s*:\s*\{([^{}]*)\}/g
const TTL = /"ttl"\s*:\s*"([^"]*)"/

/** The lifetime each cache marker of a request body's JSON text names, in order. */
export const markerLifetimes = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(MARKER)].map((marker) => Option.getOrElse(Option.flatMap(Option.fromNullishOr(TTL.exec(marker[1] ?? "")), (found) => Option.fromNullishOr(found[1])), () => ""))

/** Every marker of the ping names the one lifetime the session's request named. */
const sameLifetimes = (primary: ReadonlyArray<string>, ping: ReadonlyArray<string>): boolean => {
  const ours = new Set(primary)
  return ours.size === 1 && ping.length > 0 && ping.every((lifetime) => ours.has(lifetime))
}

/** The lifetime the pool named, "" for none. */
const namedOf = (footprint: Footprint): string => Option.getOrElse(footprint.named, () => "")

/** Why a ping would not read the session's cached prefix; none when it would. */
export const pingMismatch = (primary: Option.Option<Footprint>, ping: Footprint): Option.Option<string> =>
  Option.match(primary, {
    onNone: () => Option.some("no request of the session was seen"),
    onSome: (seen) => {
      if (seen.model !== ping.model) return Option.some("another model")
      if (namedOf(seen) !== namedOf(ping) || !sameLifetimes(seen.lifetimes, ping.lifetimes)) return Option.some("another cache lifetime")
      return Option.map(Option.fromUndefinedOr(firstChange(seen.segments, ping.segments)), (change) => `a changed prefix at ${change.segment}`)
    },
  })

/** What outlives a restart of a footprint: its model and lifetimes, and its segments as their count and one digest. */
export const KeptFootprint = Schema.Struct({
  model: Schema.String,
  named: Schema.OptionFromOptionalKey(Schema.String),
  lifetimes: Schema.Array(Schema.String),
  segments: Schema.Number,
  digest: Schema.String,
})
export type KeptFootprint = typeof KeptFootprint.Type

const digestOf = (segments: ReadonlyArray<Segment>): string => hash(segments.map((segment) => segment.hash).join("\n"))

/** A footprint as a restart keeps it. */
export const keptOf = (footprint: Footprint): KeptFootprint => ({
  model: footprint.model,
  named: footprint.named,
  lifetimes: footprint.lifetimes,
  segments: footprint.segments.length,
  digest: digestOf(footprint.segments),
})

/** Why a ping would not read the prefix a kept footprint (one from before a restart) read; none when it would. */
export const keptMismatch = (kept: Option.Option<KeptFootprint>, ping: Footprint): Option.Option<string> =>
  Option.match(kept, {
    onNone: () => Option.some("no request of the session was seen"),
    onSome: (seen) => {
      if (seen.model !== ping.model) return Option.some("another model")
      if (Option.getOrElse(seen.named, () => "") !== namedOf(ping) || !sameLifetimes(seen.lifetimes, ping.lifetimes)) return Option.some("another cache lifetime")
      if (ping.segments.length < seen.segments || digestOf(ping.segments.slice(0, seen.segments)) !== seen.digest) return Option.some("a changed prefix")
      return Option.none()
    },
  })
