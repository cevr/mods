// What the /pool pane draws, as lines of toned spans: one line per pool with
// its week as a bar and the pool's pace in two or three words, one line per
// account (its week as a bar with a tick where an even pace would be now, the
// share used, the time to its reset, its 5-hour window when that binds, its
// Fable week when it has Fable use or a Fable reset; a held account its
// reason instead), a note under an account whose reset is being worked or
// whose newest claim failed, then the resets held, the fleet and Antigravity,
// one line each. No absolute time, no sentence. The pane reads the pool's RPC
// (dotfiles-opencode.pool) and draws these lines; the model-facing text
// (`pool_push` status) is the pool's own, untouched by this file.
import { Array as Arr, Match, Option, Order, Schema } from "effect"

/**
 * One pool account, as much of the pool's status answer as the pane draws.
 * The pool's `AccountStatus` (`@dotfiles/opencode-pool/status`) carries these
 * fields and more; the pane reads only these, so it needs no import of the
 * pool's model.
 */
export const PaneAccount = Schema.Struct({
  credentialID: Schema.String,
  hold: Schema.optionalKey(Schema.Struct({ kind: Schema.String, until: Schema.Number })),
  reading: Schema.optionalKey(
    Schema.Struct({
      windows: Schema.Array(
        Schema.Struct({ name: Schema.String, utilization: Schema.Number, resetAt: Schema.optionalKey(Schema.Number) }),
      ),
      resets: Schema.optionalKey(
        Schema.Struct({
          available: Schema.Number,
          nextExpiresAt: Schema.optionalKey(Schema.Number),
          credits: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({ count: Schema.Number, expiresAt: Schema.optionalKey(Schema.Number), kind: Schema.optionalKey(Schema.String) }),
            ),
          ),
        }),
      ),
    }),
  ),
})
export type PaneAccount = typeof PaneAccount.Type

/** The pool's status answer as the pane reads it: each pool's accounts, by integration id. */
export const PanePools = Schema.Record(Schema.String, Schema.Struct({ accounts: Schema.Array(PaneAccount) }))
export type PanePools = typeof PanePools.Type

/** An epoch-ms time as `YYYY-MM-DD HH:MMZ`, or `unknown` (the sidebar's stamp). */
export const stamp = (at?: number) => (at === undefined ? "unknown" : new Date(at).toISOString().slice(0, 16).replace("T", " ") + "Z")

/** A window's use where space is tight, the share used out of 100% (the sidebar's): `23%/100% used`. */
export const usedShort = (share: number) => `${Math.round(share * 100)}%/100% used`

/**
 * The pool's fleet answer as the pane reads it: the same fields as the pool's
 * `FleetStatus` (`@dotfiles/opencode-pool/status`), so it needs no import of
 * the pool's model.
 */
export const PaneFleet = Schema.Struct({
  host: Schema.String,
  starts: Schema.Number,
  settleMinutes: Schema.Number,
  peers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      starts: Schema.Number,
      missed: Schema.optionalKey(Schema.Struct({ since: Schema.Number, message: Schema.String })),
    }),
  ),
})
export type PaneFleet = typeof PaneFleet.Type

/**
 * The pool's resets answer as the pane reads it: each reset being worked and
 * each claim made, newest first (the pool's `ResetsStatus`).
 */
export const PaneResets = Schema.Struct({
  resets: Schema.Array(
    Schema.Struct({ label: Schema.String, stage: Schema.String, at: Schema.Number, kind: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) }),
  ),
  claims: Schema.Array(Schema.Struct({ label: Schema.String, at: Schema.Number, outcome: Schema.String, message: Schema.optionalKey(Schema.String) })),
})
export type PaneResets = typeof PaneResets.Type

/**
 * The pool's antigravity answer as the pane reads it: Antigravity's quota rows
 * as last read (the pool's antigravity/text.ts `statusLines`), none when the
 * host does not read it.
 */
export const PaneAntigravity = Schema.Struct({ lines: Schema.Array(Schema.String) })
export type PaneAntigravity = typeof PaneAntigravity.Type

/** How a span reads: the theme's text, muted, or its success, warning or error tone. */
export type Tone = "title" | "base" | "muted" | "ok" | "warn" | "danger"
export interface Span {
  readonly text: string
  readonly tone: Tone
}
export type Line = ReadonlyArray<Span>

/** Everything the pane has read; a part not read yet is absent. */
export interface Reading {
  readonly pools?: PanePools
  readonly resets?: PaneResets
  readonly fleet?: PaneFleet
  readonly antigravity?: PaneAntigravity
  /** When the pool was last read, and whether the latest read failed (the lines are the last good reading). */
  readonly readAt?: number
  readonly stale?: boolean
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const SPANS: Readonly<Record<string, number>> = { "5h": 5 * HOUR, "7d": 7 * DAY, "1mo": 30 * DAY }

/** A failed claim older than this is history, not news: the pane leaves it out. */
const CLAIM_NEWS_MS = DAY
/** A note under an account: at most this many columns. */
const NOTE_COLUMNS = 60
/** A bar's cells: the week's, and the small 5-hour and Fable bars. */
const BAR = 10
const SMALL = 5
/** The label column: an account's name or a section's, cut to fit. */
const LABEL_MAX = 12
const LABEL_MIN = 5

/** Two units, the second left out when it is zero: `3d 7h`, `5d`. */
const units = (major: number, majorUnit: string, minor: number, minorUnit: string) => `${major}${majorUnit}${minor === 0 ? "" : ` ${minor}${minorUnit}`}`

/** `ms` as the two largest units, a week or more in days alone: `98d`, `3d 7h`, `5h 12m`, `12m`, or `now`. */
export const duration = (ms: number) =>
  Match.value(ms).pipe(
    Match.when((left) => left < MINUTE, () => "now"),
    Match.when((left) => left >= 7 * DAY, (left) => `${Math.floor(left / DAY)}d`),
    Match.when((left) => left < HOUR, (left) => `${Math.floor(left / MINUTE)}m`),
    Match.when((left) => left < DAY, (left) => units(Math.floor(left / HOUR), "h", Math.floor((left % HOUR) / MINUTE), "m")),
    Match.orElse((left) => units(Math.floor(left / DAY), "d", Math.floor((left % DAY) / HOUR), "h")),
  )

const clamp = (share: number) => Math.min(1, Math.max(0, share))

/** A share as a bar of `cells`: full cells, a half cell, then empty ones; a tick where `pace` falls. */
export const bar = (used: number, cells: number, pace: Option.Option<number>) => {
  const fill = clamp(used) * cells
  const full = Math.floor(fill)
  const drawn = Arr.makeBy(cells, (cell) => Match.value(cell).pipe(
    Match.when((at) => at < full, () => "█"),
    Match.when((at) => at === full && fill - full >= 0.5, () => "▌"),
    Match.orElse(() => "░"),
  ))
  const tick = Option.map(pace, (share) => Math.min(cells - 1, Math.floor(clamp(share) * cells)))
  return drawn.map((cell, at) => Option.contains(tick, at) ? "│" : cell).join("")
}

/** A bar's tone by pace: well ahead of an even pace warns, far ahead or nearly full is the danger tone. */
export const paceTone = (used: number, pace: Option.Option<number>): Tone => {
  const ahead = used - Option.getOrElse(pace, () => used)
  return Match.value(ahead).pipe(
    Match.when(() => used >= 0.95 || ahead > 0.25, (): Tone => "danger"),
    Match.when(() => ahead > 0.1, (): Tone => "warn"),
    Match.orElse((): Tone => "ok"),
  )
}

const percent = (used: number) => `${Math.round(clamp(used) * 100)}%`.padStart(4)

interface Window {
  readonly used: number
  /** Where an even pace would be now, when the reset is known. */
  readonly pace: Option.Option<number>
  readonly left: Option.Option<number>
}

/** A window read at `now`: one whose reset has passed is empty, until the next reading says otherwise. */
const windowOf = (account: PaneAccount, name: string, now: number): Option.Option<Window> =>
  Option.map(
    Arr.findFirst(account.reading?.windows ?? [], (window) => window.name === name),
    (window) => {
      const left = Option.filter(Option.fromUndefinedOr(window.resetAt), (at) => at > now).pipe(Option.map((at) => at - now))
      const passed = window.resetAt !== undefined && Option.isNone(left)
      const span = SPANS[name.split(":")[0] ?? ""] ?? 7 * DAY
      return { used: passed ? 0 : window.utilization, pace: Option.map(left, (ms) => clamp(1 - ms / span)), left }
    },
  )

/**
 * An account's name on the panel: a store login by its label, its prefix
 * (`store:`) dropped; any other (an OpenCode connection, `cred_…`) by its
 * pool and place, `codex 1`, so no credential id ever shows.
 */
const short = (credentialID: string, pool: string, index: number) =>
  Option.liftPredicate(credentialID.indexOf(":"), (at) => at >= 0).pipe(
    Option.match({ onSome: (at) => credentialID.slice(at + 1), onNone: () => `${(POOL_NAMES[pool] ?? pool).toLowerCase()} ${index + 1}` }),
  )

const cut = (text: string, columns: number) => (text.length <= columns ? text : `${text.slice(0, Math.max(0, columns - 1))}…`)

/** Spans cut to `width` columns, the last one ending in `…` when cut. */
export const fit = (line: Line, width: number): Line =>
  line.reduce<{ readonly left: number; readonly spans: ReadonlyArray<Span> }>(
    (acc, span) =>
      acc.left <= 0
        ? acc
        : { left: acc.left - span.text.length, spans: [...acc.spans, { ...span, text: span.text.length <= acc.left ? span.text : cut(span.text, acc.left) }] },
    { left: width, spans: [] },
  ).spans

const POOL_NAMES: Readonly<Record<string, string>> = { anthropic: "Claude", openai: "Codex", "opencode-go": "Go" }
const RESET_NAMES: Readonly<Record<string, string>> = { session: "5h", weekly: "weekly", fable: "Fable", full: "full", codex: "Codex" }
const HOLDS: Readonly<Record<string, string>> = { signin: "needs sign-in", unauthorized: "signed out", "record-unreadable": "unreadable" }

/** A held account's reason, in place of its bars. */
const holdSpan = (hold: NonNullable<PaneAccount["hold"]>, now: number): Span =>
  Option.match(Option.fromUndefinedOr(HOLDS[hold.kind]), {
    onSome: (text): Span => ({ text, tone: "danger" }),
    onNone: (): Span => ({ text: `${hold.kind === "rate-limit" ? "rate-limited" : "limited"} · back in ${duration(hold.until - now)}`, tone: "warn" }),
  })

/** Each model's own week (`7d:Fable`) the account shows: one with use, or one a reset it holds gives back. */
const modelWeeks = (account: PaneAccount, now: number) =>
  (account.reading?.windows ?? []).flatMap((window) => {
    const [length, model] = window.name.split(":", 2)
    if (model === undefined || length !== "7d") return []
    const kind = model.toLowerCase()
    const held = (account.reading?.resets?.credits ?? []).some((credit) => credit.kind === kind && credit.count > 0)
    return Option.toArray(Option.filter(windowOf(account, window.name, now), (read) => read.used >= 0.005 || held).pipe(Option.map((read) => [kind.slice(0, 5), read] as const)))
  })

const label = (text: string, columns: number, indent = 0): Span => ({ text: cut(`${" ".repeat(indent)}${text}`, columns).padEnd(columns), tone: "base" })

/** An account's columns: its week, the time to its reset, its 5-hour window when that binds, each model's week. */
interface Cells {
  readonly week: Window
  readonly left: Option.Option<string>
  readonly five: Option.Option<Window>
  /** A month no reset moves (OpenCode Go's), whenever the account reads one. */
  readonly month: Option.Option<Window>
  readonly models: ReadonlyArray<readonly [string, Window]>
}

/** An account as the grid lays it out: its columns, or a held or unread account's words from the bar column on. */
type Row = { readonly name: string; readonly cells: Option.Option<Cells>; readonly words: Line }

const rowOf = (account: PaneAccount, name: string, now: number): Row => {
  const hold = Option.filter(Option.fromUndefinedOr(account.hold), (held) => held.until > now)
  if (Option.isSome(hold)) return { name, cells: Option.none(), words: [holdSpan(hold.value, now)] }
  const week = windowOf(account, "7d", now)
  if (Option.isNone(week)) return { name, cells: Option.none(), words: [{ text: "not read", tone: "muted" }] }
  const shown = week.value
  const five = Option.filter(windowOf(account, "5h", now), (read) => read.used >= 0.7 || (read.used >= 0.5 && read.used > shown.used))
  return { name, words: [], cells: Option.some({ week: shown, left: Option.map(shown.left, duration), five, month: windowOf(account, "1mo", now), models: modelWeeks(account, now) }) }
}

/**
 * The grid every account row shares, as gofmt aligns a struct's fields: the
 * widest duration, whether any row has a 5-hour bar, and every model week any
 * row shows, in order. A row without a column leaves it blank.
 */
interface Grid {
  readonly duration: number
  readonly five: boolean
  readonly month: boolean
  readonly models: ReadonlyArray<string>
}

const gridOf = (rows: ReadonlyArray<Row>): Grid => {
  const cells = rows.flatMap((row) => Option.toArray(row.cells))
  return {
    duration: Math.max(0, ...cells.flatMap((each) => Option.toArray(each.left)).map((text) => text.length)),
    five: cells.some((each) => Option.isSome(each.five)),
    month: cells.some((each) => Option.isSome(each.month)),
    models: [...new Set(cells.flatMap((each) => each.models.map(([model]) => model)))],
  }
}

/** A small bar's column: `  <name> <bar><percent>`, or blank of its width. */
const smallColumn = (name: string, read: Option.Option<Window>): Line =>
  Option.match(read, {
    onNone: (): Line => [{ text: " ".repeat(name.length + 3 + SMALL + 4), tone: "base" }],
    onSome: (window): Line => [
      { text: `  ${name} `, tone: "muted" },
      { text: bar(window.used, SMALL, window.pace), tone: paceTone(window.used, window.pace) },
      { text: percent(window.used), tone: "base" },
    ],
  })

/** One account's line on the grid; a held or unread one its words from the bar column on. */
const accountLine = (row: Row, grid: Grid, columns: number): Line => {
  const name = label(row.name, columns, 1)
  return Option.match(row.cells, {
    onNone: (): Line => [name, { text: " ", tone: "base" }, ...row.words],
    onSome: (cells): Line => [
      name,
      { text: " ", tone: "base" },
      { text: bar(cells.week.used, BAR, cells.week.pace), tone: paceTone(cells.week.used, cells.week.pace) },
      { text: percent(cells.week.used), tone: "base" },
      ...(grid.duration === 0
        ? []
        : [{ text: Option.match(cells.left, { onNone: () => " ".repeat(grid.duration + 9), onSome: (left) => `  resets ${left.padStart(grid.duration)}` }), tone: "muted" as const }]),
      ...(grid.five ? smallColumn("5h", cells.five) : []),
      ...smallColumn("1mo", cells.month).filter(() => grid.month),
      ...grid.models.flatMap((model) => smallColumn(model, Arr.findFirst(cells.models, ([each]) => each === model).pipe(Option.map(([, read]) => read)))),
    ],
  })
}

/** The pool's week on its accounts read now, on average, against an even pace, in two or three words. */
const poolLine = (pool: string, accounts: ReadonlyArray<PaneAccount>, columns: number, now: number): Line => {
  const name = label(POOL_NAMES[pool] ?? pool, columns)
  const open = accounts.filter((account) => !(account.hold !== undefined && account.hold.until > now))
  const weeks = open.flatMap((account) => Option.toArray(windowOf(account, "7d", now)))
  if (accounts.length > 0 && open.length === 0) return [name, { text: " all held", tone: "danger" }]
  if (weeks.length === 0) return [name, { text: " not read", tone: "muted" }]
  const used = weeks.reduce((sum, week) => sum + week.used, 0) / weeks.length
  const paced = weeks.flatMap((week) => Option.toArray(week.pace))
  const pace = Option.liftPredicate(paced, (all) => all.length > 0).pipe(Option.map((all) => all.reduce((sum, share) => sum + share, 0) / all.length))
  const ahead = used - Option.getOrElse(pace, () => used)
  const verdict = Match.value(ahead).pipe(
    Match.when(() => Option.isNone(pace), (): Span => ({ text: "", tone: "muted" })),
    Match.when((by) => by > 0.1, (): Span => ({ text: "ahead of pace", tone: "warn" })),
    Match.when((by) => by < -0.1, (): Span => ({ text: "under pace", tone: "muted" })),
    Match.orElse((): Span => ({ text: "on pace", tone: "ok" })),
  )
  return [
    name,
    { text: " ", tone: "base" },
    { text: bar(used, BAR, pace), tone: paceTone(used, pace) },
    { text: `${percent(used)} used  `, tone: "base" },
    verdict,
  ]
}

/**
 * The note under an account, when it needs words: a reset of its being worked
 * (asked, claiming or failed), else its newest claim when that failed within a
 * day. Matched by the label the pool's resets carry, the account's short name.
 */
const noteLine = (own: string, resets: Option.Option<PaneResets>, columns: number, now: number): ReadonlyArray<Line> => {
  const worked = Option.flatMap(resets, (read) =>
    Arr.findFirst(read.resets, (reset) => reset.label === own && ["asked", "claiming", "failed"].includes(reset.stage)),
  ).pipe(
    Option.map((reset): Span => {
      const what = `${RESET_NAMES[reset.kind ?? ""] ?? ""} reset`.trim()
      return Match.value(reset.stage).pipe(
        Match.when("asked", (): Span => ({ text: `${what}: waiting on you`, tone: "warn" })),
        Match.when("claiming", (): Span => ({ text: `${what}: claiming`, tone: "muted" })),
        Match.orElse((): Span => ({ text: `${what} failed${reset.message === undefined ? "" : `: ${reset.message}`}`, tone: "warn" })),
      )
    }),
  )
  const failed = Option.flatMap(resets, (read) =>
    Arr.findFirst(Arr.sort(read.claims.filter((claim) => claim.label === own), Order.mapInput(Order.flip(Order.Number), (claim: PaneResets["claims"][number]) => claim.at)), () => true),
  ).pipe(
    Option.filter((claim) => claim.outcome === "failed" && now - claim.at < CLAIM_NEWS_MS),
    Option.map((claim): Span => ({ text: `claim failed${claim.message === undefined ? "" : `: ${claim.message}`}`, tone: "warn" })),
  )
  return Option.toArray(Option.orElse(worked, () => failed)).map((span): Line => [
    { text: " ".repeat(Math.min(columns, 2)), tone: "base" },
    { ...span, text: cut(`↳ ${span.text}`, NOTE_COLUMNS) },
  ])
}

/** Every reset the accounts hold, by kind: `2 Fable 98d · 1 Codex 26d`, the count and the time to the first expiry. */
export const resetsText = (pools: PanePools, now: number): Option.Option<string> => {
  const held = Object.entries(pools).flatMap(([pool, entry]) =>
    entry.accounts.flatMap((account) => {
      const resets = account.reading?.resets
      if (resets === undefined) return []
      const credits = (resets.credits ?? []).filter((credit) => credit.count > 0 && (credit.expiresAt === undefined || credit.expiresAt > now))
      const fallback = pool === "openai" ? "Codex" : (POOL_NAMES[pool] ?? pool)
      return credits.length > 0
        ? credits.map((credit) => ({ name: RESET_NAMES[credit.kind ?? ""] ?? fallback, count: credit.count, expiresAt: credit.expiresAt }))
        : resets.available > 0
          ? [{ name: fallback, count: resets.available, expiresAt: resets.nextExpiresAt }]
          : []
    }),
  )
  const kinds = [...new Set(held.map((reset) => reset.name))]
  const parts = kinds.map((name) => {
    const each = held.filter((reset) => reset.name === name)
    const first = each.flatMap((reset) => (reset.expiresAt === undefined ? [] : [reset.expiresAt]))
    const count = each.reduce((sum, reset) => sum + reset.count, 0)
    return `${count} ${name}${first.length === 0 ? "" : ` ${duration(Math.min(...first) - now)}`}`
  })
  return Option.liftPredicate(parts.join(" · "), (text) => text.length > 0)
}

/** This host's and each peer's new agents still counting on the pace: `new in 10m: mac 0 · workbox 1`; a peer that cannot be read is down. */
export const fleetSpans = (fleet: PaneFleet): Line => [
  { text: `new in ${fleet.settleMinutes}m: `, tone: "muted" },
  { text: `${fleet.host.split(".")[0] ?? fleet.host} ${fleet.starts}`, tone: "base" },
  ...fleet.peers.flatMap((peer): Line => [
    { text: " · ", tone: "muted" },
    peer.missed === undefined ? { text: `${peer.name} ${peer.starts}`, tone: "base" } : { text: `${peer.name} down`, tone: "warn" },
  ]),
]

const ANTIGRAVITY_PREFIX = "antigravity / "
const ANTIGRAVITY_SEP = " · "

const isWhitespaceChar = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v"

const parseAntigravityLine = (line: string): Option.Option<{ readonly group: string; readonly state: string }> => {
  if (!line.startsWith(ANTIGRAVITY_PREFIX)) return Option.none()
  const rest = line.slice(ANTIGRAVITY_PREFIX.length)
  const sep = rest.indexOf(ANTIGRAVITY_SEP)
  if (sep <= 0) return Option.none()
  const group = rest.slice(0, sep)
  const after = rest.slice(sep + ANTIGRAVITY_SEP.length)
  let end = 0
  while (end < after.length && !isWhitespaceChar(after.charAt(end))) end += 1
  if (end === 0) return Option.none()
  return Option.some({ group, state: after.slice(0, end) })
}

/** Antigravity's groups and whether each is limited: `Gemini limited · Claude & GPT open`; none with no group read. */
const antigravitySpans = (read: PaneAntigravity): Option.Option<Line> => {
  const groups = read.lines.flatMap((line) => Option.toArray(parseAntigravityLine(line)))
  return Option.liftPredicate(
    groups.flatMap(({ group, state }, at): Line => [
      ...(at === 0 ? [] : [{ text: " · ", tone: "muted" as const }]),
      { text: `${group} ${state}`, tone: state === "limited" ? "warn" : "base" },
    ]),
    (line) => line.length > 0,
  )
}

/** The panel at `now`, every line at most `width` columns. */
export const panelLines = (reading: Reading, now: number, width: number): ReadonlyArray<Line> => {
  const pools = Option.fromUndefinedOr(reading.pools)
  // The trailing sections, named, before the label column is sized to every name shown.
  const sections: ReadonlyArray<readonly [string, Line]> = [
    ...Option.toArray(Option.flatMap(pools, (read) => resetsText(read, now)).pipe(Option.map((text) => ["Resets", [{ text, tone: "base" }]] as const))),
    ...Option.toArray(Option.fromUndefinedOr(reading.fleet).pipe(Option.map((fleet) => ["Fleet", fleetSpans(fleet)] as const))),
    ...Option.toArray(Option.flatMap(Option.fromUndefinedOr(reading.antigravity), antigravitySpans).pipe(Option.map((spans) => ["Antigravity", spans] as const))),
  ]
  const names = [
    ...sections.map(([name]) => name),
    ...Option.match(pools, {
      onNone: () => [],
      onSome: (read) => Object.entries(read).flatMap(([pool, entry]) => [POOL_NAMES[pool] ?? pool, ...entry.accounts.map((account, index) => ` ${short(account.credentialID, pool, index)}`)]),
    }),
  ]
  const columns = Math.max(LABEL_MIN, Math.min(LABEL_MAX, Math.max(...names.map((name) => name.length))))
  // One grid for every account on the panel, whichever pool it is in.
  const grid = gridOf(Option.match(pools, { onNone: () => [], onSome: (read) => Object.entries(read).flatMap(([pool, entry]) => entry.accounts.map((account, index) => rowOf(account, short(account.credentialID, pool, index), now))) }))
  const age = Option.match(Option.fromUndefinedOr(reading.readAt), {
    onNone: (): Span => ({ text: "loading", tone: "muted" }),
    onSome: (at): Span => ({
      text: `${reading.stale === true ? "stale · " : ""}${now - at < MINUTE ? `${Math.max(0, Math.floor((now - at) / 1000))}s` : duration(now - at)} ago`,
      tone: reading.stale === true ? "warn" : "muted",
    }),
  })
  const title = "Account pool"
  const header: Line = [{ text: title, tone: "title" }, { text: " ".repeat(Math.max(1, width - title.length - age.text.length)), tone: "base" }, age]
  const accounts = Option.match(pools, {
    onNone: (): ReadonlyArray<Line> => [[{ text: "Loading accounts…", tone: "muted" }]],
    onSome: (read): ReadonlyArray<Line> =>
      Object.keys(read).length === 0
        ? [[{ text: "No pool accounts.", tone: "muted" }]]
        : Object.entries(read).flatMap(([pool, entry]) => [
            poolLine(pool, entry.accounts, columns, now),
            ...entry.accounts.flatMap((account, index) => { const name = short(account.credentialID, pool, index); return [accountLine(rowOf(account, name, now), grid, columns), ...noteLine(name, Option.fromUndefinedOr(reading.resets), columns, now)] }),
          ]),
  })
  const rest = sections.map(([name, spans]): Line => [{ ...label(name, columns), tone: "muted" }, { text: " ", tone: "base" }, ...spans])
  return [header, ...accounts, ...rest].map((line) => fit(line, width))
}

/** A line's text, as a frame shows it. */
export const textOf = (line: Line) => line.map((span) => span.text).join("").trimEnd()
