// The Sabbath's rest at a place, as orchestrate keeps it: its hours are the one definition every mod shares
// (@dotfiles/decider/sabbath: Friday's sunset to 30 minutes after Saturday's); here, how a call reads it. Over the rest
// a call is refused with SabbathRest.
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { KNOWLTON, Place, rest } from "@dotfiles/decider/sabbath"
import { Schema } from "effect"

export { AFTER_MS, KNOWLTON, Place, rest, sabbath, sunset } from "@dotfiles/decider/sabbath"

/** A time as the place reads it: `Sat 17:38`. */
export const local = (t: number, place: Place = KNOWLTON) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: place.timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(t)

/** When agent work resumes, if `t` falls in the rest; undefined when work may run. */
export const resumesAt = (t: number, place: Place = KNOWLTON): number | undefined => {
  const s = rest(t, place)
  return s.on ? s.end : undefined
}

/** Why agent work waits until `end`. The configured place's dated, zoned time. */
export const explain = (end: number, place: Place = KNOWLTON): string =>
  `It is the Sabbath; agent work resumes at ${formatNotificationTime(end, place.timeZone)} (30 min after sunset, ${place.name}).`

/** Why agent work waits at `t`, or undefined when it may run. */
export const why = (t: number, place: Place = KNOWLTON): string | undefined => {
  const end = resumesAt(t, place)
  return end === undefined ? undefined : explain(end, place)
}

/** It is the Sabbath, or the half hour after it, at the place: no agent works until `resumesAt`. */
export class SabbathRest extends Schema.TaggedError<SabbathRest>()("SabbathRest", {
  resumesAt: Schema.Number,
  place: Place,
}) {
  /** The Claude Code mod's sentence: when work resumes, and where. */
  get why(): string {
    return explain(this.resumesAt, this.place)
  }
}
