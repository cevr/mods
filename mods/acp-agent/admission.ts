// Whether an agy worker may run now, and on which login. Every hold latches:
// the start waits for the hold to open and never fails. In order:
// - the Sabbath (and the half hour after it) holds every agy worker, as it
//   holds every subagent;
// - at most CAP workers run at once across every agy login, so the next one
//   waits until one ends;
// - the logins are placed as the pool places a request (logins.ts `place`):
//   sign-in holds, used-up quota until its refresh, then the even weekly pace.
import { Option, Schema } from "effect"
import { rest, type Place } from "@dotfiles/decider/sabbath"
import { type Login, type Pace, place, Placement } from "./logins.ts"

/** At most this many agy workers run at once, across every agy login. */
export const CAP = 16

/** A hold whose end is unknown is decided again this long after it was seen. */
export const QUOTA_RECHECK_MS = 15 * 60e3

/** What holds a start. */
export const Hold = Schema.Literals(["sabbath", "cap", "no-login", "sign-in", "quota", "pace"])
export type Hold = typeof Hold.Type

/** The decision: run now on a login, or held by `hold` until `until` (none: until a running worker ends or a login opens). */
export const Admission = Schema.TaggedUnion({
  /** `unread`: the login's usage is not read (logins.ts `Placed`), so the worker runs unpaced. */
  Admitted: { label: Schema.String, unread: Schema.optionalKey(Schema.String) },
  Held: { hold: Hold, until: Schema.optionalKey(Schema.Finite), reason: Schema.String },
})
export type Admission = typeof Admission.Type

/** What the decision reads: the time, the workers running, the logins as last known, and the place whose Sabbath holds. */
export interface Situation {
  readonly now: number
  readonly running: number
  readonly logins: ReadonlyArray<Login>
  readonly place: Place
  /** The pool's even weekly line. */
  readonly pace: Pace
}

const held = (hold: Hold, reason: string, until: Option.Option<number>): Admission =>
  Option.match(until, {
    onNone: () => Admission.cases.Held.make({ hold, reason }),
    onSome: (at) => Admission.cases.Held.make({ hold, until: at, reason }),
  })

/** Decide a start in `situation`: the Sabbath first, then the cap, then the logins. */
export const admit = (situation: Situation): Admission => {
  const rested = rest(situation.now, situation.place)
  if (rested.on) return held("sabbath", "It is the Sabbath; agent work resumes after it.", Option.some(rested.end))
  if (situation.running >= CAP) return held("cap", `${CAP} agy workers already run; this one starts when one ends.`, Option.none())
  return Placement.match(place(situation.logins, situation.now, situation.pace), {
    Placed: ({ label, unread }) =>
      Admission.cases.Admitted.make({ label, ...Option.match(Option.fromUndefinedOr(unread), { onNone: () => ({}), onSome: (why) => ({ unread: why }) }) }),
    Held: (on) => held(on.hold, on.reason, Option.fromUndefinedOr(on.until)),
  })
}
