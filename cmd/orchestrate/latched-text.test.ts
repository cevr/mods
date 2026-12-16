// A latched start's answer (server.ts `latchedText`): a start that asked force says first what came of it, in the
// words a start that ran says it with (verifier pair-1216c, claim 2c); an unforced one's answer is as before, byte for byte.
import { expect, test } from "bun:test"
import { Option } from "effect"
import { FORCE_IGNORED, FORCED_HELD } from "@dotfiles/opencode-orchestrate/call-line"
import { latchedText } from "./server.ts"

const PLACE = { name: "Lisbon", lat: 38.7, lon: -9.1, timeZone: "Europe/Lisbon" }
const OPENS = Date.UTC(2026, 11, 16, 18, 0)
const timing = { opensAt: OPENS, recheck: Option.some(OPENS - 30 * 60_000), words: "the pool's pace holds this agent: its 5-hour window is at its hold line." }
const latched = (force?: string) => ({ id: "latch_1", child: "ses_child", latched: Option.match(Option.fromUndefinedOr(force), { onNone: () => ({}), onSome: (said) => ({ force: said }) }) })

/** The answer an unforced latched start gave before force was said on a latch (at ba75418c), for the same start. */
const BEFORE = [
  "The subagent is latched (sessionID: ses_child, latch latch_1). the pool's pace holds this agent: its 5-hour window is at its hold line.",
  "It starts by itself in the background when the latch opens, about Dec 16, 2026, 6:00:00 PM GMT+0 [2026-12-16T18:00:00Z], or sooner: it is decided again at Dec 16, 2026, 5:30:00 PM GMT+0 [2026-12-16T17:30:00Z]. You will be woken with its result, as for a background subagent.",
  "Go on with other work, or end your turn. Do not start it again, poll or wait for it. wake_list shows the latch; wake_cancel cancels it.",
].join("\n")

test("an unforced latched start's answer is as before", () => {
  expect(latchedText(latched(), PLACE, timing)).toBe(BEFORE)
})

test("a latched start that asked force says what came of it first, as a started one does", () => {
  for (const force of [FORCE_IGNORED, FORCED_HELD]) {
    const [first, ...rest] = latchedText(latched(force), PLACE, timing).split("\n")
    expect(first).toBe(`orchestrate: ${force}.`)
    expect(rest.join("\n")).toBe(latchedText(latched(), PLACE, timing))
  }
})
