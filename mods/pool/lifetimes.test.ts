// The lifetime table is data: these pin today's defaults, so a unit that changes one changes this test with it.
import { describe, expect, test } from "bun:test"
import { chooseLifetime, chosenLifetime, DEFAULTS, defaultLifetime, OFFERED, roleLifetime } from "./lifetimes.ts"

describe("the cache lifetime table", () => {
  test("today's defaults: Anthropic's roles write 5 minutes, the main session keeps the provider's (daily's hour); no other provider has one", () => {
    expect(DEFAULTS).toEqual({ anthropic: { main: undefined, implementor: "5m", verifier: "5m", worker: "5m" } })
    expect([roleLifetime("implementor"), roleLifetime("verifier"), roleLifetime("worker")]).toEqual(["5m", "5m", "5m"])
    expect([defaultLifetime("anthropic", "main"), defaultLifetime("openai", "worker")]).toEqual([undefined, undefined])
  })

  test("only Anthropic offers a choice: 5 minutes or an hour", () => {
    expect(OFFERED).toEqual({ anthropic: ["5m", "1h"] })
    expect(chooseLifetime("anthropic", "1h")).toEqual({ _tag: "Chosen", lifetime: "1h" })
    expect(chooseLifetime("anthropic", "5m")).toEqual({ _tag: "Chosen", lifetime: "5m" })
  })

  test("an unsupported value is refused, naming the supported ones", () => {
    expect(chooseLifetime("anthropic", "2h")).toMatchObject({ _tag: "Unoffered", message: 'cacheLifetime "2h" is not offered by anthropic; it offers "5m" or "1h".' })
    expect(chooseLifetime("openai", "1h")).toMatchObject({ _tag: "Unoffered", message: 'cacheLifetime "1h": openai offers no choice of cache lifetime; leave it out.' })
  })

  test("a session's chosen lifetime is read from its metadata, nothing else", () => {
    expect([chosenLifetime({ cacheTTL: "1h" }), chosenLifetime({ cacheTTL: "2h" }), chosenLifetime(undefined), chosenLifetime({})]).toEqual(["1h", undefined, undefined, undefined])
  })
})
