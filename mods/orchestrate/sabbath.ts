// The Sabbath's rest at a place, as orchestrate keeps it: its hours are the one definition every mod shares
// (@dotfiles/decider/sabbath: 15 minutes before Friday's sunset to 15 minutes after Saturday's); here, how a call reads
// it. Over the rest a call is refused with SabbathRest. The place is the one configured by the Sabbath mod, read
// through currentPlace() in @dotfiles/decider/sabbath.
import { dateFormat } from "@dotfiles/decider/date-format"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { AFTER_MS, currentPlace, Place, rest } from "@dotfiles/decider/sabbath"
import { Schema } from "effect"

export { AFTER_MS, BEFORE_MS, currentPlace, Place, rest, sabbath, sunset } from "@dotfiles/decider/sabbath"

const margin = (ms: number): string => {
  if (ms % 60e3 === 0) return `${ms / 60e3} min`
  return `${ms} ms`
}

const dayClockIn = dateFormat("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })

/** A time as the place reads it: `Sat 17:38`. */
export const local = (t: number, place: Place = currentPlace()) => dayClockIn(place.timeZone).format(t)

/** When agent work resumes, if `t` falls in the rest; undefined when work may run. */
export const resumesAt = (t: number, place: Place = currentPlace()): number | undefined => {
  const s = rest(t, place)
  return s.on ? s.end : undefined
}

/** Why agent work waits until `end`. The configured place's dated, zoned time. */
export const explain = (end: number, place: Place = currentPlace()): string =>
  `It is the Sabbath; agent work resumes at ${formatNotificationTime(end, place.timeZone)} (${margin(AFTER_MS)} after sunset, ${place.name}).`

/** Why agent work waits at `t`, or undefined when it may run. */
export const why = (t: number, place: Place = currentPlace()): string | undefined => {
  const end = resumesAt(t, place)
  return end === undefined ? undefined : explain(end, place)
}

/** It is the Sabbath, or the margins around it, at the place: no agent works until `resumesAt`. */
export class SabbathRest extends Schema.TaggedError<SabbathRest>()("SabbathRest", {
  resumesAt: Schema.Number,
  place: Place,
}) {
  /** The Claude Code mod's sentence: when work resumes, and where. */
  get why(): string {
    return explain(this.resumesAt, this.place)
  }
}
