import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { KNOWLTON, Place, currentPlace, resetPlace } from "@dotfiles/decider/sabbath"
import { configureFromOptions, placeOf, type PlaceOption } from "./options.ts"

const LISBON: Place = { name: "Lisbon", lat: 38.7167, lon: -9.1333, timeZone: "Europe/Lisbon" }

const withDefault = <A, E>(body: Effect.Effect<A, E>) =>
  Effect.sync(resetPlace).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

const failed = (raw?: PlaceOption) => Effect.flip(placeOf(raw)).pipe(Effect.map((error) => error.message))

describe("the Sabbath mod's place option", () => {
  it.effect("absent options are Knowlton, QC", () =>
    withDefault(
      Effect.gen(function* () {
        expect(yield* placeOf()).toEqual(KNOWLTON)
        expect(yield* placeOf({})).toEqual(KNOWLTON)
        expect(currentPlace()).toEqual(KNOWLTON)
      }),
    ),
  )

  it.effect("a place is read from the plugin options as { name, lat, lon, timeZone }, or under its place key", () =>
    withDefault(
      Effect.gen(function* () {
        expect(yield* placeOf(LISBON)).toEqual(LISBON)
        expect(yield* placeOf({ place: LISBON })).toEqual(LISBON)
        resetPlace()
        expect(yield* configureFromOptions(LISBON)).toEqual(LISBON)
        expect(currentPlace()).toEqual(LISBON)
      }),
    ),
  )

  it.effect("an invalid place fails loudly, naming the field, and never falls back to Knowlton", () =>
    withDefault(
      Effect.gen(function* () {
        expect(yield* failed({ ...LISBON, lat: 95 })).toContain("lat")
        expect(yield* failed({ ...LISBON, lat: Number.NaN })).toContain("lat")
        expect(yield* failed({ ...LISBON, lon: -181 })).toContain("lon")
        expect(yield* failed({ ...LISBON, timeZone: "Mars/Olympus" })).toContain("timeZone")
        expect(yield* failed({ ...LISBON, name: "" })).toContain("name")
        expect(yield* failed({ name: "Lisbon", lon: -9.1, timeZone: "Europe/Lisbon" })).toContain("lat")
        expect(yield* failed({ place: { ...LISBON, lat: 95 } })).toContain("lat")
        expect(yield* failed("Lisbon")).toContain("place")
        expect(currentPlace()).toEqual(KNOWLTON)
      }),
    ),
  )

  it.effect("configuring a valid place sets the one accessor every consumer reads", () =>
    withDefault(
      Effect.gen(function* () {
        yield* configureFromOptions({ place: LISBON })
        expect(currentPlace()).toEqual(LISBON)
        const exit = yield* Effect.exit(configureFromOptions({ ...LISBON, lat: -100 }))
        expect(exit._tag).toBe("Failure")
        expect(currentPlace()).toEqual(LISBON)
      }),
    ),
  )
})
