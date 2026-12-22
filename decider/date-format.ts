// The date formatters the decider kit, orchestrate and the Sabbath mod write a clock time with, each built once: building an
// Intl.DateTimeFormat loads the locale's resources and costs about 180 times what formatting with it does, and rows
// and views format thousands of times. A file names its format once, at its top, and asks it for a zone's formatter
// at each call:
//
//   const clockIn = dateFormat("en-US", { hour: "numeric", minute: "2-digit" })
//   clockIn("America/New_York").format(t)
//
// The import fences let no one file reach every mod that needs this, so decider/, mods/digest/ and mods/subagents/
// each hold the same date-format.ts, with no imports; one law holds all three (mods/prime/tui/date-formatters.test.ts).

/** How many zones one format keeps a formatter for: a host reads a handful. One more starts it again from none. */
export const ZONES_KEPT = 32

/** The host's own zone now: TZ when set, else the system's. */
export const hostZone = (): string => Temporal.Now.timeZoneId()

/**
 * The format `options` of `locale`, as a function from a zone (IANA name; the host's own by default, read at each
 * call) to its formatter. A zone the runtime does not know throws a RangeError, as the constructor does.
 */
export const dateFormat = (locale: string, options: Intl.DateTimeFormatOptions) => {
  const kept = new Map<string, Intl.DateTimeFormat>()
  return (timeZone: string = hostZone()): Intl.DateTimeFormat => {
    const had = kept.get(timeZone)
    if (had) return had
    const made = new Intl.DateTimeFormat(locale, { ...options, timeZone })
    if (kept.size >= ZONES_KEPT) kept.clear()
    kept.set(timeZone, made)
    return made
  }
}
