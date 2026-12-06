// Whether an agy worker may run now, and on which login. Every hold latches:
// the start waits for the hold to open and never fails. In order:
// - the Sabbath (and the half hour after it) holds every agy worker, as it
//   holds every subagent;
// - a login a turn found signed out, or out of quota until a time, is passed
//   over, and a host whose agy cannot run (none, or too old) holds every start
//   (what agy said: no usage share is read for it);
// - how many run is the pool's: each agy login admits its width (the pool's
//   `agy usage --json` reading, the tokens kept since and its pace line, over
//   what one start is worth), so a worker goes on the open login with the most
//   room left (its width less the workers running on it), and waits while the
//   pool's fleet answer holds Gemini starts or no login has room;
// - where the pool tracks no agy login (none read there, its Antigravity
//   option off, or no answer) the workers run unpaced, the least busy login
//   first, and the start says so.
// No count is written here: the pool's width is the only bound.
import { Array as Arr, Match, Option, Order, Schema } from "effect"
import { rest, type Place } from "@dotfiles/decider/sabbath"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { SIGN_IN_TICK_MS } from "./logins.ts"

/** A hold whose end is unknown is decided again this long after it was seen. */
export const QUOTA_RECHECK_MS = 15 * 60e3

/** A start held for width looks again this often (a worker that ends wakes it sooner): the pool reads a login every five minutes. */
export const WIDTH_RECHECK_MS = 60_000

/** What holds a start. */
export const Hold = Schema.Literals(["sabbath", "width", "no-login", "sign-in", "quota"])
export type Hold = typeof Hold.Type

/** The decision: run now on a login, or held by `hold` until `until` (none: until a running worker ends or a login opens). */
export const Admission = Schema.TaggedUnion({
  /** `untracked`: the pool tracks no agy login here (why), so the worker runs unpaced. */
  Admitted: { label: Schema.String, untracked: Schema.optionalKey(Schema.String) },
  Held: { hold: Hold, until: Schema.optionalKey(Schema.Finite), reason: Schema.String },
})
export type Admission = typeof Admission.Type

/** One login as a start sees it: its label, the workers running on it, and what a turn found of it. */
export interface Seat {
  readonly label: string
  readonly running: number
  /** A turn found its home with no sign-in. */
  readonly signedOut: boolean
  /** A turn found its quota used up, until then. */
  readonly outUntil: Option.Option<number>
  /** Why agy cannot run on this host (no agy, or one too old for the plugin's flags), as agy last answered: no usage. */
  readonly unavailable: Option.Option<string>
}

/** One login's width as the pool's gate answers it (mods/pool/antigravity/wiring.ts `LoginWidth`). */
export interface Width {
  readonly label: string
  readonly width: number
  readonly text: string
}

/** The pool's answer for an agy start: whether its fleet takes one more Gemini start, its words, and each login's width. */
export interface PoolWidth {
  readonly allowed: boolean
  readonly text: string
  readonly logins: ReadonlyArray<Width>
}

/** Why a worker runs unpaced: the pool's answer named no agy login. */
export const UNTRACKED = "the pool tracks no agy login here"

/** What the decision reads: the time, the logins, the place whose Sabbath holds, and the pool's widths (none: not tracked). */
export interface Situation {
  readonly now: number
  readonly logins: ReadonlyArray<Seat>
  readonly place: Place
  readonly pool: Option.Option<PoolWidth>
}

/** When a held start looks again: the hold's end, or a recheck when it names none; never sooner than a second from `now`. */
export const holdUntil = (decision: { readonly until?: number }, now: number): number =>
  Math.max(Option.getOrElse(Option.fromUndefinedOr(decision.until), () => now + QUOTA_RECHECK_MS), now + 1_000)

/**
 * What a start would get now, asked and not taken (`Workers.quote`): it runs (unpaced, and why, where the pool tracks no
 * agy login), or it is held by `hold`, in its words, until the time a start's own hold would name.
 */
export const Quote = Schema.TaggedUnion({
  Runs: { untracked: Schema.optionalKey(Schema.String) },
  Held: { hold: Hold, reason: Schema.String, until: Schema.Finite },
})
export type Quote = typeof Quote.Type

/** A decision as a quote says it at `now`: no login named (the decision's label is the admitted login's). */
export const quoteOf = (decision: Admission, now: number): Quote =>
  Admission.match(decision, {
    Admitted: ({ untracked }) => Quote.cases.Runs.make(Option.match(Option.fromUndefinedOr(untracked), { onNone: () => ({}), onSome: (why) => ({ untracked: why }) })),
    Held: (held) => Quote.cases.Held.make({ hold: held.hold, reason: held.reason, until: holdUntil(held, now) }),
  })

const held = (hold: Hold, reason: string, until: Option.Option<number>): Admission =>
  Option.match(until, {
    onNone: () => Admission.cases.Held.make({ hold, reason }),
    onSome: (at) => Admission.cases.Held.make({ hold, until: at, reason }),
  })

interface Room {
  readonly label: string
  readonly room: number
}

/** The most room first, then by label. */
const byRoom = Order.combineAll<Room>([Order.flip(Order.mapInput(Order.Number, (seat: Room) => seat.room)), Order.mapInput(Order.String, (seat: Room) => seat.label)])

/** Decide a start in `situation`: the Sabbath first, then what turns found of the logins, then the pool's widths. */
export const admit = (situation: Situation): Admission => {
  const { now } = situation
  const rested = rest(now, situation.place)
  if (rested.on) return held("sabbath", "It is the Sabbath; agent work resumes after it.", Option.some(rested.end))
  const notSetUp = Arr.head(situation.logins.flatMap((seat) => Option.toArray(seat.unavailable)))
  const all = situation.logins.filter((seat) => Option.isNone(seat.unavailable))
  if (all.length === 0 && Option.isSome(notSetUp)) return held("no-login", `agy is not set up on this host: ${notSetUp.value}`, Option.none())
  if (all.length === 0) return held("no-login", "no agy login yet: add one with `bun cmd/pool/signin.ts agy:<label>`.", Option.none())
  const signedIn = all.filter((seat) => !seat.signedOut)
  if (signedIn.length === 0)
    return held("sign-in", `every agy login needs a sign-in (${all.map((seat) => seat.label).join(", ")}): \`bun cmd/pool/signin.ts\`.`, Option.some(now + SIGN_IN_TICK_MS))
  const open = signedIn.filter((seat) => !Option.exists(seat.outUntil, (until) => until > now))
  if (open.length === 0) {
    const until = Math.min(...signedIn.flatMap((seat) => Option.toArray(seat.outUntil)))
    return held("quota", `every signed-in agy login has used its quota; the first refreshes ${formatNotificationTime(until)}.`, Option.some(until))
  }
  return Option.match(situation.pool, {
    onNone: () => {
      const least = Arr.head(Arr.sort(open.map((seat) => ({ label: seat.label, room: -seat.running })), byRoom))
      return Option.match(least, {
        onNone: () => held("no-login", "no agy login is open.", Option.none()),
        onSome: ({ label }) => Admission.cases.Admitted.make({ label, untracked: UNTRACKED }),
      })
    },
    onSome: (pool) => {
      const widthOf = (label: string) => Option.getOrElse(Option.map(Arr.findFirst(pool.logins, (each) => each.label === label), (each) => each.width), () => 0)
      const roomy = Arr.sort(open.map((seat) => ({ label: seat.label, room: widthOf(seat.label) - seat.running })).filter((seat) => seat.room > 0), byRoom)
      const best = Option.filter(Arr.head(roomy), () => pool.allowed)
      if (Option.isSome(best)) return Admission.cases.Admitted.make({ label: best.value.label })
      const running = all.reduce((sum, seat) => sum + seat.running, 0)
      const widths = pool.logins.map((each) => each.text).join("; ")
      const reason = Match.value(pool.allowed).pipe(
        Match.when(true, () => `agy: ${running} running here, as many as the logins admit now (${widths}); this one starts when one ends or a login widens.`),
        Match.orElse(() => `agy: ${pool.text}`),
      )
      return held("width", reason, Option.some(now + WIDTH_RECHECK_MS))
    },
  })
}
