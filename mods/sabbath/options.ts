// The Sabbath plugin's place option: the fields { name, lat, lon, timeZone } themselves (or under `place`), validated
// by the one Place schema. Absent options are Knowlton, QC; a malformed place stops the plugin at load, naming the field.
import { Effect } from "effect"
import { configurePlace, InvalidPlace, placeOf, type Place, type PlaceOption } from "@dotfiles/decider/sabbath"

export { InvalidPlace, placeOf, type PlaceOption } from "@dotfiles/decider/sabbath"

/** Read the place from the plugin's options and configure the one accessor every consumer reads. */
export const configureFromOptions = (raw?: PlaceOption): Effect.Effect<Place, InvalidPlace> =>
  placeOf(raw).pipe(
    Effect.tap((place) =>
      Effect.sync(() => {
        configurePlace(place)
      }),
    ),
  )
