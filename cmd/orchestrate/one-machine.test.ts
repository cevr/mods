// @reads all
// @reads-reason computed read at cmd/orchestrate/one-machine.test.ts: fs.readFileString(file) reads every orchestrate source, the grep law's scope
// The acceptance law of one orchestrate machine (owner, 2026-11-28: "get rid of planning and the different kind of
// state machines … it'll only be one state machine. orchestrator goes straight into verifying"). The roles are the
// implementor, the verifier and the worker; a unit moves new → implement → verify → merged, with its end states;
// an old run's retired states still read; the retired role's word is gone from the orchestrate sources; and a host
// config that still carries the retired role's option loads, the option ignored.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Path, Schema } from "effect"
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import agentsJson from "../../mods/orchestrate/agents.json"
import { STEPS } from "@dotfiles/opencode-orchestrate/described"
import { definitions, RENAMED, roleModels, ROLES } from "@dotfiles/opencode-orchestrate/role"
import { skillModule } from "../../tests/skills.ts"
import { Options } from "./server.ts"

const { ROLES: SKILL_ROLES } = await skillModule<{ ROLES: Readonly<Record<string, string>> }>("orchestrate/scripts/agents.ts")
const { STATES, transitionLine } = await skillModule<{
  STATES: ReadonlyArray<string>
  transitionLine(log: string, asked: string, askedTo: string, round: string, note: string): { line: string } | { refused: string }
}>("orchestrate/scripts/log.ts")
const { logRow } = await skillModule<{ logRow(unit: string, log: string): Record<string, unknown> }>("orchestrate/scripts/status.ts")
const { transitions } = await skillModule<{ transitions(log: string): ReadonlyArray<{ from: string; to: string }> }>("orchestrate/scripts/transition.ts")

/** The retired role's name, spelled so this file is the one source that holds it. */
const RETIRED_ROLE = ["plan", "ner"].join("")

describe("one machine", () => {
  test("the roles are exactly the implementor, the verifier and the worker, and none falls back to another model", () => {
    expect([...ROLES]).toEqual(["implementor", "verifier", "worker"])
    expect([...STEPS]).toEqual(["implementor", "verifier"])
    expect(Object.keys(definitions).sort()).toEqual(["implementor", "verifier", "worker"])
    expect(Object.keys(agentsJson.agents).sort()).toEqual(["implementor", "verifier", "worker"])
    expect(Object.keys(SKILL_ROLES).sort()).toEqual(["implementor", "verifier"])
    expect([...Object.keys(RENAMED), ...Object.values(RENAMED)].filter((name) => name.includes(RETIRED_ROLE))).toEqual([])
    for (const agent of [RETIRED_ROLE, `orchestrate-${RETIRED_ROLE}`, ...ROLES]) {
      const policy = roleModels(agent)
      expect(policy.kind).not.toBe("planning")
      expect("fallback" in policy).toBe(false)
    }
  })

  test("a unit has one machine: new → implement → verify → merged, and log.ts refuses the retired states", () => {
    expect(STATES).toEqual(["implement", "verify", "ready", "waiting(pr)", "merged", "blocked", "stuck", "stuck(quota)", "stuck(size)", "dropped"])
    expect(transitionLine("", "new", "plan", "r1", "")).toEqual({ refused: expect.stringContaining("plan is retired") })
    const moves: ReadonlyArray<readonly [string, string, string, string]> = [
      ["new", "implement", "r1", "spec.md"],
      ["implement", "verify", "r1", "batch-1.md"],
      ["verify", "merged", "r1", "abc1234 batch-1-findings.md pass"],
    ]
    let log = ""
    for (const [from, to, round, note] of moves) {
      const line = transitionLine(log, from, to, round, note)
      expect(line).toHaveProperty("line")
      if ("line" in line) log += `${line.line}\n`
    }
    expect(transitions(log).map((move) => move.to)).toEqual(["implement", "verify", "merged"])
    const decided = transitionLine("2026-11-28T10:00Z new → verify r1\n", "verify", "decide", "r1", "")
    expect(decided).toEqual({ refused: expect.stringContaining("decide is retired") })
  })

  test("an old run's plan and decide lines still read, through the renamed table", () => {
    const old = ["2026-10-20T10:00Z new → plan r1", "2026-10-20T11:00Z plan → implement r1 spec.md", "2026-10-20T12:00Z implement → decide r1 round-1-request.md", ""].join("\n")
    expect(transitions(old).map((move) => [move.from, move.to])).toEqual([["new", "implement"], ["implement", "implement"], ["implement", "verify"]])
    expect(logRow("auth", old)).toMatchObject({ state: "verify", round: "1" })
    expect(logRow("auth", "2026-10-20T10:00Z new → plan r1\n")).toMatchObject({ state: "implement" })
    // A unit an old run left in decide moves on from verify.
    expect("line" in transitionLine(old, "verify", "merged", "r1", "abc1234")).toBe(true)
  })

  it.live.layer(BunServices.layer)("the retired role's word is nowhere in the orchestrate sources but this law", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // The gate runs the suite from opencode/; the repository is its parent.
      const repo = path.join(path.resolve("."), "..")
      const holding: Array<string> = []
      // A walk that never enters node_modules (a recursive read would, and dwarf the sources).
      const walk = (dir: string): Effect.Effect<void, unknown> =>
        Effect.gen(function* () {
          for (const name of yield* fs.readDirectory(path.join(repo, dir))) {
            if (name === "node_modules") continue
            const at = path.join(dir, name)
            if ((yield* fs.stat(path.join(repo, at))).type === "Directory") yield* walk(at)
            else if ((yield* fs.readFileString(path.join(repo, at))).toLowerCase().includes(RETIRED_ROLE)) holding.push(at)
          }
        })
      for (const root of ["skills/orchestrate", "opencode/mods/orchestrate", "opencode/cmd/orchestrate"]) yield* walk(root)
      expect(holding).toEqual([])
    }),
  )

  test("an installed config that still carries the retired role's option loads, the option ignored", () => {
    const decoded = Schema.decodeUnknownSync(Options)({ [RETIRED_ROLE]: { model: "x/y" }, codex: { pool: true } })
    expect(RETIRED_ROLE in decoded).toBe(false)
    expect(decoded).toEqual(Schema.decodeUnknownSync(Options)({ codex: { pool: true } }))
  })
})
