// Antigravity's usage, as each agy login reads it: `agy usage --json` in the
// login's home (the host side runs it: cmd/pool/antigravity/host.ts), the one
// source the pane gate, the agy workers' start and the status's width rows
// read. What a login admits now is its width (provider/worth.ts `widthOf`):
// where its Gemini windows stand (the last reading plus what the tokens since
// are worth) under the pace line, over what one start is worth. No count is
// written here: while a start's worth is unknown a login under its line admits
// the count its provider's data declares (agy: four, the owner's q341), between
// reads too, and those first starts are what the first rows are learned from.
//
// The readings are kept here, in memory, per login: at most one read of a
// login each READ_EVERY_MS. A reading holds the windows agy showed and no
// token. A login whose last read failed keeps its last reading at any age
// (the owner's rule q339: Worth never holds it).
import { Array as Arr, Clock, Effect, Match, Option, Order, Ref, Schema } from "effect"
import { AccountId, countedBy, keyOf, rolling, type Span, type Spend, type Tokens, USAGE_RETAIN_MS, type UsageRecord, type WindowKey, windowOfKey } from "../provider/domain.ts"
import { intervalsOf, learn, pointsOf, priorOf, RESET_ROUND_MS, ratesOf, standing, Standing, startOf, widthOf } from "../provider/worth.ts"
import { SHORT_5H } from "../pace.ts"
import type { QuotaWindow } from "../quota.ts"
import type { AccountStatus } from "../status.ts"
import { lineOf, TARGET } from "../weekly-pace.ts"
import { PROVIDER } from "./data.ts"
import { resolveGroup } from "./fleet.ts"
import { GEMINI } from "./quota.ts"
import { Window } from "./report.ts"
import { READ_EVERY_MS } from "./state.ts"

export { READ_EVERY_MS }

const PROVIDERS = [PROVIDER]

/** The Gemini group's windows, as the provider's data keys them: they decide a start. */
export const GEMINI_WINDOWS: ReadonlyArray<WindowKey> = [keyOf(rolling(300), Option.some(GEMINI)), keyOf(rolling(10_080), Option.some(GEMINI))]

/** Why an agy login's last usage read gave no reading, as a closed class: never agy's own words, and no token, id, email or path from its output. */
export const ReadFailure = Schema.Literals([
  "signed-out",
  "network",
  "timeout",
  "rate-limited",
  "malformed-answer",
  "window-missing",
  "exit-nonzero",
  "unavailable",
  "unknown",
])
export type ReadFailure = typeof ReadFailure.Type

/** One read of a login's `agy usage --json`: its windows, a home with no sign-in, or no reading (a closed failure class). */
export const LoginRead = Schema.TaggedUnion({
  Read: { windows: Schema.Array(Window) },
  SignedOut: {},
  NotRead: { failure: ReadFailure },
})
export type LoginRead = typeof LoginRead.Type

/** One window as `agy usage --json` says it (the agent's reader, mods/acp-agent/logins.ts `readUsage`): agy's group name, `weekly` or `5h`. */
export interface AgyWindow {
  readonly group: string
  readonly span: "weekly" | "5h"
  readonly used: number
  readonly resetAt?: number
}

const AGY_SPAN = { weekly: "7d", "5h": "5h" } as const

/** agy's windows as the pool's group windows: "Gemini Models" is `gemini`, "Claude and GPT models" `claude-gpt`; a group the pool does not know is left out. */
export const windowsOf = (windows: ReadonlyArray<AgyWindow>): ReadonlyArray<Window> =>
  windows.flatMap((window) =>
    Option.toArray(
      Option.map(resolveGroup(window.group), (group): Window => ({
        group,
        label: window.group,
        span: AGY_SPAN[window.span],
        used: window.used,
        ...Option.match(Option.fromUndefinedOr(window.resetAt), { onNone: () => ({}), onSome: (resetAt) => ({ resetAt }) }),
      })),
    ),
  )

/** The agy logins as the host reaches them: their labels, and one read of a login's usage. */
export interface AgyLogins {
  readonly labels: Effect.Effect<ReadonlyArray<string>>
  readonly read: (label: string) => Effect.Effect<LoginRead>
}

/** What is known of one login: its readings as usage records (kept 35 days), its last read, and since when its reads fail. */
export interface LoginSeen {
  readonly label: string
  readonly history: ReadonlyArray<UsageRecord>
  readonly last: Option.Option<{ readonly at: number; readonly read: LoginRead }>
  /** Its last read failed after it had read: since then. */
  readonly failedSince: Option.Option<number>
}

const SPAN_KEY: Readonly<Record<Window["span"], Option.Option<Span>>> = { "5h": Option.some(rolling(300)), "7d": Option.some(rolling(10_080)), quota: Option.none() }

/** A read's windows as the usage records Worth reads: one per group and span, at the read's time. */
export const recordsOf = (label: string, at: number, windows: ReadonlyArray<Window>): ReadonlyArray<UsageRecord> =>
  windows.flatMap((window) =>
    Option.toArray(
      Option.map(SPAN_KEY[window.span], (span): UsageRecord => ({
        provider: PROVIDER.id,
        account: AccountId.make(label),
        window: keyOf(span, Option.some(window.group)),
        reading: { used: Math.max(window.used, 0), ...Option.match(Option.fromUndefinedOr(window.resetAt), { onNone: () => ({}), onSome: (resetsAt) => ({ resetsAt }) }) },
        at,
      })),
    ),
  )

/** A login after one read at `at`. */
export const afterRead = (seen: LoginSeen, at: number, read: LoginRead): LoginSeen => {
  const kept = (history: ReadonlyArray<UsageRecord>) => history.filter((record) => record.at >= at - USAGE_RETAIN_MS)
  return LoginRead.match(read, {
    Read: ({ windows }) => ({ ...seen, history: kept([...seen.history, ...recordsOf(seen.label, at, windows)]), last: Option.some({ at, read }), failedSince: Option.none() }),
    SignedOut: () => ({ ...seen, last: Option.some({ at, read }), failedSince: Option.none() }),
    NotRead: () => ({
      ...seen,
      last: Option.some({ at, read }),
      failedSince: Option.orElse(seen.failedSince, () => Option.liftPredicate(at, () => seen.history.length > 0)),
    }),
  })
}

/**
 * What one login admits now, and the words the gate and the status say of it; with `account`, the login as the
 * pool's shared pace and placement read an account (`accountOf`): an agy start is placed by the same rule as any
 * pooled provider's request (pace.ts `dispatchPace`, placement.ts `rankPlacement`).
 */
export interface LoginWidth {
  readonly label: string
  readonly width: number
  /**
   * What it admits to a start its orchestrator forced, where that differs from `width`: the week's window paced at the
   * week's hold line (weekly-pace.ts `TARGET`) instead of its even line, as a pooled provider's forced start passes the
   * week's even line (pace.ts `liftEvenLine`). Every other hold stays: the five hours' line, a sign-in, a window
   * held for want of a reading.
   */
  readonly forced?: number
  readonly text: string
  readonly account?: AccountStatus
}

/**
 * A login's readings of one window, each period anchored at its start: an agy window is a fixed period that ends at its
 * reset and begins empty its length before (agy usage --json: its weekly window resets to 0, the five hours too), so
 * the period's first reading kept here has a reading of 0 before it, at the period's start. The readings are kept in
 * memory, so after a restart the pool's own reads give only short intervals, a few last turns each: fitted alone, two
 * or three such rows gave a start's worth a bound many times the window's mean (t at one or two degrees of freedom),
 * and a login held at 0 with room under its line. The anchored row is the period's spend so far against its rise so
 * far: what a start is measured to be worth. A period's anchor is left out when a reading of the period before stands
 * after it (the two periods would cut each other's rows).
 */
export const anchored = (records: ReadonlyArray<UsageRecord>): ReadonlyArray<UsageRecord> => {
  const sorted = records.toSorted((a, b) => a.at - b.at)
  const anchors = sorted.flatMap((record, index) => {
    const before = Option.fromUndefinedOr(sorted[index - 1])
    const resetsAt = Option.fromUndefinedOr(record.reading.resetsAt)
    const samePeriod = Option.exists(before, (prior) => Option.exists(Option.all([Option.fromUndefinedOr(prior.reading.resetsAt), resetsAt]), ([a, b]) => Math.abs(a - b) <= RESET_ROUND_MS))
    const minutes = Option.flatMap(windowOfKey(record.window), (found) => Match.valueTags(found.span, { Rolling: ({ minutes: length }) => Option.some(length), Month: () => Option.none<number>(), Unstated: () => Option.none<number>() }))
    const start = Option.flatMap(Option.all([resetsAt, minutes]), ([at, length]) => Option.liftPredicate(at - length * 60_000, (from) => from < record.at && !Option.exists(before, (prior) => prior.at >= from)))
    return Option.toArray(Option.filter(Option.map(start, (at): UsageRecord => ({ ...record, reading: { ...record.reading, used: 0 }, at })), () => !samePeriod))
  })
  return [...anchors, ...sorted].toSorted((a, b) => a.at - b.at)
}

/** The pool's window name of each Gemini window a start is paced by. */
const POOL_WINDOW: ReadonlyArray<readonly [WindowKey, "5h" | "7d"]> = [[keyOf(rolling(300), Option.some(GEMINI)), "5h"], [keyOf(rolling(10_080), Option.some(GEMINI)), "7d"]]

/**
 * One agy login as the pool's shared pace reads an account (status.ts `AccountStatus`, its id the login's label): its
 * Gemini 5-hour and weekly windows as the account's own `5h` and `7d`, read when its last good read was; a home
 * with no sign-in as a sign-in hold; a read that failed since as a failed usage read (it sends on its last reading,
 * the owner's q339). Never read: no reading.
 */
export const accountOf = (seen: LoginSeen, now: number): AccountStatus => {
  // A successful read answers for exactly the windows it names: a window it left out is unknown, never the old record.
  const answeredAt = Option.flatMap(seen.last, (last) =>
    LoginRead.match(last.read, {
      Read: () => Option.some(last.at),
      NotRead: () => Option.none<number>(),
      SignedOut: () => Option.none<number>(),
    }),
  )
  const latest = (key: WindowKey) =>
    Option.flatMap(
      Arr.last(seen.history.filter((record) => record.window === key).toSorted((a, b) => a.at - b.at)),
      (record) => Option.liftPredicate(record, () => Option.match(answeredAt, { onNone: () => true, onSome: (at) => record.at >= at })),
    )
  const windows = POOL_WINDOW.flatMap(([key, name]) =>
    Option.toArray(Option.map(latest(key), (record): QuotaWindow => ({
      name,
      utilization: record.reading.used,
      ...Option.match(Option.fromUndefinedOr(record.reading.resetsAt), { onNone: () => ({}), onSome: (resetAt) => ({ resetAt }) }),
    }))))
  const readAt = Option.orElse(answeredAt, () => lastReadAt(seen))
  const reading = Option.map(Option.filter(readAt, () => windows.length > 0), (at) => ({ at, usage: { at, samples: 1 as const }, windows }))
  const signedOut = Option.exists(seen.last, (last) => last.read._tag === "SignedOut")
  const failed = Option.flatMap(seen.failedSince, (failedAt) => Option.map(seen.last, (last) => ({ failedAt, nextTryAt: last.at + READ_EVERY_MS })))
  return {
    credentialID: seen.label,
    load: 0,
    live: 0,
    noRoom: false,
    ...Option.match(reading, { onNone: () => ({}), onSome: (read) => ({ reading: read }) }),
    ...Option.match(Option.liftPredicate(now, () => signedOut), { onNone: () => ({}), onSome: (at) => ({ hold: { kind: "signin" as const, at, until: at + READ_EVERY_MS, cause: "the agy login needs a sign-in" } }) }),
    ...Option.match(failed, { onNone: () => ({}), onSome: (usageReadFailure) => ({ usageReadFailure }) }),
  }
}

/** The pace line of a window, in points: the even weekly line for the week, the pool's hold line (pace.ts `SHORT_5H`) for the five hours. */
const lineAt = (window: WindowKey, last: Option.Option<UsageRecord>, now: number): number => {
  const resetsAt = Option.flatMap(last, (record) => Option.fromUndefinedOr(record.reading.resetsAt))
  return Option.match(Option.filter(resetsAt, () => weekly(window)), { onNone: () => SHORT_5H * 100, onSome: (at) => lineOf(at, now) * 100 })
}

const pct = (points: number) => `${Math.round(points)}%`
/** Points as the hold's words say them: two decimals under one, one under ten, whole above. */
const points = (value: number) => value.toFixed(Option.getOrElse(Arr.findFirstIndex([10, 1], (floor) => value >= floor), () => 2))
/** A duration as the hold's words say it: whole minutes. */
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`
/** The newest good reading of a login, if it ever had one. */
const lastReadAt = (seen: LoginSeen): Option.Option<number> =>
  Arr.match(seen.history, { onEmpty: () => Option.none<number>(), onNonEmpty: (some) => Option.some(Math.max(...some.map((record) => record.at))) })
/** The age of a login's last good reading, as the hold's words say it. */
const lastReadAge = (seen: LoginSeen, now: number): Option.Option<string> =>
  Option.map(lastReadAt(seen), (at) => `its last usage reading is ${minutes(Math.max(now - at, 0))} old`)
/** Whether a window key is the week's. */
const weekly = (window: WindowKey) => Option.exists(windowOfKey(window), (found) => found.span._tag === "Rolling" && found.span.minutes === 10_080)

/**
 * What one login admits now (`widthOf` over each Gemini window, the least of
 * them), from its readings, the tokens it spent (`spends`: any login's, any
 * family; those of other logins and families are left out), and what one start
 * spends by family (`start`; none known: the provider's declared count under the line).
 */
export const loginWidth = (input: {
  readonly seen: LoginSeen
  readonly spends: ReadonlyArray<Spend>
  readonly start: Readonly<Record<string, Tokens>>
  readonly now: number
}): LoginWidth => {
  const { seen, now } = input
  const named = (width: number, text: string): LoginWidth => ({ label: seen.label, width, text: `${seen.label} ${text}`, account: accountOf(seen, now) })
  if (Option.exists(seen.last, (last) => last.read._tag === "SignedOut")) {
    const age = Option.match(lastReadAge(seen, now), { onNone: () => "", onSome: (said) => ` (${said})` })
    return named(0, `needs a sign-in${age}: bun cmd/pool/signin.ts agy:${seen.label}`)
  }
  const account = AccountId.make(seen.label)
  const windows = GEMINI_WINDOWS.map((window) => {
    // Which families a window counts is the provider's data (its quota groups: domain.ts `countedBy`), as Worth counts them.
    const counts = countedBy(Option.some(PROVIDER), window)
    const spends = input.spends.filter((spend) => spend.account === account && counts(spend.family))
    const start = Object.fromEntries(Object.entries(input.start).filter(([family]) => counts(family)))
    const readings = seen.history.filter((record) => record.window === window).toSorted((a, b) => a.at - b.at)
    // A successful read answers for every window it names, and only those: what it left out is unknown (held for want of
    // a reading), and a reset time it gave in the past is not a live window. Neither counts as an old reading.
    const latest = Option.match(seen.last, {
      onNone: () => Option.none<{ readonly at: number; readonly records: ReadonlyArray<UsageRecord> }>(),
      onSome: (last) =>
        LoginRead.match(last.read, {
          Read: ({ windows: answered }) => Option.some({ at: last.at, records: recordsOf(seen.label, last.at, answered).filter((record) => record.window === window) }),
          NotRead: () => Option.none<{ readonly at: number; readonly records: ReadonlyArray<UsageRecord> }>(),
          SignedOut: () => Option.none<{ readonly at: number; readonly records: ReadonlyArray<UsageRecord> }>(),
        }),
    })
    const missingWindow = Option.exists(latest, ({ records }) => records.length === 0)
    const malformedReset = Option.exists(latest, ({ at, records }) =>
      records.some((record) => Option.exists(Option.fromUndefinedOr(record.reading.resetsAt), (resetAt) => resetAt <= at)),
    )
    const last = Option.match(latest, { onNone: () => Arr.last(readings), onSome: ({ records }) => Arr.last(records) })
    const learned = learn(intervalsOf(anchored(readings), spends), (family) => priorOf(PROVIDERS, family))
    const rates = ratesOf(PROVIDERS, PROVIDER, window, learned, Arr.dedupe([...spends.map((spend) => spend.family), ...Object.keys(start)]))
    const span = Option.getOrElse(Option.map(windowOfKey(window), (found) => found.span), () => rolling(300))
    const live = Option.filter(last, () => !missingWindow && !malformedReset)
    const stood = standing({ span, metered: true, last: live, spends, rates, now })
    // q339: a login whose last read failed keeps sending on its last reading, however old: never held as stale.
    const kept = Option.getOrElse(
      Option.map(
        Option.filter(Option.some(stood), (held) => Option.isSome(seen.failedSince) && held._tag === "Held" && held.why === "stale"),
        (held) => {
          const floor = Option.getOrElse(Option.orElse(Standing.match(held, { Held: ({ low }) => Option.fromUndefinedOr(low), Paced: () => Option.none<number>() }), () => Option.map(last, pointsOf)), () => 0)
          return Standing.cases.Paced.make({ used: floor, low: floor, high: floor, age: 0, tokens: 0, regime: "measured" })
        },
      ),
      () => stood,
    )
    const line = lineAt(window, last, now)
    const worth = startOf(rates, start)
    const width = widthOf(kept, line, worth, Option.some(PROVIDER))
    // Forced, the week is paced at its hold line, never past it; the five hours keep theirs.
    const forced = Option.getOrElse(Option.map(Option.liftPredicate(window, weekly), () => widthOf(kept, TARGET * 100, worth, Option.some(PROVIDER))), () => width)
    // What one start is worth, and from how many rows (the intervals its families had tokens in), and the room.
    const rows = rates.filter((rate) => Object.hasOwn(start, rate.family)).reduce((sum, rate) => sum + rate.rows, 0)
    const worthWords = Option.match(worth, {
      onNone: () => "a start's worth is not known yet",
      onSome: (each) => `a start is worth ${points(each)} points by ${rows} ${Option.getOrElse(Option.as(Option.liftPredicate(rows, (count) => count === 1), "row"), () => "rows")}`,
    })
    const unknownWords = Match.value({ missingWindow, malformedReset }).pipe(
      Match.when({ missingWindow: true }, () => `${window} held: window-missing: its last usage answer named no ${window} window`),
      Match.when({ malformedReset: true }, () => `${window} held: malformed-answer: its last usage answer gave its reset time in the past`),
      Match.orElse(() => ""),
    )
    const said = Match.value(unknownWords).pipe(
      Match.when((words) => words !== "", (words) => words),
      Match.orElse(() =>
        Standing.match(kept, {
          // A hold that still admits is the provider's count while a start's worth is unknown (q341): say that, not "held".
          Held: ({ way }) =>
            Option.match(Option.liftPredicate(width, (admits) => admits > 0), {
              onNone: () => `${window} held: ${way}`,
              onSome: (admits) => `${window} admits up to ${admits} until a usage read gives a rate (${way})`,
            }),
          Paced: ({ high }) => `${window} ${pct(high)} (line ${pct(line)}; ${worthWords}, ${points(Math.max(line - high, 0))} points of room)`,
        }),
      ),
    )
    return { width, forced, said }
  })
  const width = Math.min(...windows.map((each) => each.width))
  const forced = Math.min(...windows.map((each) => each.forced))
  const failing = Option.match(seen.failedSince, {
    onNone: () => "",
    onSome: () => {
      const why = Option.match(seen.last, {
        onNone: () => Option.none<string>(),
        onSome: (last) => LoginRead.match(last.read, {
          NotRead: ({ failure }) => Option.some(failure),
          Read: () => Option.none<string>(),
          SignedOut: () => Option.some("signed-out"),
        }),
      })
      const details = [...Option.toArray(lastReadAge(seen, now)), ...Option.toArray(why)].join("; ")
      return Match.value(details).pipe(
        Match.when("", () => "; its last read failed, on its last reading"),
        Match.orElse((some) => `; its last read failed, on its last reading (${some})`),
      )
    },
  })
  const login = named(width, `${width}: ${windows.map((each) => each.said).join(", ")}${failing}`)
  return Option.getOrElse(Option.map(Option.liftPredicate(forced, (each) => each !== width), (each) => ({ ...login, forced: each })), () => login)
}

/** What the gate's width is of: the logins as known now (asking starts a read of each login due it, at most once per READ_EVERY_MS), their kept spends since a time, and what one start spends by family (none known: `{}`). */
export interface LoginsView {
  /** The agy logins on this host now (their homes): none means Antigravity is not tracked here. */
  readonly labels: Effect.Effect<ReadonlyArray<string>>
  /** What is known now; asking starts a read of each login due one (at most once per READ_EVERY_MS), answered with what was known before it. */
  readonly seen: Effect.Effect<ReadonlyArray<LoginSeen>>
  readonly spends: (since: number) => Effect.Effect<ReadonlyArray<Spend>>
  /** Read-only spends for a quote (`widthsOf` "held"): never writes to the SpendStore. */
  readonly heldSpends?: (since: number) => Effect.Effect<ReadonlyArray<Spend>>
  readonly start: Effect.Effect<Readonly<Record<string, Tokens>>>
  /** Derive start tokens directly from already-read spends so a quote reads spends once, not twice. */
  readonly startFrom?: (spends: ReadonlyArray<Spend>) => Readonly<Record<string, Tokens>>
}

/**
 * What each login admits at `now`, by label; one listed but not read yet stands as never read. None when no agy
 * login is on this host (or none is read here at all): Antigravity is then not tracked here, and a start on it runs
 * unpaced, as a paced provider with no login on the host does (the status's `untrackedRoutes`).
 */
export const widthsOf = (view: Option.Option<LoginsView>, now: number, evidence: "read" | "held" = "read"): Effect.Effect<Option.Option<ReadonlyArray<LoginWidth>>> =>
  Option.match(view, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (logins) =>
      Effect.gen(function* () {
        const labels = yield* logins.labels
        if (labels.length === 0) return Option.none()
        // Every ask, a quote's too, starts a read of each login due one: a start held on an old reading makes the pool read again, at most once per READ_EVERY_MS.
        const readSpends = Option.getOrElse(Option.filter(Option.fromUndefinedOr(logins.heldSpends), () => evidence === "held"), () => logins.spends)
        const [seen, spends] = yield* Effect.all([logins.seen, readSpends(now - USAGE_RETAIN_MS)], { concurrency: 2 })
        const start = yield* Option.match(Option.fromUndefinedOr(logins.startFrom), {
          onNone: () => logins.start,
          onSome: (from) => Effect.succeed(from(spends)),
        })
        const known = new Map(seen.map((each) => [each.label, each]))
        const all = labels.map((label) => Option.getOrElse(Option.fromUndefinedOr(known.get(label)), (): LoginSeen => ({ label, history: [], last: Option.none(), failedSince: Option.none() })))
        return Option.some(Arr.sort(all, Order.mapInput(Order.String, (each: LoginSeen) => each.label)).map((each) => loginWidth({ seen: each, spends, start, now })))
      }),
  })

/** The status row of a host Antigravity is not tracked on: no agy login is here. */
export const UNTRACKED_ROW =
  "antigravity · not tracked: no agy login is on this host, so Gemini starts on it run unpaced. To track it, add one: bun cmd/pool/signin.ts agy:<label>"

/** The logins' readings, kept in memory: `refresh` reads each login due a read (one at a time); `seen` is what is known now. */
export const readings = (logins: AgyLogins) =>
  Effect.gen(function* () {
    const known = yield* Ref.make<ReadonlyMap<string, LoginSeen & { readonly attemptAt: number }>>(new Map())
    const refresh = Effect.gen(function* () {
      const labels = yield* logins.labels
      yield* Ref.update(known, (prior) => new Map([...prior].filter(([label]) => labels.includes(label))))
      for (const label of labels) {
        const now = yield* Clock.currentTimeMillis
        const prior = Option.fromUndefinedOr((yield* Ref.get(known)).get(label))
        if (Option.exists(prior, (seen) => now - seen.attemptAt < READ_EVERY_MS)) continue
        const read = yield* logins.read(label)
        const base: LoginSeen = Option.getOrElse(prior, () => ({ label, history: [], last: Option.none(), failedSince: Option.none() }))
        yield* Ref.update(known, (map) => new Map([...map, [label, { ...afterRead(base, now, read), attemptAt: now }]]))
      }
    })
    const seen: Effect.Effect<ReadonlyArray<LoginSeen>> = Effect.map(Ref.get(known), (map) => [...map.values()])
    // One refresh at a time, started by whoever asks while none runs: what is known now is answered at once.
    const running = yield* Ref.make(false)
    const kick = Effect.flatMap(Ref.getAndSet(running, true), (already) =>
      Effect.when(Effect.asVoid(Effect.forkDetach(Effect.ensuring(refresh, Ref.set(running, false)))), Effect.succeed(!already)),
    )
    return { labels: logins.labels, refresh, seen, kick }
  })
export type Readings = Effect.Success<ReturnType<typeof readings>>
