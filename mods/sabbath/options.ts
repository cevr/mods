// The Sabbath plugin's place option: the fields { name, lat, lon, timeZone } themselves (or under `place`), validated
// by the one Place schema. Absent options are Knowlton, QC; a malformed place stops the plugin at load, naming the field.
import { Effect, Option, Schema } from "effect"
import { configurePlace, defaultPlace, Place } from "@dotfiles/decider/sabbath"

/** The plugin's options do not name a valid place. */
export class InvalidPlace extends Schema.TaggedError<InvalidPlace>()("InvalidPlace", { message: Schema.String }) {}

/** A plugin option value: a place, a `{ place }` object, or any JSON value the decoder checks. */
export type PlaceOption = Place | { readonly place: Place } | Schema.Json

const NestedPlace = Schema.Struct({ place: Place })
const decodeNested = Schema.decodeUnknownEffect(NestedPlace)
const decodePlace = Schema.decodeUnknownEffect(Place)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const failed = (error: { readonly message: string }) => new InvalidPlace({ message: `dotfiles-opencode.sabbath: invalid place: ${error.message}` })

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
  return decoded.pipe(Effect.mapError(failed))
}

/** Read the place from the plugin's options and configure the one accessor every consumer reads. */
export const configureFromOptions = (raw?: PlaceOption): Effect.Effect<Place, InvalidPlace> =>
  placeOf(raw).pipe(
    Effect.tap((place) =>
      Effect.sync(() => {
        configurePlace(place)
      }),
    ),
  )
