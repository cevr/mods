// The lifetime table is data: these pin today's defaults, so a unit that changes one changes this test with it.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Choice, chooseLifetime, chosenLifetime, DEFAULTS, defaultLifetime, OFFERED, roleLifetime } from "./lifetimes.ts"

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
