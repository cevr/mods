// The field check's count on a fixture ledger (made-up sessions): only an expiry of a five-minute cache over a wait on
// work pending at the turn's end counts, since the time asked, of the agent asked; a line written before the ledger
// kept `pendingAtTurnEnd` still reads and never counts.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path } from "effect"
import { it } from "effect-bun-test"
import { parse } from "@dotfiles/opencode-cache/filestore/request-log"
import { command, ledgerLines, lifetimeSwitches, pendingExpiries } from "@dotfiles/opencode-cache/pending-expiry"

const SINCE = "2026-12-21T01:00:00.000Z"
const SINCE_MS = 1_797_814_800_000

const fixture = Effect.gen(function* () {
  const path = yield* Path.Path
  return yield* path.fromFileUrl(new URL("./fixtures/pending-expiries.jsonl", import.meta.url))
})
const fixtureLines = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return parse(yield* fs.readFileString(yield* fixture))
})

describe("pending expiries", () => {
  it.effect("every fixture line reads, the one without the field too", () =>
    Effect.gen(function* () {
      const lines = yield* fixtureLines
      expect(lines).toHaveLength(7)
      // The command reads them as the ledger's own reader does.
      const fs = yield* FileSystem.FileSystem
      expect(ledgerLines(yield* fs.readFileString(yield* fixture))).toEqual(lines)
      expect(lines.map((line) => Option.fromUndefinedOr(line.pendingAtTurnEnd))).toEqual([
        Option.some(true),
        Option.some(true),
        Option.some(true),
        Option.some(false),
        Option.some(true),
        Option.some(true),
        Option.none(),
      ])
    }).pipe(Effect.provide(BunServices.layer)))

  it.effect("counts the five-minute expiries over pending work since the time, by agent", () =>
    Effect.gen(function* () {
      const lines = yield* fixtureLines
      expect(pendingExpiries(lines, SINCE_MS, Option.none())).toEqual({ count: 2, written: 140_000, byAgent: [["implementor", 1], ["orchestrator", 1]] })
      expect(pendingExpiries(lines, SINCE_MS, Option.some("implementor"))).toEqual({ count: 1, written: 90_000, byAgent: [["implementor", 1]] })
      expect(pendingExpiries(lines, SINCE_MS - 3_600_000, Option.some("implementor")).count).toBe(2)
    }).pipe(Effect.provide(BunServices.layer)))

  it.effect("the command prints the count of a ledger file, and refuses a missing --since", () =>
    Effect.gen(function* () {
      const file = yield* fixture
      expect(yield* command(["--since", SINCE, "--agent", "implementor", "--file", file], "/nonexistent/ledger.jsonl")).toBe(`expired at 5 min with work pending since ${SINCE}: 1 (90000 tokens written) [implementor 1]`)
      expect(yield* command(["--since", SINCE, "--file", file, "--json"], "/nonexistent/ledger.jsonl")).toBe(
        `{"since":"${SINCE}","count":2,"written":140000,"byAgent":{"implementor":1,"orchestrator":1}}`,
      )
      const refused = yield* Effect.flip(command(["--agent", "implementor", "--file", file], "/nonexistent/ledger.jsonl"))
      expect(refused.message).toBe("--since <ISO time> is required")
    }).pipe(Effect.provide(BunServices.layer)))
})

const switchesFixture = Effect.gen(function* () {
  const path = yield* Path.Path
  return yield* path.fromFileUrl(new URL("./fixtures/lifetime-switches.jsonl", import.meta.url))
})

// The field check after the hour-from-the-first-request install: a request whose lifetime differs from its session's
// request before, sent while that one's cache still lived (the gap under its lifetime), rewrites the whole prompt.
describe("lifetime switches on a live cache", () => {
  it.effect("counts the switches inside the previous lifetime since the time, by agent; a switch after expiry is none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const lines = ledgerLines(yield* fs.readFileString(yield* switchesFixture))
      expect(lifetimeSwitches(lines, SINCE_MS, Option.none())).toEqual({ count: 2, written: 160_000, byAgent: [["implementor", 1], ["worker", 1]] })
      expect(lifetimeSwitches(lines, SINCE_MS, Option.some("verifier"))).toEqual({ count: 0, written: 0, byAgent: [] })
      expect(lifetimeSwitches(lines, SINCE_MS - 3_600_000, Option.some("implementor")).count).toBe(2)
    }).pipe(Effect.provide(BunServices.layer)))

  it.effect("the command counts them with --switches", () =>
    Effect.gen(function* () {
      const file = yield* switchesFixture
      expect(yield* command(["--switches", "--since", SINCE, "--file", file], "/nonexistent/ledger.jsonl")).toBe(
        `lifetime switches on a live cache since ${SINCE}: 2 (160000 tokens written) [implementor 1, worker 1]`,
      )
    }).pipe(Effect.provide(BunServices.layer)))
})
