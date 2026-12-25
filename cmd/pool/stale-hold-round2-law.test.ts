// The missing-window law: when agy answers and its answer lacks a window the gate needs (or names a reset already
// past, or only another family, or no windows at all), the reading is unknown, not an ageing old reading: the login
// is held by the existing unknown-window rule (admits none), and its hold names what is missing (window-missing or
// malformed-answer), never "its last usage reading is N min old (more than 43 min)". Red at 96b6b268b2 (the start
// stayed held on the old T0 reading's growing age while every retry's fresh answer came back), green at this head.
import { describe } from "bun:test"
import { Clock, Effect, Option } from "effect"
import { expect, it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { fromReport } from "../../mods/pool/antigravity/fleet.ts"
import { checkStartGate, GateDecision } from "../../mods/pool/antigravity/gate.ts"
import { LoginRead, readings, type Readings, widthsOf } from "../../mods/pool/antigravity/logins.ts"
import { availableLine } from "../../mods/pool/antigravity/wiring.ts"
import { loginsView } from "./antigravity/host.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-02T17:00:00Z")
const LABEL = "law-login-7f3a"
const settle = Effect.forEach(Array.from({ length: 300 }, (_, i) => i), () => Effect.yieldNow, { discard: true })

const labelOf = (group: string): string => {
  if (group === "gemini") return "Gemini Models"
  return "Claude and GPT models"
}
const win = (group: string, span: "5h" | "7d", used: number, resetAt: number) => ({
  group,
  label: labelOf(group),
  span,
  used,
  resetAt,
})
const good = (at: number): LoginRead =>
  LoginRead.cases.Read.make({
    windows: [win("gemini", "7d", 0.01, T0 + 3.5 * DAY), win("gemini", "5h", 0.1, at + 4 * HOUR)],
  })
const mergedAt = (at: number) => fromReport({ host: "mac", at, readableSignIn: true, limits: [] }, at)
const at = (ms: number) => TestClock.setTime(T0 + ms)
const wordsOf = (d: GateDecision) => GateDecision.match(d, { Admitted: () => "ADMITTED", Held: ({ reason }) => reason })

/** Ask the quote (the gate) at `minute`, after every read and start trigger it caused has settled. */
const askAt = (kept: Readings, minute: number) =>
  Effect.gen(function* () {
    const now = T0 + minute * MINUTE
    yield* at(minute * MINUTE)
    yield* kept.kick
    yield* settle
    const logins = yield* widthsOf(Option.some(loginsView(kept)), now, "held")
    const decision = checkStartGate({ merged: mergedAt(now), ownBusy: [], peerBusy: [], logins, now, query: {} })
    const available = availableLine(Option.none(), Option.some({ decision, logins })).lines.join("\n")
    return { decision, logins, available, text: wordsOf(decision) }
  })

interface Variant {
  readonly name: string
  // Each read after the first: the fresh answer the reader gives (its answer lacks what the gate needs).
  readonly answer: (at: number) => LoginRead
  readonly classWord: string
  readonly held: boolean
}

const variants: ReadonlyArray<Variant> = [
  {
    name: "answers without the 5-hour window",
    answer: () => LoginRead.cases.Read.make({ windows: [win("gemini", "7d", 0.01, T0 + 3.5 * DAY)] }),
    classWord: "window-missing",
    held: true,
  },
  {
    name: "answers with a window whose reset time is in the past",
    answer: (now) =>
      LoginRead.cases.Read.make({
        windows: [win("gemini", "7d", 0.01, T0 + 3.5 * DAY), win("gemini", "5h", 0.1, now - HOUR)],
      }),
    classWord: "malformed-answer",
    held: true,
  },
  {
    name: "answers for another model family only",
    answer: () => LoginRead.cases.Read.make({ windows: [win("claude-gpt", "7d", 0.01, T0 + 3.5 * DAY)] }),
    classWord: "window-missing",
    held: true,
  },
  {
    name: "answers with no windows at all",
    answer: () => LoginRead.cases.Read.make({ windows: [] }),
    classWord: "window-missing",
    held: true,
  },
]

describe("an answer that came back without a window the gate needs is unknown, not an old reading", () => {
  for (const variant of variants) {
    it.effect(variant.name, () =>
      Effect.gen(function* () {
        const reads: Array<number> = []
        let n = 0
        const kept = yield* readings({
          labels: Effect.succeed([LABEL]),
          read: () =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              reads.push(now)
              const k = n
              n += 1
              if (k === 0) return good(now)
              return variant.answer(now)
            }),
        })
        const first = yield* askAt(kept, 0)
        expect(first.decision._tag).toBe("Admitted")
        // The retries at 101, 103, 105, 107, 112 and 120 minutes: answers come back, the start still stays held.
        for (const minute of [101, 103, 105, 107, 112, 120]) {
          const asked = yield* askAt(kept, minute)
          if (variant.held) {
            expect(asked.decision._tag, variant.name + " at " + minute + "m held").toBe("Held")
            expect(asked.text, variant.name + " at " + minute + "m names the missing").toContain(variant.classWord)
            expect(asked.text, variant.name + " at " + minute + "m is not an old reading").not.toContain("more than 43 min")
            expect(asked.text, variant.name + " at " + minute + "m is not an old reading").not.toContain("its last usage reading is")
            expect(asked.available, variant.name + " at " + minute + "m pool_available names the missing").toContain(variant.classWord)
            expect(asked.available, variant.name + " at " + minute + "m pool_available is not an old reading").not.toContain("more than 43 min")
          }
        }
        // The reader was asked again and again: the answers came back; what was wrong is what they lacked.
        expect(reads.length, "reads made after the first at minute 0").toBeGreaterThanOrEqual(3)
        expect(reads.slice(1).every((each) => each > T0), "reads after the first").toBe(true)
      }),
    )
  }
})
