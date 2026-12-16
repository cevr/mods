// The merge check's selection law (scripts/merge-check.ts `affected`): a test is in a land's set when the change touches
// a file it reads, by import, by a declared `@reads` or by loading a plugin by path; a `@reads all` test is in every
// set; and nothing the old rule (`packageAffected`) selected is ever dropped. The replay is the hold-cause land
// (528d020d..1dd77e09, 2026-12-16), whose merge check left out cmd/prime/prime-dock-held.sim.test.tsx: main stayed red
// through three green land gates.
import { expect, test } from "bun:test"
import { $ } from "bun"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { affected, mergeLegs, packageAffected, type Repo } from "./merge-check.ts"
import { readMatcher } from "./read-declarations.ts"
import { repoOf } from "./gate.ts"
import * as Reach from "./reach.ts"

const DOCK = "cmd/prime/prime-dock-held.sim.test.tsx"

/** A small repository: a test of each way to read a file. */
const loads = {
  // Imports its package's code.
  "mods/subagents/subagent-row.test.ts": ["mods/subagents/subagent-row.ts", "decider/hold-reason.ts"],
  // Loads cmd/prime by path (the simulated TUI), whose tui.tsx imports @dotfiles/opencode-prime, which imports the row.
  "cmd/prime/dock.sim.test.tsx": ["sim-tui/app.ts", "cmd/prime/tui.tsx", "mods/prime/rows.ts", "mods/subagents/subagent-row.ts"],
  "scripts/verify-docs-reader.test.ts": [],
  "cmd/prime/held.sim.test.tsx": [],
}
const repo: Repo = {
  packages: [
    { dir: "decider", name: "@dotfiles/decider", deps: [] },
    { dir: "mods/subagents", name: "@dotfiles/opencode-subagents", deps: ["@dotfiles/decider"] },
    { dir: "mods/prime", name: "@dotfiles/opencode-prime", deps: ["@dotfiles/opencode-subagents"] },
    { dir: "cmd/prime", name: "@dotfiles/opencode-cmd-prime", deps: ["@dotfiles/opencode-prime"] },
  ],
  tests: Object.keys(loads),
  reads: (file) => ({ "scripts/verify-docs-reader.test.ts": [".claude/skills/**"], "cmd/prime/held.sim.test.tsx": ["all"] })[file] ?? [],
  loads: (file) => new Set(Option.getOrElse(Option.fromUndefinedOr(new Map<string, ReadonlyArray<string>>(Object.entries(loads)).get(file)), () => [])),
  accepts: [],
  reaches: () => new Set(),
}
const tools = { bun: "bun", oxlint: "oxlint", typecheck: (projects: ReadonlyArray<string>) => ["check", ...projects], projects: ["."], exists: () => true }

test("a change to any file a test loads (by import, or by a plugin folder loaded by path) puts that test in the set", () => {
  for (const [file, read] of Object.entries(loads)) for (const each of read) expect(affected(repo, [each])).toContain(file)
})

test("a change a test's narrow @reads matches puts it in the set", () => {
  const reads = readMatcher(repo.reads("scripts/verify-docs-reader.test.ts"))
  expect(reads(".claude/skills/a/SKILL.md")).toBe(true)
  expect(affected(repo, [".claude/skills/a/SKILL.md"])).toContain("scripts/verify-docs-reader.test.ts")
})

test("a @reads all test is in every merge check's set, its own package changed or not, a document or a root file alone", () => {
  for (const changed of [["mods/subagents/subagent-row.ts"], ["README.md"], ["bun.lock"], ["tests/x.test.ts"], ["scenarios/a.ts"], []]) {
    expect(affected(repo, changed)).toContain("cmd/prime/held.sim.test.tsx")
    expect(mergeLegs("base", changed, repo, tools).find((leg) => leg.name === "tests")?.argv).toContain("cmd/prime/held.sim.test.tsx")
  }
})

it.effect("on this repository, the simulated TUI's plugin load reaches the subagent row: prime-dock-held reads it", () =>
  Effect.gen(function* () {
    const workspace = yield* Effect.promise(() => Reach.load())
    expect(Reach.loadReach(workspace, DOCK).has("mods/subagents/subagent-row.ts")).toBe(true)
  }))

/** The paths a range changed, both sides of a rename, as the merge check reads them. */
const diff = (range: string) => Effect.map(Effect.promise(() => $`git diff --name-only --no-renames ${range.split("..")} --`.quiet().text()), (out) => out.split("\n").filter(Boolean))

// The hold-cause land (pair-1216a): the row began to show the recorded cause; prime-dock-held expected "held: rate limit".
const HOLD_CAUSE = [
  "cmd/pool/lift.ts",
  "cmd/pool/pool-go-held-open.sim.test.ts",
  "cmd/pool/pool-go-hold-cause.sim.test.ts",
  "cmd/pool/server.test.ts",
  "decider/hold-reason.ts",
  "mods/kernel/opencode/subagents.test.ts",
  "mods/kernel/opencode/subagents.ts",
  "mods/orchestrate/pool-status.test.ts",
  "mods/orchestrate/pool-status.ts",
  "mods/pool/account-pool.test.ts",
  "mods/pool/account-pool.ts",
  "mods/pool/antigravity/logins.ts",
  "mods/pool/go/meters.ts",
  "mods/pool/go/usage.test.ts",
  "mods/pool/go/usage.ts",
  "mods/pool/hold.ts",
  "mods/pool/laws.ts",
  "mods/pool/memory/lift-stories.test.ts",
  "mods/pool/model.ts",
  "mods/pool/opencode/chunks.test.ts",
  "mods/pool/opencode/ledger.test.ts",
  "mods/pool/opencode/ledger.ts",
  "mods/pool/pace.ts",
  "mods/pool/quota.ts",
  "mods/status/pane.test.ts",
  "mods/status/pane.ts",
  "mods/subagents/solid/owner-rows.test.ts",
  "mods/subagents/subagent-row.test.ts",
  "mods/subagents/subagent-row.ts"
]

it.effect("replay: the hold-cause land's change now selects prime-dock-held", () =>
  Effect.gen(function* () {
    const here = yield* Effect.promise(() => repoOf())
    expect(packageAffected(here, HOLD_CAUSE)).not.toContain(DOCK)
    expect(affected(here, HOLD_CAUSE)).toContain(DOCK)
  }), 120_000)

// Three lands after it, whose merge checks were green while main was red (pair-1216a, pair-1216b, pair-1216c).
it.effect("no selection narrows: for three recent lands the new set holds every test the old rule selected", () =>
  Effect.gen(function* () {
    const here = yield* Effect.promise(() => repoOf())
    for (const range of ["528d020d..1dd77e09", "1dd77e09..6a87f959", "6a87f959..ba75418c"]) {
      const changed = yield* diff(range)
      expect(changed.length).toBeGreaterThan(0)
      const now = new Set(affected(here, changed))
      expect(packageAffected(here, changed).filter((each) => !now.has(each))).toEqual([])
    }
  }), 120_000)
