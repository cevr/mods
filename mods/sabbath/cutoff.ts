// The hard cutoff at rest start: a turn still running when the rest begins is interrupted, recorded as interrupted by
// the Sabbath (not failed), and continues by itself at rest end. An owner's typed message is never refused or delayed.
import { Option } from "effect"
import { Place } from "@dotfiles/decider/sabbath"
import type { SessionView } from "./service.ts"
import { dayClock, running } from "./window.ts"

/** The sessions whose turn was running at `restStart` (it started at or before the rest began). */
export const restStartTurns = (sessions: ReadonlyArray<SessionView>, restStart: number): ReadonlyArray<SessionView> =>
  sessions.filter((session) => {
    if (!running(session)) return false
    const busy = Option.fromUndefinedOr(session.time.busy)
    if (Option.isNone(busy)) return false
    return busy.value <= restStart
  })

/** What the continued turn reads at rest end. */
export const resumeText = (restEnd: number, place: Place): string =>
  `The Sabbath has ended (${dayClock(restEnd, place)} at ${place.name}). Continue the turn it interrupted.`
