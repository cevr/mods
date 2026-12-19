// With a place configured in the Sabbath mod, every consumer reads the same rest window from the one accessor.
import { afterEach, describe, expect, test } from "bun:test"
import { Option } from "effect"
import { configurePlace, Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { explain, resumesAt, SabbathRest, why } from "../orchestrate/sabbath.ts"
import { requestHeldUntil } from "../orchestrate/restart-hold.ts"
import { admit } from "../acp-agent/admission.ts"
import { restOf } from "../cache/host/keep-warm.ts"
import { sabbathEnd } from "../pool/available.ts"
import { restsBetween } from "../pool/working-time.ts"
import { gate, Gate } from "../update/gate.ts"

const DAY = 864e5
const PLACES: ReadonlyArray<Place> = [
  { name: "Lisbon", lat: 38.7167, lon: -9.1333, timeZone: "Europe/Lisbon" },
  { name: "Denver", lat: 39.7392, lon: -104.9903, timeZone: "America/Denver" },
  { name: "Anchorage", lat: 61.2181, lon: -149.9003, timeZone: "America/Anchorage" },
]

afterEach(() => resetPlace())

describe("every consumer reads the configured place", () => {
  test("property: with place P configured, refusals, latch times and explanations equal rest(t, P)", () => {
    for (const place of PLACES) {
      configurePlace(place)
      try {
        const from = Date.parse("2026-10-26T00:00:00Z")
        for (let t = from; t < from + 12 * DAY; t += 2 * 60 * 60e3) {
          const span = rest(t, place)
          // orchestrate's explanation and resumption
          expect(resumesAt(t)).toBe(span.on ? span.end : undefined)
          expect(why(t)).toBe(span.on ? explain(span.end, place) : undefined)
          expect(explain(span.end, place)).toContain(`${15} min after sunset, ${place.name}`)
          const refusal = new SabbathRest({ resumesAt: rest(span.start, place).end, place })
          expect(refusal.why).toBe(explain(rest(span.start, place).end, place))
          // orchestrate's restart hold: a held request waits for this rest's end
          const held = requestHeldUntil(true, [], t, place)
          expect(Option.isSome(held)).toBe(span.on)
          if (Option.isSome(held)) expect(held.value.until).toBe(span.end)
          // restart-hold's default place is the configured one too
          expect(requestHeldUntil(true, [], t)).toEqual(requestHeldUntil(true, [], t, place))
          // acp-agent's sabbath hold
          const decision = admit({ now: t, logins: [], pool: Option.none(), law: () => { throw new Error("unused") } } as never) as {
            readonly _tag: string
            readonly hold?: string
            readonly until?: number
          }
          if (span.on) expect(decision).toMatchObject({ _tag: "Held", hold: "sabbath", until: span.end })
          else expect(decision.hold).not.toBe("sabbath")
          // update's restart gate
          const heldGate = gate(t)
          if (span.on) expect(Gate.$match(heldGate, { Open: () => null, Sabbath: ({ until }) => until })).toBe(span.end)
          else expect(Gate.$match(heldGate, { Open: () => "open", Sabbath: () => null })).toBe("open")
          // pool's answer line and its weekly pace
          expect(sabbathEnd(t)).toEqual(span.on ? Option.some(span.end) : Option.none())
          if (span.on) {
            const rests = restsBetween(t - 1000, span.end, place)
            expect(rests.some((r) => r.start === span.start && r.end === span.end)).toBe(true)
          }
          // cache's keep-warm reads the same window
          expect(restOf(t)).toEqual(span)
        }
      } finally {
        resetPlace()
      }
    }
  })
})
