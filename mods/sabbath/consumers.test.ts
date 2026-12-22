// With a place configured in the Sabbath mod, every consumer reads the same rest window from the one accessor.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { configurePlace, Place, resetPlace, rest, type Span } from "@dotfiles/decider/sabbath"
import { explain, resumesAt, SabbathRest, why } from "../orchestrate/sabbath.ts"
import { requestHeldUntil } from "../orchestrate/restart-hold.ts"
import { Admission, admit, Placed } from "../acp-agent/admission.ts"
import { restOf } from "../cache/plugin/keep-warm.ts"
import { sabbathEnd } from "../pool/available.ts"
import { restsBetween } from "../pool/working-time.ts"
import { gate, Gate } from "../update/gate.ts"

const DAY = 864e5
const PLACES: ReadonlyArray<Place> = [
  { name: "Lisbon", lat: 38.7167, lon: -9.1333, timeZone: "Europe/Lisbon" },
  { name: "Denver", lat: 39.7392, lon: -104.9903, timeZone: "America/Denver" },
  { name: "Anchorage", lat: 61.2181, lon: -149.9003, timeZone: "America/Anchorage" },
]

const lawOf = () => Placed.cases.Unread.make({})

const gateUntil = (t: number): Option.Option<number> =>
  Gate.$match(gate(t), {
    Open: () => Option.none(),
    Sabbath: ({ until }) => Option.some(until),
  })

const checkOrchestrate = (t: number, span: Span, place: Place) => {
  if (span.on) {
    expect(resumesAt(t)).toBe(span.end)
    expect(why(t)).toBe(explain(span.end, place))
    const held = requestHeldUntil(true, [], t, place)
    expect(Option.isSome(held)).toBe(true)
    if (Option.isSome(held)) expect(held.value.until).toBe(span.end)
  } else {
    expect(resumesAt(t)).toBeUndefined()
    expect(why(t)).toBeUndefined()
    expect(Option.isNone(requestHeldUntil(true, [], t, place))).toBe(true)
  }
  expect(explain(span.end, place)).toContain(`15 min after sunset, ${place.name}`)
  const refusal = new SabbathRest({ resumesAt: rest(span.start, place).end, place })
  expect(refusal.why).toBe(explain(rest(span.start, place).end, place))
  // restart-hold's default place is the configured one too
  expect(requestHeldUntil(true, [], t)).toEqual(requestHeldUntil(true, [], t, place))
}

const checkAcp = (t: number, span: Span) => {
  const decision = admit({ now: t, logins: [], pool: Option.none(), law: lawOf })
  Admission.match(decision, {
    Admitted: () => {
      expect(span.on).toBe(false)
    },
    Held: ({ hold, until }) => {
      if (span.on) {
        expect(hold).toBe("sabbath")
        expect(until).toBe(span.end)
      } else {
        expect(hold).not.toBe("sabbath")
      }
    },
  })
}

const checkUpdate = (t: number, span: Span) => {
  if (span.on) expect(gateUntil(t)).toEqual(Option.some(span.end))
  else expect(gateUntil(t)).toEqual(Option.none())
}

const checkPoolAndCache = (t: number, span: Span, place: Place) => {
  if (span.on) {
    expect(sabbathEnd(t)).toEqual(Option.some(span.end))
    const rests = restsBetween(t - 1000, span.end, place)
    expect(rests.some((r) => r.start === span.start && r.end === span.end)).toBe(true)
  } else {
    expect(sabbathEnd(t)).toEqual(Option.none())
  }
  // cache's keep-warm reads the same window
  expect(restOf(t)).toEqual(span)
}

describe("every consumer reads the configured place", () => {
  it.effect("property: with place P configured, refusals, latch times and explanations equal rest(t, P)", () =>
    Effect.sync(() => {
      resetPlace()
      const from = Date.parse("2026-10-26T00:00:00Z")
      for (const place of PLACES) {
        configurePlace(place)
        for (let t = from; t < from + 12 * DAY; t += 2 * 60 * 60e3) {
          const span = rest(t, place)
          checkOrchestrate(t, span, place)
          checkAcp(t, span)
          checkUpdate(t, span)
          checkPoolAndCache(t, span, place)
        }
      }
      resetPlace()
    }).pipe(Effect.ensuring(Effect.sync(resetPlace))),
  )
})
