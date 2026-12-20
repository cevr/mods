// Whether an agy worker may run now, and on which login. Every hold latches:
// the start waits for the hold to open and never fails. In order:
// - the Sabbath (and the 15-minute margins around it) holds every agy worker, as it
//   holds every subagent;
// - a login a turn found signed out, or out of quota until a time, is passed
//   over, and a host whose agy cannot run (none, or too old) holds every start
//   (what agy said: no usage share is read for it);
// - which login, and whether at all, is the pool's one rule for every provider:
//   its shared pace (each login's Gemini 5-hour window at the pool's hold line,
//   its week at the even line, a model the login refused held there alone) and
//   its shared placement order (the login with the fewest conversations kept on
//   it first, so none starves while usable), asked through `Law` (service.ts
//   `PoolLaw`, the pool's own over opencode/law.ts `agyLaw`). Every
//   login held, the start waits until the EARLIEST opening and looks again
//   then. Each agy login also admits its width (the pool's `agy usage --json`
//   reading, the tokens kept since and its pace line, over what one start is
//   worth): a login with no room left (its width less the workers running on
//   it) takes none, and the start waits while the pool's fleet answer holds
//   Gemini starts or no login has room;
// - logins listed and none read yet (a server just restarted): the start runs
//   unpaced, and says the usage is not read yet;
// - where the pool tracks no agy login (none read there, its Antigravity
//   option off, or no answer) the workers run unpaced, the least busy login
//   first, and the start says so.
// No count is written here: the pool's width is the only bound.
import { Array as Arr, Option, Order, Schema } from "effect"
import { currentPlace, rest, type Place } from "@dotfiles/decider/sabbath"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { READ_EVERY_MS, SIGN_IN_TICK_MS } from "./logins.ts"

/** A hold whose end is unknown is decided again this long after it was seen. */
export const QUOTA_RECHECK_MS = 15 * 60e3

/** A start held for width looks again when the pool reads a login again (a worker that ends wakes it sooner). */
export const WIDTH_RECHECK_MS = READ_EVERY_MS

/** What holds a start. */
export const Hold = Schema.Literals(["sabbath", "width", "no-login", "sign-in", "quota"])
export type Hold = typeof Hold.Type

/** The decision: run now on a login, or held by `hold` until `until` (none: until a running worker ends or a login opens). */
export const Admission = Schema.TaggedUnion({
  /** `untracked`: the pool tracks no agy login here (why), so the worker runs unpaced. */
  /** `forced`: its orchestrator forced it, in the pool's words of what the force moved. */
  Admitted: { label: Schema.String, untracked: Schema.optionalKey(Schema.String), forced: Schema.optionalKey(Schema.String) },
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
  /** The children whose agy conversation is kept on it (none told: its running workers): what placement spreads. */
  readonly live?: number
  /** The models a turn found it refuses (a 403 `permission_error`), each until the pool forgets the refusal. */
  readonly refused?: ReadonlyMap<string, number>
}

/**
 * One login as the pool's shared pace reads an account: the pool's own record, which only the pool's law reads (`Law`);
 * this side carries it from the gate's answer to the law and reads its id alone.
 */
export interface PoolAccount {
  readonly credentialID: string
}

/** One open login as the pool's law places a start on it. */
export interface LawLogin {
  readonly label: string
  /** The conversations kept on it: what placement spreads. */
  readonly live: number
  /** Its width less the workers running on it. */
  readonly room: number
  /** The models it refused, each until the refusal ends (none ended yet). */
  readonly refused: ReadonlyArray<readonly [model: string, until: number]>
  /** It as the pool's pace reads it: none when the gate's answer carries no reading of it. */
  readonly account: Option.Option<PoolAccount>
}

/**
 * The pool's law for one start: none read yet (`Unread`); every login held by the pace, its words (no login named)
 * and the earliest opening (`Held`); or the logins the pace admits that do not refuse the model (`candidates`) and,
 * of those with room, the pool's placement order (`order`).
 */
export const Placed = Schema.TaggedUnion({
  Unread: {},
  Held: { reason: Schema.String, retryAt: Schema.Finite },
  Ranked: { candidates: Schema.Array(Schema.String), order: Schema.Array(Schema.String) },
})
export type Placed = typeof Placed.Type

/** What the law reads: the time, the model asked (none: any), the open logins, and every login's label (to scrub its words). */
export interface LawInput {
  readonly now: number
  readonly model: Option.Option<string>
  readonly logins: ReadonlyArray<LawLogin>
  readonly labels: ReadonlyArray<string>
  /** Its orchestrator forced the start: the week's even line does not hold it (pace.ts `liftEvenLine`); every other hold does. */
  readonly forced: boolean
}

/** The pool's one pace and placement, as an agy start asks it (service.ts `PoolLaw`). */
export type Law = (input: LawInput) => Placed

/** One login's width as the pool's gate answers it (mods/pool/antigravity/wiring.ts `LoginWidth`). */
export interface Width {
  readonly label: string
  readonly width: number
  readonly text: string
  /** The login as the pool's shared pace reads an account (@dotfiles/opencode-pool/antigravity/logins `accountOf`). */
  readonly account?: PoolAccount
}

/** The pool's answer for an agy start: whether its fleet takes one more Gemini start, its words, and each login's width. */
export interface PoolWidth {
  readonly allowed: boolean
  readonly text: string
  readonly logins: ReadonlyArray<Width>
  /** When a fleet answer that holds Gemini starts opens, as the pool's gate says it. */
  readonly retryAt?: number
  /** The start's orchestrator forced it: the gate's words of what the force moved (its `logins` are then a forced start's widths). */
  readonly forced?: string
}

/** Why a worker runs unpaced: the pool's answer named no agy login. */
export const UNTRACKED = "the pool tracks no agy login here"

/** Why a worker runs unpaced: the pool lists the logins and has read the usage of none yet (a server just restarted). */
export const UNREAD = "agy usage not read yet since the pool started: this start runs unpaced, the next ones on the first reading"

/** What the decision reads: the time, the logins, the place whose Sabbath holds, and the pool's widths (none: not tracked). */
export interface Situation {
  readonly now: number
  readonly logins: ReadonlyArray<Seat>
  readonly place?: Place
  readonly pool: Option.Option<PoolWidth>
  /** The model the start asks for, when it names one: a login that refused it is passed over for it alone. */
  readonly model?: string
  /** The pool's pace and placement, which a tracked start is placed by. */
  readonly law: Law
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
  const rested = rest(now, situation.place ?? currentPlace())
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
      if (!pool.allowed) return held("width", `agy: ${pool.text}`, Option.orElse(Option.fromUndefinedOr(pool.retryAt), () => Option.some(now + WIDTH_RECHECK_MS)))
      const widthOf = (label: string) => Arr.findFirst(pool.logins, (each) => each.label === label)
      const room = (seat: Seat) => Option.getOrElse(Option.map(widthOf(seat.label), (each) => each.width), () => 0) - seat.running
      const live = (seat: Seat) => Option.getOrElse(Option.fromUndefinedOr(seat.live), () => seat.running)
      const refusals = (seat: Seat) => [...Option.getOrElse(Option.fromUndefinedOr(seat.refused), (): ReadonlyMap<string, number> => new Map())].filter(([, until]) => until > now)
      const placed = situation.law({
        now,
        model: Option.fromUndefinedOr(situation.model),
        forced: Option.isSome(Option.fromUndefinedOr(pool.forced)),
        labels: situation.logins.map((seat) => seat.label),
        logins: open.map((seat) => ({
          label: seat.label, live: live(seat), room: room(seat), refused: refusals(seat),
          account: Option.flatMap(widthOf(seat.label), (each) => Option.fromUndefinedOr(each.account)),
        })),
      })
      return Placed.match(placed, {
        // Listed and none read yet: a server just restarted. The start runs unpaced, the least busy login first, and says so.
        Unread: () => Option.match(Arr.head(Arr.sort(open.map((seat) => ({ label: seat.label, room: -seat.running })), byRoom)), {
          onNone: () => held("no-login", "no agy login is open.", Option.none()),
          onSome: ({ label }) => Admission.cases.Admitted.make({ label, untracked: UNREAD }),
        }),
        // The pool's one pace, the same a pooled provider's request is admitted by (Pool.place's admission).
        Held: ({ reason, retryAt }) => held("quota", reason, Option.some(retryAt)),
        Ranked: ({ candidates, order }) => {
          if (candidates.length === 0) {
            const opens = open.flatMap((seat) => refusals(seat).filter(([model]) => model === situation.model).map(([, until]) => until))
            const model = Option.getOrElse(Option.fromUndefinedOr(situation.model), () => "the model")
            return held("quota", `every open agy login refused ${model}; the first takes it again ${formatNotificationTime(Math.min(...opens))}.`, Option.some(Math.min(...opens)))
          }
          // The pool's one placement order over the logins with room: the fewest conversations kept first.
          return Option.match(Arr.head(order), {
            onSome: (label) => Admission.cases.Admitted.make({ label, ...Option.match(Option.fromUndefinedOr(pool.forced), { onNone: () => ({}), onSome: (forced) => ({ forced }) }) }),
            onNone: () => {
              const running = all.reduce((sum, seat) => sum + seat.running, 0)
              const widths = pool.logins.map((each) => each.text).join("; ")
              return held("width", `agy: ${running} running here, as many as the logins admit now (${widths}); this one starts when one ends or a login widens.`, Option.some(now + WIDTH_RECHECK_MS))
            },
          })
        },
      })
    },
  })
}
