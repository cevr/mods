// What a land's merge check selects (scripts/merge-check.ts), on a small repository written out here.
import { expect, test } from "bun:test"
import { affected, mergeLegs, type Repo } from "./merge-check.ts"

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
}

const tools = { bun: "bun", oxlint: "oxlint", typecheck: (projects: ReadonlyArray<string>) => ["check", ...projects], projects: [".", "decider", "mods/orchestrate", "cmd/orchestrate", "mods/prime", "sim"], exists: () => true }

test("a package's change runs the tests of each package whose package.json names it, and its own @reads all tests", () => {
  // cmd/orchestrate/server.test.ts imports @dotfiles/opencode-orchestrate, which `bun test --changed` does not follow.
  expect(affected(repo, ["mods/orchestrate/primary.ts"])).toEqual(["cmd/orchestrate/server.test.ts", "mods/orchestrate/sqlite/boundary.test.ts"])
})

test("a package two workspace links away is not the land's: the full run after the land has it", () => {
  expect(affected(repo, ["mods/orchestrate/primary.ts"])).not.toContain("sim/world.test.ts")
  expect(affected(repo, ["cmd/orchestrate/server.ts"])).toEqual(["sim/world.test.ts"])
})

test("a change no package depends on runs only what imports it and its own @reads all tests", () => {
  expect(affected(repo, ["mods/prime/tui/table.ts"])).toEqual(["mods/prime/emphasis.test.ts"])
})

test("outside the packages a top folder is its own: a change under tests/ runs no scripts/ @reads all test", () => {
  expect(affected(repo, ["tests/primaries/run.ts"])).toEqual([])
  expect(affected(repo, ["scripts/daily.ts"])).toEqual(["scripts/daily.test.ts"])
})

test("a narrow @reads runs its test only when it matches", () => {
  expect(affected(repo, [".claude/skills/verify-opencode/SKILL.ts"])).toEqual(["scripts/verify-docs-reader.test.ts"])
})

test("a docs-only change selects no test and runs no leg", () => {
  expect(affected(repo, ["README.md", "AGENTS.md", "mods/prime/README.md"])).toEqual([])
  expect(mergeLegs("base", ["README.md", "AGENTS.md"], repo, tools).map((leg) => [leg.name, leg.argv[0]])).toEqual([["lint", "true"], ["debt", "true"], ["types", "true"], ["tests", "true"]])
})

test("the lock file runs every test", () => {
  expect(affected(repo, ["bun.lock"])).toEqual(repo.tests.toSorted())
})

test("the legs typecheck the changed and dependent projects, the root's for a folder outside the packages", () => {
  const legs = mergeLegs("base", ["mods/orchestrate/primary.ts", "tests/primaries/run.ts"], repo, tools)
  expect(legs.find((leg) => leg.name === "types")?.argv).toEqual(["check", ".", "mods/orchestrate", "cmd/orchestrate", "--no-pretty"])
  expect(legs.find((leg) => leg.name === "tests")?.argv).toEqual(["bun", "scripts/gate.ts", "--tests", "base", "cmd/orchestrate/server.test.ts", "mods/orchestrate/sqlite/boundary.test.ts"])
})
