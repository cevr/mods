// accept: one run of scenarios/root-turn-stays-short.ts per K against an OpenCode checkout (OPENCODE_DEV).
// The law of a root that orchestrates: its turn stays short while background results keep arriving, and the user's
// message is answered first. Each run streams K background events, RATE of them during every model step, at a pace
// that never pauses; the scripted model ends every step in text (no call), so every turn is the model's to end after
// one step. Counted, never timed: steps, deliveries and messages, read from what the server recorded and what the
// model was sent.
//
// (a) A turn ends after at most BOUND steps, whatever K is: its own step, plus at most one step for the events that
//     arrived during it; everything later waits for the next turn. Today every event a running turn receives is a
//     steer, promoted at the turn's next step boundary (the fork's SessionInbox.plan) with a fresh step allowance, so
//     one turn runs K / RATE + 1 steps and ends only when the events stop.
// (b) A user message sent while events arrive gets the model's next step, alone, ahead of every background event
//     still waiting, and that step is told the user wrote and is waiting; the model's answer is in the transcript
//     before any further background event is.
// (c) No event is lost or delivered twice: each is delivered exactly once, in arrival order, and events that queued up
//     together arrive as one digest that names each.
// (d) The turn timer (Prime's loader, mods/prime/pending.ts) counts from the current turn's first step: a step taken
//     after the model stopped starts a new turn. Its interrupt and restart cases are mods/prime/turn-timer.test.ts.
import { beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { loader } from "../mods/prime/pending.ts"
import type { Message } from "../mods/prime/session.ts"
import { ANSWER, USER, eventId } from "../scenarios/root-turn-stays-short.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/root-turn-stays-short.test.ts: skipped. Set OPENCODE_DEV to the fork to run it.")

const root = join(import.meta.dir, "..")
/** The steps one turn may take when the model stops at every step: its own, and one for what arrived during it. */
const BOUND = 2
const EVENT = /ev-\d{3}/g

type Recorded = {
  readonly K: number
  readonly RATE: number
  readonly USER_AT: number
  readonly admitted: ReadonlyArray<string>
  readonly steps: ReadonlyArray<{ readonly fresh: string; readonly admittedBefore: number }>
  readonly messages: ReadonlyArray<Record<string, unknown>>
}

const textOf = (message: Record<string, unknown>) =>
  message["type"] === "assistant"
    ? JSON.stringify(message["content"] ?? [])
    : typeof message["text"] === "string"
      ? message["text"]
      : ""
/** The events a text names, each once, in order. */
const eventsIn = (text: string) => [...new Set(text.match(EVENT) ?? [])]
const isEvent = (message: Record<string, unknown>) => message["type"] === "synthetic" && eventsIn(textOf(message)).length > 0
const isStep = (message: Record<string, unknown>) => message["type"] === "assistant"
/** The transcript as Prime reads it (times in milliseconds). */
const asPrime = (messages: Recorded["messages"]): ReadonlyArray<Message> =>
  messages.map((message) => {
    const time = message["time"] as { created: string }
    return { ...message, time: { created: Date.parse(time.created) } } as unknown as Message
  })

describe.skipIf(!fork).each([5, 50])("a root's turn under %i background events that never pause (OPENCODE_DEV)", (K) => {
  const kept = keptScratch(Boolean(fork), "root-turn-")
  let run: Recorded = { K, RATE: 0, USER_AT: 0, admitted: [], steps: [], messages: [] }

  beforeAll(kept.test(async () => {
    const out = kept.dir(`root-turn-${K}-`)
    const child = owned(["bunx", "opencode-drive", "run", "scenarios/root-turn-stays-short.ts"], {
      cwd: root,
      env: { ...process.env, ROOT_TURN_K: String(K), SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code !== 0) throw new Error(`the scenario exited ${code}:\n${(stdout + stderr).slice(-4000)}`)
    run = JSON.parse(readFileSync(join(out, `root-turn-${K}.json`), "utf8"))
  }), hangGuard("acceptance"))

  test(`(a) every turn ends after at most ${BOUND} model steps, though events never stop`, () => {
    // A turn is what runs between two idle markers (the execution's end the server records).
    const turns: Array<number> = [0]
    for (const message of run.messages) {
      if (message["type"] === "idle") turns.push(0)
      else if (isStep(message)) turns[turns.length - 1]! += 1
    }
    expect(Math.max(...turns)).toBeLessThanOrEqual(BOUND)
  })

  test("(b) the user's message gets the next step alone, told the user waits, and its answer shows before any further event", () => {
    const at = run.admitted.indexOf("user")
    const next = run.steps.findIndex((step) => step.admittedBefore > at)
    const step = run.steps[next]
    expect(step?.fresh ?? "").toContain(USER)
    // Ahead of every background event still waiting: none rides with it.
    expect(eventsIn(step?.fresh ?? "")).toEqual([])
    expect(step?.fresh ?? "").toMatch(/user[^"]{0,80}waiting/i)
    const answer = run.messages.findIndex((message) => isStep(message) && textOf(message).includes(ANSWER))
    const prompt = run.messages.findIndex((message) => message["type"] === "user" && textOf(message) === USER)
    const laterEvent = run.messages.findIndex((message, index) => index > prompt && isEvent(message))
    expect(answer).toBeGreaterThan(prompt)
    if (laterEvent >= 0) expect(answer).toBeLessThan(laterEvent)
  })

  test("(c) each event is delivered exactly once, in order, and those that queued together as one digest naming each", () => {
    const delivered = run.messages.filter(isEvent).flatMap((message) => eventsIn(textOf(message)))
    const expected = Array.from({ length: K }, (_, index) => eventId(index + 1))
    expect(delivered).toEqual(expected)
    // What the model was sent: each event in exactly one step's new input.
    const sentIn = expected.map((id) => ({ id, steps: run.steps.flatMap((step, index) => (step.fresh.includes(id) ? [index] : [])) }))
    expect(sentIn.filter((each) => each.steps.length !== 1)).toEqual([])
    // Between two model steps at most one background message: several that queued up arrive as one digest.
    let between = 0
    let most = 0
    for (const message of run.messages) {
      if (isStep(message) || message["type"] === "idle") between = 0
      else if (isEvent(message)) most = Math.max(most, ++between)
    }
    expect(most).toBe(1)
  })

  test("(d) the turn timer counts from the current turn's first step, not from the first step of the busy period", () => {
    const messages = asPrime(run.messages)
    const late: Array<{ step: string; since: number | undefined; created: number }> = []
    messages.forEach((message, index) => {
      if (message.type !== "assistant") return
      const before = messages.slice(0, index).findLast((each) => each.type === "assistant" || each.type === "idle")
      // A step after one in which the model stopped (no call) starts a turn.
      const starts = before === undefined || before.type === "idle" || (before.type === "assistant" && !before.content.some((part) => part.type === "tool"))
      if (!starts) return
      const shown = loader(messages.slice(0, index + 1), [])
      if (shown?.since !== message.time.created) late.push({ step: message.id, since: shown?.since, created: message.time.created })
    })
    expect(late).toEqual([])
  })
})
