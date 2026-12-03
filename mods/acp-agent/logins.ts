// agy's logins as the pool knows them: each one is a home of its own, in which
// agy holds its sign-in, and it is known by its label and nothing else. This file
// covers what agy's `/usage` says of a login (its share used and reset time per
// window), whether a login is held, and which login a worker goes out on.
// Placement is done the way the pool places an Anthropic request:
// - a login that needs a sign-in is held (reason sign-in);
// - a window at 100% holds its login until that window's refresh;
// - the weekly window is paced on the pool's even line (working time, with the
//   Sabbath reserve);
// - among the open logins, the one with the most room wins.
// A login whose usage was not read is never held for it: the pool's rule is
// that an unknown window never blocks a start. Pure: no clock, no I/O.
import { Array as Arr, DateTime, Match, Option, Order, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import type { AgyAccount } from "./rpc.ts"

/** A login's label: a folder name the owner chose (lower-case letters, digits and dashes). */
export const LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/

/** Read a login's usage at most this often; an exhausted turn reads it again at once. */
export const READ_EVERY_MS = 5 * 60_000

/** A sign-in hold is looked at again this often, as the pool's sign-in holds are (an appointment, not a retry). */
export const SIGN_IN_RECHECK_MS = 5 * 60_000

/**
 * A worker held for a sign-in looks again this often: a sign-in made with `bun cmd/pool/signin.ts agy:<label>`
 * (another process, which tells the server nothing but leaves its mark in the login's home) is read and used within
 * this tick. The look runs no agy: the login's `/usage` is still read at most every READ_EVERY_MS otherwise.
 */
export const SIGN_IN_TICK_MS = 60_000

/** The windows agy's `/usage` names. */
export const Span = Schema.Literals(["weekly", "5h"])
export type Span = typeof Span.Type

/** One window as `/usage` said it: its group, the share used (0 to 1) and when it refreshes. */
export const Window = Schema.Struct({ group: Schema.String, span: Span, used: Schema.Finite, resetAt: Schema.optionalKey(Schema.Finite) })
export type Window = typeof Window.Type

const Bucket = Schema.Struct({
  window: Schema.String,
  remaining_fraction: Schema.optionalKey(Schema.Finite),
  reset_time: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
})
const UsageAnswer = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({ groups: Schema.Array(Schema.Struct({ name: Schema.String, buckets: Schema.Array(Bucket) })) }),
  }),
})
const decodeUsage = Schema.decodeUnknownOption(Schema.fromJsonString(UsageAnswer))
const decodeSpan = Schema.decodeUnknownOption(Span)

/**
 * The windows in `agy usage --json`'s answer (the same JSON as `agy -p /usage --output-format json`'s). A disabled bucket, one with no share, and a window
 * of another length are left out. None when the answer does not read, or reads but names no window ("not read",
 * never 0%).
 */
export const readUsage = (text: string): Option.Option<ReadonlyArray<Window>> =>
  decodeUsage(text).pipe(
    Option.map((answer) =>
      answer.command.data.groups.flatMap((group) =>
        group.buckets.flatMap((bucket) =>
          Option.toArray(
            Option.zipWith(decodeSpan(bucket.window), Option.filter(Option.fromUndefinedOr(bucket.remaining_fraction), () => bucket.disabled !== true), (span, remaining) => {
              const reset = Option.flatMap(Option.fromUndefinedOr(bucket.reset_time), (at) => Option.map(DateTime.make(at), DateTime.toEpochMillis))
              return Option.match(reset, {
                onNone: (): Window => ({ group: group.name, span, used: 1 - remaining }),
                onSome: (resetAt): Window => ({ group: group.name, span, used: 1 - remaining, resetAt }),
              })
            }),
          ),
        ),
      ),
    ),
    Option.filter((windows) => windows.length > 0),
  )

/** The group a worker's model is metered in: agy workers run Gemini. */
export const pacedGroup = (window: Window) => window.group.startsWith("Gemini")

/** What is known of one login: whether it needs a sign-in, its last reading or why none, a turn's exhaustion, and its running workers. */
export interface Login {
  readonly label: string
  readonly signedOut: boolean
  /** The paced group's windows as last read, and when. */
  readonly reading: Option.Option<{ readonly at: number; readonly windows: ReadonlyArray<Window> }>
  /** Why the last read gave nothing (it then falls back to counted tokens). */
  readonly notRead: Option.Option<string>
  /** A turn found the quota used up, until then. */
  readonly exhaustedUntil: Option.Option<number>
  /** Why agy is not set up on this host, when the last read found it so (no agy, or one too old for its flags). */
  readonly unavailable: Option.Option<string>
  readonly running: number
}

/** One login's week as the pool's even line reads it: its label, the share used, and when it resets. */
export interface Week {
  readonly credentialID: string
  readonly used: number
  readonly resetAt: number
}

/**
 * The pool's even weekly line (working time, with the Sabbath reserve) over the logins' weeks: the labels on or
 * under it, and when one ahead of it is back on it. The pool's own (opencode/pool.ts); a test's in memory/.
 */
export type Pace = (weeks: ReadonlyArray<Week>, now: number) => {
  /** The labels on or under the line, the one furthest under it first. */
  readonly eligible: ReadonlyArray<string>
  readonly retryAt: Option.Option<number>
}

/** A share used, in the pool's words: `23% used of 100%`. */
const used = (share: number) => `${Math.round(share * 100)}% used of 100%`

/** Where a worker goes: a login, or held with why and until when (none: until a login is signed in or freed). */
export const Placement = Schema.TaggedUnion({
  /** `unread`: the login's usage is not read (the reason), so it runs unpaced: no login read fresh has room. */
  Placed: { label: Schema.String, unread: Schema.optionalKey(Schema.String) },
  Held: { hold: Schema.Literals(["no-login", "sign-in", "quota", "pace"]), until: Schema.optionalKey(Schema.Finite), reason: Schema.String },
})
export type Placement = typeof Placement.Type

/** The paced windows of a login's reading that are full, by when each refreshes (now + recheck when it names no time). */
const fullUntil = (login: Login, now: number): Option.Option<number> => {
  const full = Option.match(login.reading, {
    onNone: () => [],
    onSome: (reading) => reading.windows.filter((window) => window.used >= 1).map((window) => Option.getOrElse(Option.fromUndefinedOr(window.resetAt), () => now + SIGN_IN_RECHECK_MS)),
  })
  const until = [...full, ...Option.toArray(login.exhaustedUntil)].filter((at) => at > now)
  return Arr.match(until, { onEmpty: () => Option.none(), onNonEmpty: (all) => Option.some(Math.max(...all)) })
}

/** Whether the login's usage is known now: read, and its last read did not fail since. */
const fresh = (login: Login) => Option.isSome(login.reading) && Option.isNone(login.notRead)

/** The login's weekly window, when one was read with a reset. */
const weekOf = (login: Login): Option.Option<Week> =>
  Option.flatMap(login.reading, (reading) =>
    Arr.findFirst(reading.windows, (window) => window.span === "weekly").pipe(
      Option.flatMap((window) => Option.map(Option.fromUndefinedOr(window.resetAt), (resetAt) => ({ credentialID: login.label, used: window.used, resetAt }))),
    ),
  )

const held = (hold: Extract<Placement, { _tag: "Held" }>["hold"], reason: string, until: Option.Option<number>): Placement =>
  Option.match(until, {
    onNone: () => Placement.cases.Held.make({ hold, reason }),
    onSome: (at) => Placement.cases.Held.make({ hold, until: at, reason }),
  })

/** The login a worker goes out on now, else why every one is held and until when. */
/** The reason a login never read (or whose first read still runs) gives for its usage not being known. */
export const NOT_READ_YET = "not read yet"

/** Why a login's usage is not known now, for one placed on it: none for a login read fresh. */
const unreadOf = (login: Login): { readonly unread?: string } =>
  Option.match(Option.liftPredicate(login, (one) => !fresh(one)), {
    onNone: () => ({}),
    onSome: (one) => ({ unread: Option.getOrElse(one.notRead, () => NOT_READ_YET) }),
  })

export const place = (all: ReadonlyArray<Login>, now: number, pace: Pace): Placement => {
  const logins = all.filter((login) => Option.isNone(login.unavailable))
  const notSetUp = Arr.head(all.flatMap((login) => Option.toArray(login.unavailable)))
  if (logins.length === 0 && Option.isSome(notSetUp)) return held("no-login", `agy is not set up on this host: ${notSetUp.value}`, Option.none())
  if (logins.length === 0) return held("no-login", "no agy login yet: add one with `bun cmd/pool/signin.ts agy:<label>`.", Option.none())
  const signedIn = logins.filter((login) => !login.signedOut)
  if (signedIn.length === 0)
    return held("sign-in", `every agy login needs a sign-in (${logins.map((login) => login.label).join(", ")}): \`bun cmd/pool/signin.ts\`.`, Option.some(now + SIGN_IN_TICK_MS))
  const open = signedIn.filter((login) => Option.isNone(fullUntil(login, now)))
  if (open.length === 0) {
    const until = Math.min(...signedIn.flatMap((login) => Option.toArray(fullUntil(login, now))))
    return held("quota", `every signed-in agy login has used its quota; the first refreshes ${formatNotificationTime(until)}.`, Option.some(until))
  }
  // A login read fresh goes when its week is on or under the even line (or it has no weekly window). One whose usage
  // is not known now (never read, or its last read failed) is never held for it, but goes only when no login read
  // fresh has room: the pace's own logins first, as the pool's even line spends an Anthropic week.
  const read = open.filter(fresh)
  const paced = pace(read.flatMap((login) => Option.toArray(weekOf(login))), now)
  const roomy = read.filter((login) => Option.isNone(weekOf(login)) || paced.eligible.includes(login.label))
  const unknown = open.filter((login) => !fresh(login))
  const eligible = Arr.match(roomy, { onEmpty: () => unknown, onNonEmpty: (some) => some })
  if (eligible.length === 0) {
    const until = Option.getOrElse(paced.retryAt, () => now + SIGN_IN_RECHECK_MS)
    return held("pace", `every open agy login is ahead of its even weekly pace; one is back on it ${formatNotificationTime(until)}.`, Option.some(until))
  }
  // The pace's order (furthest under the line first), a login with no weekly window after those; then the fewest running.
  const rank = (login: Login) => Option.getOrElse(Arr.findFirstIndex(paced.eligible, (label) => label === login.label), () => paced.eligible.length)
  const best = Arr.sort(
    eligible,
    Order.combineAll([Order.mapInput(Order.Number, rank), Order.mapInput(Order.Number, (login: Login) => login.running), Order.mapInput(Order.String, (login: Login) => login.label)]),
  )
  return Option.match(Arr.head(best), {
    onNone: () => held("no-login", "no agy login is open.", Option.none()),
    onSome: (login) => Placement.cases.Placed.make({ label: login.label, ...unreadOf(login) }),
  })
}

const SPAN_NAME: Record<Span, string> = { weekly: "7d", "5h": "5h" }

/** How long ago, in the pool's words. */
const ago = (ms: number) =>
  Match.value(Math.max(0, Math.floor(ms / 60_000))).pipe(
    Match.when((minutes) => minutes < 1, () => "just now"),
    Match.when((minutes) => minutes < 120, (minutes) => `${minutes} min ago`),
    Match.orElse((minutes) => `${Math.floor(minutes / 60)} h ago`),
  )

/** Whether a login's first read has not answered yet: its state (open, held, or host not set up) is not yet known. */
const unread = (login: Login) =>
  !login.signedOut && Option.isNone(login.reading) && Option.isNone(login.notRead) && Option.isNone(login.unavailable)

/** A login's head line: open, reading (until its first read answers), or held and why. */
const headOf = (login: Login, now: number) => {
  if (login.signedOut) return `held: needs a sign-in (bun cmd/pool/signin.ts agy:${login.label})`
  return Option.match(fullUntil(login, now), {
    onNone: () => {
      if (unread(login)) return "reading…"
      return "open"
    },
    onSome: (until) => `held until ${formatNotificationTime(until)}: quota used up`,
  })
}

/**
 * The pool report's rows for the logins, in the Antigravity rows' aligned form: a head line per login, its paced
 * windows (share used out of 100% and refresh time), then when it was read, or "usage not read" and why.
 */
export const reportLines = (all: ReadonlyArray<Login>, now: number): ReadonlyArray<string> => {
  // A host where agy is not set up says so in one line, never a row per login.
  const logins = all.filter((login) => Option.isNone(login.unavailable))
  if (logins.length === 0 && all.length > 0) return [NOT_SET_UP]
  return reportRows(logins, now)
}

/** The line the report gives for agy on a host where it is not set up. */
export const NOT_SET_UP = "agy: not set up"

const reportRows = (logins: ReadonlyArray<Login>, now: number): ReadonlyArray<string> =>
  logins.flatMap((login) => [
    `agy / ${login.label} · ${headOf(login, now)}${Match.value(login.running).pipe(Match.when(0, () => ""), Match.orElse((count) => ` · ${count} running`))}`,
    ...Option.match(login.reading, {
      onNone: () => Option.match(login.notRead, { onNone: () => [], onSome: (why) => [`  usage not read: ${why}`] }),
      onSome: (reading) => [
        ...reading.windows.map(
          (window) =>
            `  ${SPAN_NAME[window.span]} ${used(window.used)} · ${Option.match(Option.fromUndefinedOr(window.resetAt), { onNone: () => "no reset given", onSome: (at) => `reset ${formatNotificationTime(at)}` })}`,
        ),
        `  read ${formatNotificationTime(reading.at)} (${ago(now - reading.at)})${Option.match(login.notRead, { onNone: () => "", onSome: (why) => ` · last read failed: ${why}` })}`,
      ],
    }),
  ])

/** One login as the pool's status answer carries an account (`@dotfiles/opencode-pool/status` AccountStatus), for the /pool panel. */
export type Account = AgyAccount

/** The logins as the pool's status accounts: `agy:<label>`, its hold, and its windows as `5h` and `7d`. */
export const accountsOf = (all: ReadonlyArray<Login>, now: number): ReadonlyArray<Account> => {
  const logins = all.filter((login) => Option.isNone(login.unavailable))
  return accountRows(logins, now)
}

const accountRows = (logins: ReadonlyArray<Login>, now: number): ReadonlyArray<Account> =>
  logins.map((login) => {
    const base = { credentialID: `agy:${login.label}`, load: 0, live: login.running, noRoom: false }
    const reading = Option.map(login.reading, (read) => ({
      at: read.at,
      windows: read.windows.map((window) =>
        Option.match(Option.fromUndefinedOr(window.resetAt), {
          onNone: () => ({ name: SPAN_NAME[window.span], utilization: window.used }),
          onSome: (resetAt) => ({ name: SPAN_NAME[window.span], utilization: window.used, resetAt }),
        }),
      ),
    }))
    const hold = Match.value(login.signedOut).pipe(
      Match.when(true, () => Option.some({ kind: "signin" as const, until: now + SIGN_IN_RECHECK_MS, at: now })),
      Match.orElse(() => Option.map(fullUntil(login, now), (until) => ({ kind: "usage-limit" as const, until, at: now }))),
    )
    return {
      ...base,
      ...Option.match(reading, { onNone: () => ({}), onSome: (read) => ({ reading: read }) }),
      ...Option.match(hold, { onNone: () => ({}), onSome: (on) => ({ hold: on }) }),
    }
  })
