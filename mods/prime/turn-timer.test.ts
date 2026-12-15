// The turn timer's law (the `Executing · Nm` loader, pending.ts `loader`): it shows the current turn's age, and
// resets when a turn ends, is interrupted, or the server restarts. A turn ends when the model stops (a step with no
// call); a step taken after that, for input that arrived meanwhile, starts the next turn even where the server records
// no idle marker between them (it keeps one execution while steered input keeps coming). An interrupt is recorded as
// an idle marker. A restart is recorded as the host's "Continuing after restart" notice (the fork's
// session/execution/restart.ts, metadata `notice: "restart"`), after which the resumed execution steps again.
import { describe, expect, test } from "bun:test"
import { loader } from "./pending.ts"
import type { Message } from "./session.ts"

const user = (id: string, created: number): Message => ({ id, type: "user", time: { created }, text: id })
const said = (id: string, created: number): Message => ({ id, type: "assistant", time: { created }, content: [{ type: "text", text: "Noted." }] })
const called = (id: string, created: number): Message => ({
  id,
  type: "assistant",
  time: { created },
  content: [{ type: "tool", id: `call_${id}`, name: "shell", state: { status: "completed", input: {}, content: [] }, time: { created } }],
})
const event = (id: string, created: number): Message => ({ id, type: "synthetic", time: { created }, text: `<event id="${id}"/>` })
const idle = (id: string, created: number): Message => ({ id, type: "idle", time: { created } })
const restarted = (id: string, created: number): Message => ({
  id,
  type: "synthetic",
  time: { created },
  text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
  description: "Continuing after restart",
  metadata: { notice: "restart" },
})

describe("the turn timer", () => {
  test("a turn of calls counts from its first step", () => {
    expect(loader([user("m1", 100), called("m2", 110), called("m3", 500), said("m4", 900)], [])).toMatchObject({ since: 110 })
  })

  test("it resets when the model stopped and a step starts for what arrived during that turn", () => {
    const run = [user("m1", 100), said("m2", 110), event("m3", 120), event("m4", 130), said("m5", 5_000)]
    expect(loader(run, [])).toMatchObject({ since: 5_000 })
    // And again for the turn after that one, however many follow in the same execution.
    expect(loader([...run, event("m6", 5_010), called("m7", 9_000), said("m8", 9_500)], [])).toMatchObject({ since: 9_000 })
  })

  test("it resets after an interrupt", () => {
    const run = [user("m1", 100), called("m2", 110), idle("m3", 120), event("m4", 130), called("m5", 900)]
    expect(loader(run, [])).toMatchObject({ since: 900 })
  })

  test("it resets when the server restarts mid-turn", () => {
    const run = [user("m1", 100), called("m2", 110), called("m3", 200), restarted("m4", 7_000), called("m5", 7_010)]
    expect(loader(run, [])).toMatchObject({ since: 7_010 })
  })
})
