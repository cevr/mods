// pool_available's agy line when the acp-agent plugin does not answer (mods/pool/SPEC.md, F5): the line is the
// pool's own gate verdict (runs, or held until a time for the gate's reason) with a note that the plugin did not
// answer, inside the side's 750 ms bound; it is "unknown" only when the pool's own quota source did not answer either.
import { describe } from "bun:test"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { Effect, Option, Ref } from "effect"
import { expect, it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { GateDecision } from "./gate.ts"
import type { Source } from "./source.ts"
import { Answer } from "./state.ts"
import { Availability, availableLine, wire } from "./wiring.ts"

const RESET = Date.parse("2026-11-25T03:00:00Z")
/** Planted in agy state: a login labelled by an email, one by an account id. */
const widths = [{ label: "owner.one@example.com", width: 2, text: "owner.one@example.com admits 2" }, { label: "acct-7f3e9c", width: 1, text: "acct-7f3e9c admits 1" }]
const admitted = GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: Answer.cases.Open.make({}), geminiFleetCount: 1, geminiAgentCount: 1 })
const held = GateDecision.cases.Held.make({
  group: "gemini",
  why: "limited",
  retryAt: RESET,
  reason: "antigravity gemini is limited until its reset (owner.one@example.com)",
  answer: Answer.cases.Limited.make({ until: RESET, by: "limit" }),
  geminiFleetCount: 1,
  geminiAgentCount: 1,
})
const room = (decision: GateDecision) => Option.some({ decision, logins: Option.some(widths) })
const NOTE = "the acp-agent plugin did not answer"

/** A source whose gate answers `decision` as a quote; the rest of it is never asked here. */
const quoting = (decision: GateDecision): Source => ({
  lines: Effect.succeed([]),
  report: Effect.succeed({ host: "mac", at: RESET - 60_000, readableSignIn: true, limits: [] }),
  widths: Effect.succeed(Option.some(widths)),
  open: () => Effect.succeed([]),
  record: () => Effect.succeed(Option.none()),
  clear: () => Effect.void,
  read: () => Effect.succeed({ note: "Read now.", lines: [] }),
  gate: () => Effect.succeed(decision),
  quote: Effect.succeed({ decision, logins: Option.some(widths) }),
  heartbeat: () => Effect.void,
  release: () => Effect.void,
})

describe("pool_available's agy line when the acp-agent plugin does not answer", () => {
  it.effect("the pool's gate admits: the line says runs, with the note, never unknown", () =>
    Effect.sync(() => {
      const [line = ""] = availableLine(Option.none(), room(admitted)).lines
      expect(line).toStartWith("agy (gemini): runs")
      expect(line).toContain(NOTE)
      expect(line).not.toContain("unknown")
    }))

  it.effect("the pool's gate holds: the line says held until the gate's time for the gate's reason, with the note, no login named", () =>
    Effect.sync(() => {
      const answer = availableLine(Option.none(), room(held))
      const [line = ""] = answer.lines
      expect(line).toStartWith(`agy (gemini): held until ${formatNotificationTime(RESET)}: antigravity gemini is limited until its reset`)
      expect(line).toContain(NOTE)
      expect(answer.ends).toEqual([RESET])
      for (const login of widths) expect(line).not.toContain(login.label)
    }))

  it.effect("the pool's own quota source did not answer either: only then is the line unknown", () =>
    Effect.sync(() => {
      const [line = ""] = availableLine(Option.none(), Option.none()).lines
      expect(line).toStartWith("agy: unknown")
    }))

  it.effect("a plugin that never answers: the gate's verdict is said inside the side's 750 ms bound (cmd/pool/server.ts), before the tool gives the side up", () =>
    Effect.gen(function* () {
      const said = yield* Ref.make(Option.none<ReadonlyArray<string>>())
      const wiring = wire(Availability.Present({ source: quoting(admitted) }), Effect.succeed([]), Effect.never)
      yield* Effect.forkChild(Effect.flatMap(wiring.available, (answer) => Ref.set(said, Option.some(answer.lines))))
      yield* TestClock.adjust("749 millis")
      const lines = Option.getOrElse(yield* Ref.get(said), () => ["no line inside 750 ms"])
      expect(lines.join("\n")).toStartWith("agy (gemini): runs")
    }))
})