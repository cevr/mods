// The Sabbath mod's one tick: notices in the hour before the rest, the hard cutoff at its start, and opening what was
// interrupted at its end. Every mark is durable (the host's storage), so a restart in the hour before or during the rest
// sends one notice and resumes one turn. No tick is ever more than a minute away.
import { Clock, Duration, Effect } from "effect"
import { currentPlace, rest } from "@dotfiles/decider/sabbath"
import { resumeText, restStartTurns } from "./cutoff.ts"
import { SabbathHost } from "./service.ts"
import { activeRoots, nextDelay, upcomingNotice } from "./window.ts"

const NOTICE_PREFIX = "notice:"
const CUTOFF_PREFIX = "cutoff:"
const CUTOFF_DONE_PREFIX = "cutoffDone:"

/** The storage key marking one session's notice for one rest (one week). */
export const noticeKey = (restStart: number, sessionID: string): string => `${NOTICE_PREFIX}${restStart}:${sessionID}`
/** The storage key marking a session's interrupted turn, to continue at its rest's end. */
export const cutoffKey = (sessionID: string): string => `${CUTOFF_PREFIX}${sessionID}`
/** The storage key marking that the cutoff pass for one rest ran (a restart during the rest does not pass again). */
const cutoffDoneKey = (restStart: number): string => `${CUTOFF_DONE_PREFIX}${restStart}`

interface CutoffMark {
  readonly sessionID: string
  readonly restStart: number
  readonly restEnd: number
  readonly at: number
  readonly by: "sabbath"
  readonly outcome: "interrupted"
}

const decodeCutoff = (value: unknown): CutoffMark | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.sessionID !== "string" ||
    typeof record.restStart !== "number" ||
    typeof record.restEnd !== "number" ||
    typeof record.at !== "number"
  )
    return undefined
  return { sessionID: record.sessionID, restStart: record.restStart, restEnd: record.restEnd, at: record.at, by: "sabbath", outcome: "interrupted" }
}

/** What one tick did. */
export interface TickReport {
  readonly noticed: ReadonlyArray<string>
  readonly interrupted: ReadonlyArray<string>
  readonly resumed: ReadonlyArray<string>
  readonly nextInMs: number
}

/** One pass at `now`: the notice due, the cutoff within the minute of rest start, and the opening at rest end. */
export const tick = (now: number): Effect.Effect<TickReport, never, SabbathHost> =>
  Effect.gen(function* () {
    const host = yield* SabbathHost
    const place = currentPlace()
    const noticed: Array<string> = []
    const interrupted: Array<string> = []
    const resumed: Array<string> = []

    // The notice: one hour before rest start, once per active root session for this rest, across restarts.
    const upcoming = upcomingNotice(now, place)
    if (now >= upcoming.noticeAt && now < upcoming.restStart) {
      const sessions = yield* host.sessions
      for (const session of activeRoots(sessions, now)) {
        const key = noticeKey(upcoming.restStart, session.id)
        if ((yield* host.storage.get(key)) !== undefined) continue
        const armed = yield* host.notify(session.id, upcoming.text).pipe(Effect.catchCause(() => Effect.succeed(false)))
        if (!armed) continue
        yield* host.storage.set(key, { restStart: upcoming.restStart, sessionID: session.id, at: now })
        noticed.push(session.id)
      }
    }

    // The hard cutoff: once per rest, at its start (or the first tick after when the server was blocked or away),
    // interrupt the turns already running then. A turn the owner starts later has a busy time past rest start and is left alone.
    const window = rest(now, place)
    if (window.on && (yield* host.storage.get(cutoffDoneKey(window.start))) === undefined) {
      const sessions = yield* host.sessions
      for (const session of restStartTurns(sessions, window.start)) {
        if ((yield* host.storage.get(cutoffKey(session.id))) !== undefined) continue
        const did = yield* host.interrupt(session.id).pipe(Effect.catchCause(() => Effect.succeed(false)))
        if (!did) continue
        yield* host.storage.set(cutoffKey(session.id), {
          sessionID: session.id,
          restStart: window.start,
          restEnd: window.end,
          at: now,
          by: "sabbath",
          outcome: "interrupted",
        })
        interrupted.push(session.id)
      }
      yield* host.storage.set(cutoffDoneKey(window.start), { restStart: window.start, at: now })
    }

    // The opening at rest end (and after a restart past it): continue every turn the Sabbath interrupted.
    for (const row of yield* host.storage.scan(CUTOFF_PREFIX)) {
      const mark = decodeCutoff(row.value)
      if (mark === undefined || mark.restEnd > now) continue
      const done = yield* host
        .resume(mark.sessionID, resumeText(mark.restEnd, place), {
          source: "sabbath",
          kind: "resume",
          restStart: mark.restStart,
          restEnd: mark.restEnd,
        })
        .pipe(
          Effect.catchCause((cause) => Effect.as(Effect.logWarning("sabbath: an interrupted turn could not be continued", { cause }), false)),
        )
      if (!done) continue
      yield* host.storage.remove(row.key)
      resumed.push(mark.sessionID)
    }

    return { noticed, interrupted, resumed, nextInMs: nextDelay(now, place) }
  })

/** The plugin's loop: tick at once, then at most a minute later, for the server's life. */
export const run: Effect.Effect<never, never, SabbathHost> = Effect.gen(function* () {
  while (true) {
    const now = yield* Clock.currentTimeMillis
    const report = yield* tick(now)
    yield* Effect.sleep(Duration.millis(Math.max(1, Math.min(report.nextInMs, 60_000))))
  }
})
