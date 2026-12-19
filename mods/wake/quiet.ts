// The Sabbath's quiet for wakes: while the rest is on (mods/orchestrate/sabbath.ts,
// @dotfiles/decider/sabbath), a mode-"wake" fire whose session is idle starts
// no turn; it is kept and fires one minute after the rest ends, coalesced with
// the session's other wakes that came due over it.
import { KNOWLTON, type Place, rest } from "@dotfiles/decider/sabbath"

/** How long after the rest's end a kept wake fires. */
export const QUIET_AFTER_MS = 60_000

/** When the rest at `now` ends and kept wakes fire, or undefined when work may run now. */
export const quietReleaseAt = (now: number, place: Place = KNOWLTON): number | undefined => {
  const span = rest(now, place)
  return span.on ? span.end + QUIET_AFTER_MS : undefined
}

/** Whether a fire of `mode` for a session that is idle (or busy) is kept over the rest. */
export const quietHolds = (now: number, mode: "wake" | "notify", busy: boolean, place: Place = KNOWLTON): boolean =>
  mode === "wake" && !busy && quietReleaseAt(now, place) !== undefined
