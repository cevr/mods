import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { KNOWLTON, Place, currentPlace, resetPlace } from "@dotfiles/decider/sabbath"
import { configureFromOptions, placeOf } from "./options.ts"

const LISBON: Place = { name: "Lisbon", lat: 38.7167, lon: -9.1333, timeZone: "Europe/Lisbon" }

const failed = async (raw: unknown): Promise<string> => {
  const error = await Effect.runPromise(Effect.flip(placeOf(raw)))
  return error.message
}

describe("the Sabbath mod's place option", () => {
  test("absent options are Knowlton, QC", async () => {
    resetPlace()
    expect(await Effect.runPromise(placeOf(undefined))).toEqual(KNOWLTON)
    expect(await Effect.runPromise(placeOf({}))).toEqual(KNOWLTON)
    expect(currentPlace()).toEqual(KNOWLTON)
  })

  test("a place is read from the plugin options as { name, lat, lon, timeZone }, or under its place key", async () => {
    resetPlace()
    expect(await Effect.runPromise(placeOf(LISBON))).toEqual(LISBON)
    expect(await Effect.runPromise(placeOf({ place: LISBON }))).toEqual(LISBON)
    resetPlace()
    expect(await Effect.runPromise(configureFromOptions(LISBON))).toEqual(LISBON)
    expect(currentPlace()).toEqual(LISBON)
    resetPlace()
  })

  test("an invalid place fails loudly, naming the field, and never falls back to Knowlton", async () => {
    resetPlace()
    expect(await failed({ ...LISBON, lat: 95 })).toContain("lat")
    expect(await failed({ ...LISBON, lat: Number.NaN })).toContain("lat")
    expect(await failed({ ...LISBON, lon: -181 })).toContain("lon")
    expect(await failed({ ...LISBON, timeZone: "Mars/Olympus" })).toContain("timeZone")
    expect(await failed({ ...LISBON, name: "" })).toContain("name")
    expect(await failed({ name: "Lisbon", lon: -9.1, timeZone: "Europe/Lisbon" })).toContain("lat")
    expect(await failed({ place: { ...LISBON, lat: 95 } })).toContain("lat")
    expect(await failed("Lisbon")).toContain("place")
    expect(currentPlace()).toEqual(KNOWLTON)
  })

  test("configuring a valid place sets the one accessor every consumer reads", async () => {
    resetPlace()
    await Effect.runPromise(configureFromOptions({ place: LISBON }))
    expect(currentPlace()).toEqual(LISBON)
    const exit = await Effect.runPromiseExit(configureFromOptions({ ...LISBON, lat: -100 }))
    expect(exit._tag).toBe("Failure")
    expect(currentPlace()).toEqual(LISBON)
    resetPlace()
  })
})
