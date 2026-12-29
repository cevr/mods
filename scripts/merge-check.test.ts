// What a land's merge check selects (scripts/merge-check.ts), on a small repository written out here.
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { drivenBy, installed, mergeLegs, owedAccepts, packageAffected, readBy, type Repo } from "./merge-check.ts"
import * as Reach from "./reach.ts"

const repo: Repo = {
  packages: [
    { dir: "decider", name: "@dotfiles/decider", deps: [] },
    { dir: "mods/orchestrate", name: "@dotfiles/opencode-orchestrate", deps: ["@dotfiles/decider"] },
    { dir: "cmd/orchestrate", name: "@dotfiles/opencode-cmd-orchestrate", deps: ["@dotfiles/opencode-orchestrate"] },
    { dir: "mods/prime", name: "@dotfiles/opencode-prime", deps: [] },
    { dir: "sim", name: "@dotfiles/sim", deps: ["@dotfiles/opencode-cmd-orchestrate"] },
  ],
  tests: [
    "mods/orchestrate/primary.test.ts",
    "mods/orchestrate/sqlite/boundary.test.ts",
    "cmd/orchestrate/server.test.ts",
    "mods/prime/tui/table.test.ts",
    "mods/prime/emphasis.test.ts",
    "sim/world.test.ts",
    "scripts/daily.test.ts",
    "scripts/verify-docs-reader.test.ts",
  ],
  reads: (test) =>
    ({
      "mods/orchestrate/sqlite/boundary.test.ts": ["all"],
      "mods/prime/emphasis.test.ts": ["all"],
      "scripts/daily.test.ts": ["all"],
      "scripts/verify-docs-reader.test.ts": [".claude/skills/**"],
    })[test] ?? [],
  loads: () => new Set(),
  accepts: [],
  reaches: () => new Set(),
}

const tools = { bun: "bun", oxlint: "oxlint", typecheck: (projects: ReadonlyArray<string>) => ["check", ...projects], projects: [".", "decider", "mods/orchestrate", "cmd/orchestrate", "mods/prime", "sim"], exists: () => true }

test("a package's change runs the tests of each package whose package.json names it, and its own @reads all tests", () => {
  // cmd/orchestrate/server.test.ts imports @dotfiles/opencode-orchestrate, which `bun test --changed` does not follow.
  expect(packageAffected(repo, ["mods/orchestrate/primary.ts"])).toEqual(["cmd/orchestrate/server.test.ts", "mods/orchestrate/sqlite/boundary.test.ts"])
})

test("a package two workspace links away is not the land's: the full run after the land has it", () => {
  expect(packageAffected(repo, ["mods/orchestrate/primary.ts"])).not.toContain("sim/world.test.ts")
  expect(packageAffected(repo, ["cmd/orchestrate/server.ts"])).toEqual(["sim/world.test.ts"])
})

test("a change no package depends on runs only what imports it and its own @reads all tests", () => {
  expect(packageAffected(repo, ["mods/prime/tui/table.ts"])).toEqual(["mods/prime/emphasis.test.ts"])
})

test("outside the packages a test root's folder is its own: scripts/ runs its @reads all tests, tests/ runs none", () => {
  expect(packageAffected(repo, ["tests/primaries/run.ts"])).toEqual([])
  expect(packageAffected(repo, ["scripts/daily.ts"])).toEqual(["scripts/daily.test.ts"])
})

test("a narrow @reads runs its test only when it matches", () => {
  expect(packageAffected(repo, [".claude/skills/verify-opencode/SKILL.ts"])).toEqual(["scripts/verify-docs-reader.test.ts"])
})

test("a docs-only change selects no package's test and runs no leg but the @reads all tests, which read anything", () => {
  expect(packageAffected(repo, ["README.md", "AGENTS.md", "mods/prime/README.md"])).toEqual([])
  expect(mergeLegs("base", ["README.md", "AGENTS.md"], repo, tools).map((leg) => [leg.name, leg.argv[0]])).toEqual([["lint", "true"], ["debt", "true"], ["types", "true"], ["tests", "bun"]])
  expect(mergeLegs("base", ["README.md", "AGENTS.md"], repo, tools).find((leg) => leg.name === "tests")?.argv).toEqual(["bun", "scripts/gate.ts", "--tests", "base", "mods/orchestrate/sqlite/boundary.test.ts", "mods/prime/emphasis.test.ts", "scripts/daily.test.ts"])
})

test("a root file, tests/ and scenarios/ select no test; the deep leg of the same check has them", () => {
  expect(packageAffected(repo, ["bun.lock", "package.json", "tsconfig.json", "effect-debt.json", "tests/primaries.test.ts", "scenarios/pool.ts"])).toEqual([])
})

test("the pool panel land (4690871f..dd97f197) selects mods/status, its direct dependents and the changed tests", () => {
  const status: Repo = {
    packages: [
      { dir: "mods/pool", name: "@dotfiles/opencode-pool", deps: [] },
      { dir: "mods/status", name: "@dotfiles/opencode-status", deps: ["@dotfiles/opencode-pool"] },
      { dir: "cmd/status", name: "@dotfiles/opencode-cmd-status", deps: ["@dotfiles/opencode-status"] },
      { dir: "cmd/pool", name: "@dotfiles/opencode-cmd-pool", deps: ["@dotfiles/opencode-pool", "@dotfiles/opencode-status"] },
      { dir: "cmd/orchestrate", name: "@dotfiles/opencode-cmd-orchestrate", deps: ["@dotfiles/opencode-status"] },
      { dir: "sim", name: "@dotfiles/opencode-sim", deps: ["@dotfiles/opencode-cmd-status", "@dotfiles/opencode-cmd-pool", "@dotfiles/opencode-status"] },
      { dir: "mods/prime", name: "@dotfiles/opencode-prime", deps: [] },
    ],
    loads: () => new Set(),
    tests: [
      "mods/pool/fleet.test.ts",
      "mods/status/pane.test.ts",
      "mods/status/rows.test.ts",
      "cmd/status/pool-panel.sim.test.tsx",
      "cmd/status/server.test.ts",
      "cmd/pool/usage-wording.test.ts",
      "cmd/pool/server.test.ts",
      "cmd/orchestrate/server.test.ts",
      "sim/world.test.ts",
      "mods/prime/table.test.ts",
      "scripts/daily.test.ts",
    ],
    reads: (test) => ({ "mods/status/rows.test.ts": ["all"], "scripts/daily.test.ts": ["all"], "mods/pool/fleet.test.ts": ["all"] })[test] ?? [],
    accepts: [],
    reaches: () => new Set(),
  }
  const changed = [
    "AGENTS.md",
    "README.md",
    "bun.lock",
    "cmd/pool/usage-wording.test.ts",
    "cmd/status/pool-panel.sim.test.tsx",
    "effect-debt.json",
    "mods/status/package.json",
    "mods/status/pane-readings.ts",
    "mods/status/pane.test.ts",
    "mods/status/pane.ts",
    "mods/status/tui/pane.tsx",
    "scenarios/pool.ts",
    "tests/pool-fleet.test.ts",
  ]
  expect(packageAffected(status, changed)).toEqual([
    "cmd/orchestrate/server.test.ts",
    "cmd/pool/server.test.ts",
    "cmd/pool/usage-wording.test.ts",
    "cmd/status/pool-panel.sim.test.tsx",
    "cmd/status/server.test.ts",
    "mods/status/pane.test.ts",
    "mods/status/rows.test.ts",
    "sim/world.test.ts",
  ])
  const legs = mergeLegs("base", changed, status, { ...tools, projects: [".", "mods/pool", "mods/status", "cmd/status", "cmd/pool", "cmd/orchestrate", "sim", "mods/prime"] })
  // scenarios/pool.ts is the root project's, and the root project checks the package files it imports.
  expect(legs.find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "mods/status", "cmd/status", "cmd/pool", "cmd/orchestrate", "sim", "--no-pretty"])
  // The acceptance test it changed runs as a leg of this check, and what it changed in the install runs on the built pair.
  expect(legs.find((leg) => leg.name === "accept")?.note).toEndWith(" tests/pool-fleet.test.ts")
  expect(legs.map((leg) => leg.name)).toEqual(["lint", "debt", "types", "tests", "accept", "install", "scenarios"])
})

test("a new plain-Bun command (the leaf land, cmd/leaf/open.ts in mods/update/trees.ts COMMANDS) owes the acceptance test whose imports reach it", () => {
  // tests/cli-tree.test.ts runs every COMMANDS entry from this checkout; the land that added cmd/leaf/open.ts never named it.
  const commands: Repo = {
    ...repo,
    packages: [...repo.packages, { dir: "mods/update", name: "@dotfiles/opencode-update", deps: [] }, { dir: "cmd/leaf", name: "@dotfiles/opencode-cmd-leaf", deps: [] }],
    accepts: ["tests/cli-tree.test.ts", "tests/leaf-review.test.ts", "tests/primaries.test.ts"],
    reaches: (test) =>
      new Set(
        ({
          "tests/cli-tree.test.ts": ["tests/cli-tree.test.ts", "tests/cli-tree/run.ts", "mods/update/trees.ts"],
          "tests/leaf-review.test.ts": ["tests/leaf-review.test.ts", "scenarios/leaf-review.ts"],
          "tests/primaries.test.ts": ["tests/primaries.test.ts", "mods/orchestrate/primary.ts"],
        })[test] ?? [],
      ),
  }
  const legs = mergeLegs("base", ["cmd/leaf/open.ts", "cmd/leaf/server.ts", "mods/update/trees.ts", "tests/leaf-review.test.ts"], commands, tools)
  expect(legs.find((leg) => leg.name === "accept")?.note).toEndWith(" tests/cli-tree.test.ts tests/leaf-review.test.ts")
  // An acceptance test whose imports reach no changed file is not owed.
  expect(legs.find((leg) => leg.name === "accept")?.note).not.toContain("tests/primaries.test.ts")
})

test("a change to what a host installs runs the acceptance, the install rehearsal and the kept scenarios on the pair the fork builds", () => {
  const legs = mergeLegs("base", ["mods/prime/tui/table.ts", "README.md"], repo, { ...tools, fork: "/fork", reports: "/reports" })
  expect(legs.slice(4).map((leg) => ({ name: leg.name, argv: leg.argv, reads: leg.reads ?? [], needs: leg.needs ?? "" }))).toEqual([
    { name: "accept", argv: ["bun", "scripts/accept.ts", "--land", "base", "--json", "/reports/accept.json"], reads: [], needs: "" },
    { name: "install", argv: ["bun", "scenarios/run.ts", "--fork", "/fork", "--prewarm"], reads: ["mods/prime/tui/table.ts"], needs: "" },
    { name: "scenarios", argv: ["bun", "scenarios/run.ts", "--fork", "/fork", "--changed", "base..HEAD", "--run", "/reports/scenarios"], reads: ["mods/prime/tui/table.ts"], needs: "install" },
  ])
})

test("with no fork checkout named, the pair's legs still stand, on a path that holds none: they end red, not skipped", () => {
  const install = mergeLegs("base", ["mods/prime/tui/table.ts"], repo, tools).find((leg) => leg.name === "install")
  expect(install?.argv).toEqual(["bun", "scenarios/run.ts", "--fork", "OPENCODE_DEV-is-not-set", "--prewarm"])
})

test("an acceptance test changed alone runs the acceptance, and builds no pair", () => {
  const accepts: Repo = { ...repo, accepts: ["tests/leaf.test.ts"], reaches: () => new Set() }
  expect(mergeLegs("base", ["tests/leaf.test.ts"], accepts, tools).map((leg) => leg.name)).toEqual(["lint", "debt", "types", "tests", "accept"])
})

test("installed: a package's code, the skill it ships, what the install runs and resolves with; not its tests, specs or prose", () => {
  const staged: Repo = { ...repo, stages: new Set(["scripts/daily.ts"]) }
  const of = (files: ReadonlyArray<string>) => files.filter((file) => installed(staged, file))
  const held = ["mods/prime/tui/table.ts", "cmd/leaf/package.json", "decider/rule.ts", "mods/image/SKILL.md", "scripts/daily.ts", "bun.lock", "package.json", "patches/effect.patch"]
  expect(of(held)).toEqual(held)
  expect(of(["mods/prime/tui/table.test.ts", "mods/prime/table.sim.test.tsx", "mods/prime/a.bench.ts", "mods/orchestrate/MergeQueue.tla", "mods/orchestrate/MergeQueue.cfg", "mods/pool/SPEC.md", "README.md", "scripts/gate.ts", "scenarios/pool.ts", "tests/leaf.test.ts"])).toEqual([])
})

test("a red test is laid to the changed paths that select it, and an acceptance test to those it imports or drives", () => {
  const changed = ["mods/orchestrate/primary.ts", "mods/prime/tui/table.ts", "README.md"]
  expect(readBy(repo, changed, "cmd/orchestrate/server.test.ts")).toEqual(["mods/orchestrate/primary.ts"])
  expect(readBy(repo, changed, "scripts/daily.test.ts")).toEqual(changed)
  // No import says what this one reads: its own package's change is the nearest thing.
  expect(readBy(repo, changed, "mods/orchestrate/primary.test.ts")).toEqual(["mods/orchestrate/primary.ts"])
  const driven: Repo = { ...repo, reaches: () => new Set(["mods/orchestrate/primary.ts"]), drives: (_accept, file) => file === "README.md" }
  expect(drivenBy(driven, changed, "tests/leaf.test.ts")).toEqual(["mods/orchestrate/primary.ts", "README.md"])
})

it.effect("on this repository, a new COMMANDS entry owes tests/cli-tree.test.ts, and a change it does not import does not", () =>
  Effect.gen(function* () {
    const workspace = yield* Effect.promise(() => Reach.load())
    const known = new Set(workspace.files)
    const here: Repo = { ...repo, accepts: Reach.acceptanceTests(workspace), reaches: (accept) => Reach.importReach(workspace, accept, known) }
    expect(owedAccepts(here, ["cmd/leaf/open.ts", "mods/update/trees.ts"])).toContain("tests/cli-tree.test.ts")
    expect(owedAccepts(here, ["mods/leaf/model.ts"])).not.toContain("tests/cli-tree.test.ts")
  }))

test("effect-debt.json alone runs the debt ratchet and the @reads all tests, nothing else", () => {
  expect(mergeLegs("base", ["effect-debt.json"], repo, tools).map((leg) => [leg.name, leg.argv[0]])).toEqual([["lint", "true"], ["debt", "bun"], ["types", "true"], ["tests", "bun"]])
})

test("the legs typecheck the changed and dependent projects, the root's for a test root's folder outside the packages", () => {
  const legs = mergeLegs("base", ["mods/orchestrate/primary.ts", "scripts/daily.ts"], repo, tools)
  expect(legs.find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "mods/orchestrate", "cmd/orchestrate", "--no-pretty"])
  expect(legs.find((leg) => leg.name === "tests")?.argv).toEqual(["bun", "scripts/gate.ts", "--tests", "base", "cmd/orchestrate/server.test.ts", "mods/orchestrate/sqlite/boundary.test.ts", "mods/prime/emphasis.test.ts", "scripts/daily.test.ts"])
})

// Two reds landed on main because their change selected neither leg (2026-12-02): the runner's FAIL line (d6948ad1,
// scenarios/runner/main.ts) broke scripts/scenario-runner.test.ts, which imports it through the fake set; and
// scenarios/kept/verify-machine.ts (3667817a) brought mods/subagents/same.ts into the root project, whose
// noUncheckedIndexedAccess it did not pass. Both plans said "no changed package".
test("a change to scenarios/ runs the --changed tests and typechecks the root project", () => {
  const runner = mergeLegs("base", ["scenarios/runner/main.ts"], repo, tools)
  expect(runner.find((leg) => leg.name === "tests")?.argv).toEqual(["bun", "scripts/gate.ts", "--tests", "base", "mods/orchestrate/sqlite/boundary.test.ts", "mods/prime/emphasis.test.ts", "scripts/daily.test.ts"])
  expect(runner.find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "--no-pretty"])
  const kept = mergeLegs("base", ["scenarios/kept/index.ts", "scenarios/kept/verify-machine.ts"], repo, tools)
  expect(kept.find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "--no-pretty"])
})

test("a package's change typechecks the root project too: the root checks the package files it imports under its own options", () => {
  expect(mergeLegs("base", ["mods/prime/tui/table.ts"], repo, tools).find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "mods/prime", "--no-pretty"])
})

test("a folder with no tsconfig of its own is typechecked in the root project, never dropped", () => {
  const noDecider = { ...tools, projects: [".", "mods/orchestrate", "cmd/orchestrate", "mods/prime", "sim"] }
  expect(mergeLegs("base", ["decider/rule.ts"], repo, noDecider).find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "mods/orchestrate", "--no-pretty"])
})
