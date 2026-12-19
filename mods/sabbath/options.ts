// The Sabbath plugin's place option: the fields { name, lat, lon, timeZone } themselves (or under `place`), validated
// by the one Place schema. Absent options are Knowlton, QC; a malformed place stops the plugin at load, naming the field.
import { Effect, Schema } from "effect"
import { configurePlace, defaultPlace, Place } from "@dotfiles/decider/sabbath"

/** The plugin's options do not name a valid place. */
export class InvalidPlace extends Schema.TaggedError<InvalidPlace>()("InvalidPlace", { message: Schema.String }) {}

const decodePlace = Schema.decodeUnknownEffect(Place)
const failed = (error: { readonly message: string }) => new InvalidPlace({ message: `dotfiles-opencode.sabbath: invalid place: ${error.message}` })
const placeKeys = ["name", "lat", "lon", "timeZone"] as const

/** The place the options name, or why they do not: absent is Knowlton, a bad field is named, never a silent fallback. */
export const placeOf = (raw: unknown): Effect.Effect<Place, InvalidPlace> => {
  if (raw === undefined || raw === null) return Effect.succeed(defaultPlace())
  if (typeof raw === "object" && !Array.isArray(raw) && "place" in raw && (raw as { place?: unknown }).place !== undefined)
    return decodePlace((raw as { place: unknown }).place).pipe(Effect.mapError(failed))
  if (typeof raw === "object" && !Array.isArray(raw) && !placeKeys.some((key) => key in raw)) return Effect.succeed(defaultPlace())
  return decodePlace(raw).pipe(Effect.mapError(failed))
}

/** Read the place from the plugin's options and configure the one accessor every consumer reads. */
export const configureFromOptions = (raw: unknown): Effect.Effect<Place, InvalidPlace> =>
  placeOf(raw).pipe(
    Effect.tap((place) =>
      Effect.sync(() => {
        configurePlace(place)
      }),
    ),
  )
