// When a turn ended, as the row under it reads, without rendering: the time in
// the owner's zone (`9:12 PM ET`), then the host's own when its clock reads
// another offset (the workbox runs on UTC: `9:12 PM ET · 02:12 UTC`), with the
// date first once the turn is older than the owner's today (`Nov 16 9:12 PM ET`).
import { dateFormat } from "@dotfiles/opencode-subagents/date-format"
import { Option, Predicate, Schema } from "effect"
import type { MessageTime } from "./session.ts"

export { hostZone } from "@dotfiles/opencode-subagents/date-format"

/** The owner's zone when the prime plugin's `zone` option names none. */
export const OWNER_ZONE = "America/New_York"

const genericNameIn = dateFormat("en-US", { timeZoneName: "shortGeneric" })
const shortNameIn = dateFormat("en-US", { timeZoneName: "short" })
const offsetIn = dateFormat("en-US", { timeZoneName: "longOffset" })
const dayIn = dateFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" })
const dateIn = dateFormat("en-US", { month: "short", day: "numeric" })
const ownerClockIn = dateFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true })
const hostClockIn = dateFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })

/** What `format` calls `zone`, its own zone, at `at` (ms). */
const nameOf = (format: Intl.DateTimeFormat, zone: string, at: number) =>
  Option.getOrElse(
    Option.map(Option.fromNullishOr(format.formatToParts(at).find((each) => each.type === "timeZoneName")), (found) => found.value),
    () => zone,
  )

/** A zone's short name at `at`: the generic one where it is short (`ET`, `PT`), else the standard one (`UTC`, `GMT+5:30`). */
const zoneLabel = (zone: string, at: number) =>
  Option.getOrElse(
    Option.liftPredicate(nameOf(genericNameIn(zone), zone, at), (generic) => /^[A-Z]{1,4}$/.test(generic)),
    () => nameOf(shortNameIn(zone), zone, at),
  )

/** The zone's offset from UTC at `at`, as `longOffset` writes it (`GMT-05:00`). */
const offset = (zone: string, at: number) => nameOf(offsetIn(zone), zone, at)

/** The calendar day of `at` in `zone`. */
const day = (zone: string, at: number) => dayIn(zone).format(at)

/**
 * The row's text for a turn that ended at `ended` (ms), read at `now` (ms), in
 * the owner's zone `owner` and the host's zone `host` (IANA names).
 */
export function turnTime(ended: number, now: number, owner: string, host: string): string {
  const date = Option.match(Option.liftPredicate(ended, () => day(owner, ended) !== day(owner, now)), {
    onNone: () => "",
    onSome: (at) => `${dateIn(owner).format(at)} `,
  })
  // ICU puts a narrow no-break space before AM/PM; the row reads a plain one.
  const ownerTime = ownerClockIn(owner).format(ended).replaceAll("\u202f", " ")
  const shown = `${date}${ownerTime} ${zoneLabel(owner, ended)}`
  if (offset(owner, ended) === offset(host, ended)) return shown
  const hostTime = hostClockIn(host).format(ended)
  return `${shown} · ${hostTime} ${zoneLabel(host, ended)}`
}

/**
 * The row under a step that ended its turn: none while a retry is pending (the
 * turn goes on), else its time from the step's completion, or its start when an
 * interrupted step has none.
 */
export const turnEnd = (step: { readonly time: MessageTime; readonly retry?: unknown }, now: number, owner: string, host: string): Option.Option<string> =>
  Option.map(
    Option.liftPredicate(step, (each) => Predicate.isUndefined(each.retry)),
    (each) => turnTime(Option.getOrElse(Option.fromNullishOr(each.time.completed), () => each.time.created), now, owner, host),
  )

/** The row as a frame's line reads it: `turnTime`'s text, right-aligned. */
export const TURN_TIME_ROW = /^ +(?:[A-Z][a-z]{2} \d{1,2} )?\d{1,2}:\d{2} [AP]M [A-Z][A-Za-z+\-:\d]*(?: · \d{2}:\d{2} [A-Z][A-Za-z+\-:\d]*)?$/

/** A frame's line with the row, whose wall time differs from run to run, as `<turn-time>`; any other line as it is. */
export const maskTurnTime = (line: string): string => line.replace(TURN_TIME_ROW, "<turn-time>")

/** As `maskTurnTime`, but the mask keeps the row's right edge: a row drawn anywhere but the right reads differently. */
export const maskTurnTimeInPlace = (line: string): string => line.replace(TURN_TIME_ROW, (row) => "<turn-time>".padStart(row.length))

const Options = Schema.Struct({ zone: Schema.String })

/** The owner's zone from the prime plugin's options: `zone` when it names a zone this host knows, else `OWNER_ZONE`. */
export const ownerZone = (options: { readonly zone?: unknown }): string =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Options)(options).pipe(
      Option.map((decoded) => decoded.zone),
      Option.filter((zone) => Option.isSome(Option.liftThrowable(() => new Intl.DateTimeFormat("en-US", { timeZone: zone }))())),
    ),
    () => OWNER_ZONE,
  )
