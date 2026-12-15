// The lifetime table is data: these pin today's defaults, so a unit that changes one changes this test with it.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Match, Option } from "effect"
import { Choice, chooseLifetime, chosenLifetime, DEFAULTS, defaultLifetime, grownLifetime, LIFETIME_MS, OFFERED, roleLifetime } from "./lifetimes.ts"

const FIVE = Option.some<"5m" | "1h">("5m")

describe("the cache lifetime table", () => {
  test("today's defaults: Anthropic's roles write 5 minutes, the main session keeps the provider's (daily's hour); no other provider has one", () => {
    expect(DEFAULTS).toEqual({ anthropic: { main: Option.none<"5m" | "1h">(), implementor: FIVE, verifier: FIVE, worker: FIVE } })
    expect([roleLifetime("implementor"), roleLifetime("verifier"), roleLifetime("worker")]).toEqual([FIVE, FIVE, FIVE])
    expect([defaultLifetime("anthropic", "main"), defaultLifetime("openai", "worker")]).toEqual([Option.none(), Option.none()])
  })

  test("only Anthropic offers a choice: 5 minutes or an hour", () => {
    expect(OFFERED).toEqual({ anthropic: ["5m", "1h"] })
    expect(chooseLifetime("anthropic", "1h")).toEqual(Choice.cases.Chosen.make({ lifetime: "1h" }))
    expect(chooseLifetime("anthropic", "5m")).toEqual(Choice.cases.Chosen.make({ lifetime: "5m" }))
  })

  test("an unsupported value is refused, naming the supported ones", () => {
    expect(chooseLifetime("anthropic", "2h")).toEqual(
      Choice.cases.Unoffered.make({ asked: "2h", providerID: "anthropic", offered: ["5m", "1h"], message: 'cacheLifetime "2h" is not offered by anthropic; it offers "5m" or "1h".' }),
    )
    expect(chooseLifetime("openai", "1h")).toEqual(
      Choice.cases.Unoffered.make({ asked: "1h", providerID: "openai", offered: [], message: 'cacheLifetime "1h": openai offers no choice of cache lifetime; leave it out.' }),
    )
  })

  test("a session's chosen lifetime is read from its metadata, nothing else", () => {
    expect([chosenLifetime({ cacheTTL: "1h" }), chosenLifetime({ cacheTTL: "2h" }), chosenLifetime({})]).toEqual([Option.some("1h"), Option.none(), Option.none()])
  })
})

const DAY = [
  { role: "implementor", from: 0, to: 80_000, fiveMinutes: 3.08, keepWarm: 2.62, hour: 3.02 },
  { role: "implementor", from: 80_000, to: 200_000, fiveMinutes: 28.96, keepWarm: 23.98, hour: 23.21 },
  { role: "implementor", from: 200_000, to: 1_000_000, fiveMinutes: 255.58, keepWarm: 232.87, hour: 225.43 },
  { role: "verifier", from: 0, to: 80_000, fiveMinutes: 0.98, keepWarm: 0.95, hour: 1.14 },
  { role: "verifier", from: 80_000, to: 200_000, fiveMinutes: 31.08, keepWarm: 27.91, hour: 29.87 },
  { role: "verifier", from: 200_000, to: 1_000_000, fiveMinutes: 49.78, keepWarm: 44.17, hour: 41.8 },
  { role: "worker", from: 200_000, to: 1_000_000, fiveMinutes: 4.37, keepWarm: 3.77, hour: 4.2 },
] as const

/** The lifetime a session of `role` at `tokens` writes at its next paid write on Anthropic. */
const earned = (role: string, tokens: number): "5m" | "1h" =>
  Match.value(Option.exists(grownLifetime("anthropic", role), (grown) => tokens >= grown.atTokens && grown.lifeMs === LIFETIME_MS["1h"])).pipe(
    Match.when(true, () => "1h" as const),
    Match.orElse(() => "5m" as const),
  )

describe("the lifetime a grown session earns, against the daily riff's prices (input-equivalent tokens, millions)", () => {
  test("an Anthropic implementor earns the hour from 80k tokens; no other role, and no other provider, earns one", () => {
    expect([earned("implementor", 79_999), earned("implementor", 80_000), earned("implementor", 400_000)]).toEqual(["5m", "1h", "1h"])
    expect([earned("verifier", 400_000), earned("worker", 400_000), earned("main", 400_000)]).toEqual(["5m", "5m", "5m"])
    expect(grownLifetime("openai", "implementor")).toEqual(Option.none())
  })

  test("each band takes the hour only where the day priced it below five minutes kept warm, at both its edges", () => {
    const chosen = DAY.map((band) => ({ ...band, at: [earned(band.role, band.from), earned(band.role, band.to - 1)] }))
    expect(chosen.filter((band) => band.at.includes("1h") && !(band.hour < band.keepWarm && band.hour < band.fiveMinutes))).toEqual([])
    expect(chosen.filter((band) => band.at[0] !== band.at[1])).toEqual([])
  })

  test("the day under the rule: the implementor bands it moves to the hour save what the day priced", () => {
    const priced = DAY.map((band) => Math.min(band.keepWarm, ...Arr.filter([band.hour], () => earned(band.role, band.from) === "1h")))
    const sum = (values: ReadonlyArray<number>) => Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100
    expect({ keptWarm: sum(DAY.map((band) => band.keepWarm)), underTheRule: sum(priced) }).toEqual({ keptWarm: 336.27, underTheRule: 328.06 })
  })
})
