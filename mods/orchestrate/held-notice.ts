// The held notice: a session is told when a subagent it started is held by its provider past a short bound
// (`HELD_NOTICE.afterMs`), so it can wait or start the work on another provider. Pure: what the host's events say of
// each child (its hold opening, moving, released, the child running again or ending) folds into `State`; `decide`
// says, at a time, which notices go now and when to decide again.
// - One notice per hold: a hold that re-latches, moves its until-time or changes its words is the same hold; only a
//   child that ran again (a step's output, its turn's end) and is held again makes a new one.
// - At most one notice per parent a window (`HELD_NOTICE.windowMs`): holds that pass the bound while the window is
//   closed are gathered into the next notice, sent when it opens; a hold that ended by then is not mentioned.
// - The Sabbath's rest holds every agent and is no provider's hold a parent could route around: no notice over it;
//   a hold still standing when the rest ends is decided again then.
// - The notice is facts for a decision: the child, the provider and model it is held on, the holder's reason without
//   any login label, address or account id (`withoutLogins`), until when, and the parent's two choices.
import { Array as Arr, DateTime, Match, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"

/** The one place the notice's timing lives: a hold says nothing before `afterMs`; a parent hears at most one notice a `windowMs`. */
export const HELD_NOTICE = { afterMs: 60_000, windowMs: 60_000 } as const
export interface Timing {
  readonly afterMs: number
  readonly windowMs: number
}

/** The provider and model a child's step is held on, as the host's step names it. */
export const Route = Schema.Struct({ provider: Schema.String, model: Schema.String })
export type Route = typeof Route.Type

/** One child's hold, from its first sight until it runs again or ends. */
export interface Hold {
  readonly child: string
  readonly parent: string
  readonly description: string
  /** When the hold was first seen: the bound counts from here. */
  readonly openedAt: number
  /** The holder's newest words for it. */
  readonly reason: string
  /** When the holder says it ends; none when it names no time. */
  readonly until: Option.Option<number>
  readonly route: Option.Option<Route>
  /** The holder let it go (the host started the step's next attempt, or the plugin running the child marked it over). */
  readonly released: boolean
  /** A notice told of it already. */
  readonly noticed: boolean
}

export interface State {
  readonly holds: ReadonlyMap<string, Hold>
  /** Each child's newest step's route, for the hold that follows it. */
  readonly routes: ReadonlyMap<string, Route>
  /** When each parent was last sent a notice. */
  readonly sent: ReadonlyMap<string, number>
}

export const empty: State = { holds: new Map(), routes: new Map(), sent: new Map() }

/** What the host's events tell of a child. */
export const Fact = Schema.TaggedUnion({
  Stepped: { child: Schema.String, route: Route },
  Held: {
    child: Schema.String,
    parent: Schema.String,
    description: Schema.String,
    at: Schema.Finite,
    reason: Schema.String,
    until: Schema.optionalKey(Schema.Finite),
    /** A notice told of this hold before this copy started (its plugin's storage). */
    noticed: Schema.Boolean,
    /** What the child runs on, when its session says so over the host's stand-in model (an external agent's). */
    route: Schema.optionalKey(Route),
  },
  Released: { child: Schema.String },
  /** The child ran again (its step's output) or ended: its hold, if any, is over. */
  Ran: { child: Schema.String },
  /** A notice went to `parent` at `at`, telling of `children`' holds (or one did before this copy started). */
  Sent: { parent: Schema.String, at: Schema.Finite, children: Schema.Array(Schema.String) },
})
export type Fact = typeof Fact.Type

const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> => new Map(map).set(key, value)
const without = <K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  const next = new Map(map)
  next.delete(key)
  return next
}
const holdOf = (state: State, child: string) => Option.fromUndefinedOr(state.holds.get(child))
const changed = (holds: ReadonlyMap<string, Hold>, child: string, change: (hold: Hold) => Hold): ReadonlyMap<string, Hold> =>
  Option.match(Option.fromUndefinedOr(holds.get(child)), { onNone: () => holds, onSome: (hold) => withEntry(holds, child, change(hold)) })

const held = (state: State, fact: typeof Fact.cases.Held.Type): State => {
  const route = Option.orElse(Option.fromUndefinedOr(fact.route), () => Option.fromUndefinedOr(state.routes.get(fact.child)))
  const until = Option.fromUndefinedOr(fact.until)
  const hold = Option.match(holdOf(state, fact.child), {
    // The same hold, re-latched: its words, time and route move; when it opened and whether it was told stay.
    onSome: (was): Hold => ({ ...was, reason: fact.reason, until, route: Option.orElse(route, () => was.route), released: false }),
    onNone: (): Hold => ({
      child: fact.child, parent: fact.parent, description: fact.description, openedAt: fact.at,
      reason: fact.reason, until, route, released: false, noticed: fact.noticed,
    }),
  })
  return { ...state, holds: withEntry(state.holds, fact.child, hold) }
}

const lastSent = (state: State, parent: string, at: number) =>
  Math.max(at, Option.getOrElse(Option.fromUndefinedOr(state.sent.get(parent)), () => at))

export const evolve = (state: State, fact: Fact): State =>
  Match.valueTags(fact, {
    Stepped: (stepped): State => ({
      ...state,
      routes: withEntry(state.routes, stepped.child, stepped.route),
      holds: changed(state.holds, stepped.child, (hold) => ({ ...hold, released: true })),
    }),
    Held: (fact): State => held(state, fact),
    Released: ({ child }): State => ({ ...state, holds: changed(state.holds, child, (hold) => ({ ...hold, released: true })) }),
    Ran: ({ child }): State => ({ ...state, holds: without(state.holds, child) }),
    Sent: (sent): State => ({
      ...state,
      sent: withEntry(state.sent, sent.parent, lastSent(state, sent.parent, sent.at)),
      holds: sent.children.reduce((holds, child) => changed(holds, child, (hold) => ({ ...hold, noticed: true })), state.holds),
    }),
  })

/** Whether the hold still stands at `now`: not let go, and its time (if it names one) not yet come. */
export const standing = (hold: Hold, now: number): boolean => !hold.released && Option.match(hold.until, { onNone: () => true, onSome: (until) => until > now })

/** A notice to send: one parent, the holds it tells of (each passed the bound and still stands). */
export interface Notice {
  readonly parent: string
  readonly at: number
  readonly holds: ReadonlyArray<Hold>
}

/** What `decide` says at a time: the notices to send now, and when to decide again (none: only a new fact can change it). */
export interface Decision {
  readonly notices: ReadonlyArray<Notice>
  readonly next: Option.Option<number>
}

const earliest = (times: ReadonlyArray<number>): Option.Option<number> => Option.map(Arr.head(times), () => Math.min(...times))

/**
 * The notices due at `now`, and the next time one may come due. `resting` says when the Sabbath's rest at `now` ends,
 * when it is on: no notice goes over it.
 */
export const decide = (state: State, now: number, resting: Option.Option<number>, timing: Timing = HELD_NOTICE): Decision => {
  const waiting = [...state.holds.values()].filter((hold) => !hold.noticed && standing(hold, now))
  const ripe = waiting.filter((hold) => now >= hold.openedAt + timing.afterMs)
  const later = waiting.flatMap((hold) => Option.toArray(Option.liftPredicate(hold.openedAt + timing.afterMs, (at) => at > now)))
  return Option.match(resting, {
    onSome: (end): Decision => ({ notices: [], next: earliest([...later, ...Option.toArray(Option.as(Arr.head(ripe), end))]) }),
    onNone: (): Decision => {
      const opensAt = (parent: string) => Option.match(Option.fromUndefinedOr(state.sent.get(parent)), { onNone: () => now, onSome: (at) => at + timing.windowMs })
      const parents = [...new Set(ripe.map((hold) => hold.parent))]
      return {
        notices: parents.flatMap((parent) => Option.toArray(Option.as(Option.liftPredicate(parent, () => opensAt(parent) <= now), { parent, at: now, holds: ripe.filter((hold) => hold.parent === parent) }))),
        next: earliest([...later, ...parents.flatMap((parent) => Option.toArray(Option.liftPredicate(opensAt(parent), (at) => at > now)))]),
      }
    },
  })
}

/** The text without its parenthesized asides, nested ones whole. */
const withoutAsides = (text: string): string => {
  const next = text.replace(/\s*\([^()]*\)/g, "")
  return Option.match(Option.liftPredicate(next, (shorter) => shorter !== text), { onNone: () => next, onSome: withoutAsides })
}

/**
 * The holder's reason without what names a login: an aside in parentheses or brackets (where the pool and the agy
 * admission list their logins), a command in backticks (a sign-in names its login), an address, a `kind:label` pair,
 * and an account id (a long run of letters with digits).
 */
export const withoutLogins = (reason: string): string =>
  withoutAsides(reason)
    .replace(/\s*\[[^\]]*\]/g, "")
    .replace(/\s*`[^`]*`/g, "")
    .replace(/\S+@\S+/g, "")
    .replace(/\b[A-Za-z][\w-]*:[A-Za-z<][\w.<>-]*/g, "")
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{12,}\b/g, "")
    .replace(/\s+([:;,.])/g, "$1")
    .replace(/[:;,]+(?=\.|$)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    // A clause whose object was a login's ends where it did, then as a sentence.
    .replace(/\s+(?:with|by|at|on|to|for|as|in|from|via|of)$/i, "")
    .replace(/(?<=[^.!?])$/, ".")

/** A time as the notice gives it: the dated, zoned time the owner reads, then its ISO instant. */
const timeOf = (at: number, timeZone: string) =>
  `${formatNotificationTime(at, timeZone)} [${DateTime.formatIso(DateTime.makeUnsafe(Math.ceil(at / 1000) * 1000)).replace(".000Z", "Z")}]`

const lineOf = (hold: Hold, timeZone: string) => {
  const on = Option.match(hold.route, { onNone: () => "an unknown provider and model", onSome: (route) => `${route.provider}/${route.model}` })
  const why = Option.getOrElse(Option.liftPredicate(withoutLogins(hold.reason), (words) => words !== "."), () => "no reason given.")
  const until = Option.match(hold.until, {
    onNone: () => "until unknown; it resumes by itself when the hold lifts",
    onSome: (at) => `until ${timeOf(at, timeZone)}; it resumes by itself then`,
  })
  return `- "${hold.description}" (sessionID: ${hold.child}), held on ${on}: ${why} Held ${until}.`
}

/** What a notice says: its text, and the one line a client shows for it. */
export const render = (notice: Notice, timeZone: string, afterMs: number = HELD_NOTICE.afterMs) => {
  const minutes = Math.max(1, Math.round(afterMs / 60_000))
  const words = Option.match(Option.liftPredicate(notice.holds, (holds) => holds.length > 1), {
    onNone: () => ({
      opening: `A subagent you started is held by its provider and has not run for over ${minutes} min:`,
      these: "this hold",
      description: `subagent held: ${Option.getOrElse(Option.map(Arr.head(notice.holds), (hold) => hold.description), () => "")}`,
    }),
    onSome: (holds) => ({
      opening: `${holds.length} subagents you started are held by their provider and have not run for over ${minutes} min:`,
      these: "these holds",
      description: `${holds.length} subagents held by their provider`,
    }),
  })
  const body = [
    words.opening,
    ...notice.holds.map((hold) => lineOf(hold, timeZone)),
    `You can wait (its result reaches you as usual once it runs), or stop it and start the work on another provider (pool_available shows what can start now). This is the one notice for ${words.these}.`,
  ].join("\n")
  const ids = notice.holds.map((hold) => hold.child).join(" ")
  return {
    text: `<background-result kind="subagent-held" sessionIDs="${ids}" state="held">\n${body}\n</background-result>`,
    description: words.description,
  }
}

/** The metadata a notice carries: its own source, never `subagent` (a child's hand-back), so no reader takes it for a result. */
export const SOURCE = "subagent-held"
