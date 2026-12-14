// The keep-warm ping's guard: it goes out only when it reads what the session's newest primary request cached.
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { segments } from "./fingerprint.ts"
import { type Footprint, KeptFootprint, keptMismatch, keptOf, markerLifetimes, pingMismatch } from "./ping-guard.ts"

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const marked = (ttl: string) => ({ type: "ephemeral", ttl })
const body = (day: string, ttl: string, turns: number) => ({
  system: [{ type: "text", text: "You are a coding agent." }, { type: "text", text: `Today is ${day}.`, cache_control: marked(ttl) }],
  messages: Array.from({ length: turns }, (_, index) => ({ role: ["user", "assistant"][index % 2], content: `turn ${index}` })),
})
const footprint = (json: ReturnType<typeof body>, fields: Partial<Footprint> = {}): Footprint => ({
  segments: segments(json),
  lifetimes: markerLifetimes(jsonText(json)),
  model: "anthropic/claude-x",
  named: Option.some("1h"),
  ...fields,
})
const PRIMARY = footprint(body("Friday", "1h", 3))

describe("the ping guard", () => {
  test("reads each marker's lifetime from the body text; a marker naming none is the provider's default", () => {
    expect(markerLifetimes(jsonText({ a: { cache_control: marked("1h") }, b: [{ cache_control: { type: "ephemeral" } }] }))).toEqual(["1h", ""])
  })

  test("a ping that extends the cached prefix on its model and lifetime passes", () => {
    expect(pingMismatch(Option.some(PRIMARY), footprint(body("Friday", "1h", 5)))).toEqual(Option.none())
  })

  test("refused: no request seen, another model, another lifetime named or marked, a changed prefix", () => {
    const why = (ping: Footprint, primary: Option.Option<Footprint> = Option.some(PRIMARY)) => Option.getOrElse(pingMismatch(primary, ping), () => "passed")
    expect(why(footprint(body("Friday", "1h", 5)), Option.none())).toBe("no request of the session was seen")
    expect(why(footprint(body("Friday", "1h", 5), { model: "anthropic/claude-y" }))).toBe("another model")
    expect(why(footprint(body("Friday", "1h", 5), { named: Option.some("5m") }))).toBe("another cache lifetime")
    expect(why(footprint(body("Friday", "1h", 5), { named: Option.none() }))).toBe("another cache lifetime")
    expect(why(footprint(body("Friday", "5m", 5)))).toBe("another cache lifetime")
    expect(why(footprint(body("Saturday", "1h", 5)))).toBe("a changed prefix at system[1] ¶1")
  })

  test("after a restart, the kept footprint (a digest, through its stored JSON) holds the ping to the same prefix and lifetime", () => {
    const stored = Schema.decodeUnknownSync(KeptFootprint)(Schema.encodeSync(Schema.toCodecJson(KeptFootprint))(keptOf(PRIMARY)))
    const why = (ping: Footprint) => Option.getOrElse(keptMismatch(Option.some(stored), ping), () => "passed")
    expect(why(footprint(body("Friday", "1h", 5)))).toBe("passed")
    expect(why(footprint(body("Friday", "1h", 2)))).toBe("a changed prefix")
    expect(why(footprint(body("Saturday", "1h", 5)))).toBe("a changed prefix")
    expect(why(footprint(body("Friday", "1h", 5), { model: "anthropic/claude-y" }))).toBe("another model")
    expect(why(footprint(body("Friday", "5m", 5)))).toBe("another cache lifetime")
    expect(Option.getOrElse(keptMismatch(Option.none(), PRIMARY), () => "passed")).toBe("no request of the session was seen")
  })
})
