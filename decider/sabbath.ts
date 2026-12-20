// The Sabbath at a place: from sunset on Friday to sunset on Saturday, its days counted in the place's time zone, and
// the rest around it (BEFORE_MS before Friday's sunset to AFTER_MS after Saturday's sunset, when no agent works). A copy
// of the Claude Code sabbath mod's pure part (dotfiles claude/mods/sabbath/hooks/sabbath.ts), so both hosts keep the same
// hours. The one definition every mod shares: orchestrate refuses agent work over the rest (mods/orchestrate/sabbath.ts),
// the pool paces a week over the working time around it (mods/pool/working-time.ts). The Sabbath mod configures the
// place in the server; every process reads it through the package entry's currentPlace() (decider/sabbath-config).
import { DateTime, Effect, Option, Schema } from "effect"

const validTimeZone = Schema.makeFilter<string>((timeZone) => Option.isSome(DateTime.zoneMakeNamed(timeZone)), {
  message: "must be an IANA time zone",
})

/** Where the Sabbath is kept: its coordinates for sunset, its time zone for the days. */
export const Place = Schema.Struct({
  name: Schema.NonEmptyString,
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lon: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  timeZone: Schema.String.check(validTimeZone),
})
export interface Place extends Schema.Schema.Type<typeof Place> {}

/** The owner's location, the default when no place is configured. */
export const KNOWLTON: Place = { name: "Knowlton, QC", lat: 45.2167, lon: -72.5167, timeZone: "America/Toronto" }

/** The plugin's options do not name a valid place. */
export class InvalidPlace extends Schema.TaggedError<InvalidPlace>()("InvalidPlace", { message: Schema.String }) {}

/** A plugin option value: a place, a `{ place }` object, or any JSON value the decoder checks. */
export type PlaceOption = Place | { readonly place: Place } | Schema.Json

const NestedPlace = Schema.Struct({ place: Place })
const decodeNested = Schema.decodeUnknownEffect(NestedPlace)
const decodePlace = Schema.decodeUnknownEffect(Place)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const failedPlace = (error: { readonly message: string }) => new InvalidPlace({ message: `dotfiles-opencode.sabbath: invalid place: ${error.message}` })

/** The place the options name, or why they do not: absent is Knowlton, a bad field is named, never a silent fallback. */
export const placeOf = (raw?: PlaceOption): Effect.Effect<Place, InvalidPlace> => {
  const given = Option.fromUndefinedOr(raw)
  if (Option.isNone(given)) return Effect.succeed(defaultPlace())
  const record = decodeRecord(given.value)
  if (Option.isSome(record) && Object.keys(record.value).length === 0) return Effect.succeed(defaultPlace())
  const nested = Option.isSome(record) && Object.keys(record.value).includes("place")
  const decoded = Effect.gen(function* () {
    if (nested) {
      const found = yield* decodeNested(given.value)
      return found.place
    }
    return yield* decodePlace(given.value)
  })
  return decoded.pipe(Effect.mapError(failedPlace))
}

// The one configured place every consumer reads, shared by every copy of the decider in the process (the OpenCode
// server loads each mod as its own plugin, and the Sabbath mod sets it from its options).
const PLACE_KEY = Symbol.for("dotfiles.decider.sabbath.place")
// Decoded once per stored value: rest(now) asks on every clock step, and the time-zone check is not free.
const decodeStored = Schema.decodeUnknownOption(Place)
const decodedPlaces = new WeakMap<WeakKey, Option.Option<Place>>()
const decodedOnce = (value: WeakKey): Option.Option<Place> =>
  Option.getOrElse(Option.fromUndefinedOr(decodedPlaces.get(value)), () => {
    const place = decodeStored(value)
    decodedPlaces.set(value, place)
    return place
  })
const storedPlace = (): Option.Option<Place> =>
  Option.match(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, PLACE_KEY)), {
    onNone: () => Option.none(),
    onSome: (descriptor) => decodedOnce(descriptor.value),
  })
const writeStored = (value: {} | Place): void => {
  Object.defineProperty(globalThis, PLACE_KEY, { value, configurable: true, writable: true })
}

/** The default place when none is configured: Knowlton, QC. */
export const defaultPlace = (): Place => KNOWLTON

/** The place configured in this process (the Sabbath mod's options), if any. */
export const configuredPlace = (): Option.Option<Place> => storedPlace()

/** The place configured in this process, or Knowlton, QC when none is configured (the pure default; the package entry reads the config). */
export const currentPlace = (): Place => Option.getOrElse(storedPlace(), () => KNOWLTON)

/** Set the place every consumer reads; the Sabbath mod calls this once at load from its options. */
export const configurePlace = (place: Place): void => {
  writeStored(place)
}

/** Forget the configured place, back to the default: tests only. */
export const resetPlace = (): void => {
  writeStored({})
}

/** Whether `t` falls in a Sabbath (or its rest), and when the current or next one starts and ends. */
export interface Span {
  readonly on: boolean
  readonly start: number
  readonly end: number
}

/** How long before Friday's sunset the rest starts: 15 minutes. */
export const BEFORE_MS = 15 * 60e3
/** How long after Saturday's sunset the rest ends: 15 minutes. */
export const AFTER_MS = 15 * 60e3

const DAY = 864e5
const rad = Math.PI / 180

/** Sunset on a calendar day at a place, in ms (the sunrise equation; within a few minutes). */
export function sunset(y: number, m: number, d: number, place: Pick<Place, "lat" | "lon">): number {
  const julian = Date.UTC(y, m - 1, d) / DAY + 2440587.5
  const n = Math.ceil(julian - 2451545 + 0.0008)
  const mean = n - place.lon / 360
  const anomaly = (357.5291 + 0.98560028 * mean) % 360
  const center =
    1.9148 * Math.sin(anomaly * rad) + 0.02 * Math.sin(2 * anomaly * rad) + 0.0003 * Math.sin(3 * anomaly * rad)
  const longitude = (anomaly + center + 180 + 102.9372) % 360
  const transit = 2451545 + mean + 0.0053 * Math.sin(anomaly * rad) - 0.0069 * Math.sin(2 * longitude * rad)
  const declination = Math.asin(Math.sin(longitude * rad) * Math.sin(23.4397 * rad))
  const hour = Math.acos(
    (Math.sin(-0.833 * rad) - Math.sin(place.lat * rad) * Math.sin(declination)) /
      (Math.cos(place.lat * rad) * Math.cos(declination)),
  )
  return (transit + hour / rad / 360 - 2440587.5) * DAY
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

// One formatter per time zone: building one costs far more than using it, and the pool's pace reads the day often.
const dayFormats = new Map<string, Intl.DateTimeFormat>()
const dayFormat = (timeZone: string) =>
  Option.getOrElse(Option.fromUndefinedOr(dayFormats.get(timeZone)), () => {
    const made = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", weekday: "short" })
    dayFormats.set(timeZone, made)
    return made
  })

/** The calendar day at `t` in the place's time zone, with its weekday (0 is Sunday). */
function localDay(t: number, timeZone: string) {
  const parts = Object.fromEntries(
    dayFormat(timeZone)
      .formatToParts(t)
      .map((p) => [p.type, p.value]),
  )
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    weekday: WEEKDAYS.indexOf(parts.weekday!),
  }
}

/** The day `k` days after y-m-d. */
const shift = (y: number, m: number, d: number, k: number) => {
  const at = DateTime.toPartsUtc(DateTime.makeUnsafe(Date.UTC(y, m - 1, d + k)))
  return [at.year, at.month, at.day] as const
}

/** Days from the local day to this week's Friday: the coming one, or yesterday's on a Saturday. */
const toFriday = (weekday: number) => Option.getOrElse(Option.as(Option.liftPredicate(weekday, (day) => day === 6), -1), () => 5 - weekday)

/** Whether `t` falls in the Sabbath, and when the current or next one starts and ends. */
export function sabbath(t: number, place: Place = currentPlace()): Span {
  const { y, m, d, weekday } = localDay(t, place.timeZone)
  const friday = shift(y, m, d, toFriday(weekday))
  const start = sunset(...friday, place)
  const end = sunset(...shift(...friday, 1), place)
  if (t < end) return { on: t >= start, start, end } satisfies Span
  // Past Saturday's sunset: the next Sabbath is a week on.
  const next = shift(...friday, 7)
  return { on: false, start: sunset(...next, place), end: sunset(...shift(...next, 1), place) } satisfies Span
}

/**
 * The rest at `t`: from BEFORE_MS before Friday's sunset to AFTER_MS after Saturday's sunset, when no agent works.
 * `start` and `end` are that window's; off the rest, they are the next window's.
 */
export function rest(t: number, place: Place = currentPlace()): Span {
  const s = sabbath(t - AFTER_MS, place)
  if (t >= s.start - BEFORE_MS && t < s.end + AFTER_MS) return { on: true, start: s.start - BEFORE_MS, end: s.end + AFTER_MS } satisfies Span
  const n = sabbath(t, place)
  return { on: false, start: n.start - BEFORE_MS, end: n.end + AFTER_MS } satisfies Span
}
