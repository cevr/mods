// Whether an agy worker may run now. Every hold latches: the start waits for
// it to open and never fails. The Sabbath (and the half hour after it) holds
// every agy worker as it holds every subagent; an exhausted quota holds until
// its reset (when agy named none, it is decided again after QUOTA_RECHECK_MS);
// at most CAP workers run at once, so the next waits until one ends.
import { Option, Schema } from "effect"
import { rest, type Place } from "@dotfiles/decider/sabbath"

/** At most this many agy workers run at once, across every agy login. */
export const CAP = 4

/** A quota hold whose reset agy did not name is decided again this long after it was seen. */
export const QUOTA_RECHECK_MS = 15 * 60e3

/** What holds a start. */
export const Hold = Schema.Literals(["sabbath", "quota", "cap"])
export type Hold = typeof Hold.Type

/** The decision: run now, or held by `hold` until `until` (none: until a running worker ends). */
export const Admission = Schema.TaggedUnion({
  Admitted: {},
  Held: { hold: Hold, until: Schema.optionalKey(Schema.Finite), reason: Schema.String },
})
export type Admission = typeof Admission.Type

/** What the decision reads: the time, the workers running, and agy's quota as last seen (out until a time, when it is). */
export interface Situation {
  readonly now: number
  readonly running: number
  readonly quotaUntil: Option.Option<number>
  readonly place: Place
}

const held = (hold: Hold, reason: string, until: Option.Option<number>): Admission =>
  Option.match(until, {
    onNone: () => Admission.cases.Held.make({ hold, reason }),
    onSome: (at) => Admission.cases.Held.make({ hold, until: at, reason }),
  })

/** Decide a start in `situation`: the Sabbath first, then the quota, then the cap. */
export const admit = (situation: Situation): Admission => {
  const rested = rest(situation.now, situation.place)
  if (rested.on) return held("sabbath", "It is the Sabbath; agent work resumes after it.", Option.some(rested.end))
  const out = Option.filter(situation.quotaUntil, (until) => until > situation.now)
  if (Option.isSome(out)) return held("quota", "agy's quota is used up until its reset.", out)
  if (situation.running >= CAP) return held("cap", `${CAP} agy workers already run; this one starts when one ends.`, Option.none())
  return Admission.cases.Admitted.make({})
}
