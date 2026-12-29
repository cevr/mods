// The lines of a merge queue's run (mods/orchestrate/MergeQueue.tla) are the merge check's legs (scripts/merge-check.ts), and
// nothing verifies after them: a batch that changes what gets installed runs the acceptance and the kept scenarios its
// change reaches as a leg of the same list, not as a note of what is owed after the land.
import { lawsOf, must } from "../sim/owed-law.ts"
import { mergeLegs, type Repo, type Tools } from "./merge-check.ts"

const law = lawsOf(new Map([["ThePairsLinesAreTheRuns", { unit: "merge-queue-lines", fails: "the legs leave the built pair unverified" }]]))

const repo: Repo = {
  packages: [{ dir: "cmd/leaf", name: "@dotfiles/opencode-cmd-leaf", deps: [] }],
  tests: ["cmd/leaf/server.test.ts"],
  reads: () => [],
  loads: () => new Set(),
  accepts: ["tests/leaf.test.ts"],
  reaches: () => new Set(["cmd/leaf/server.ts"]),
}
const tools: Tools = { bun: "bun", oxlint: "oxlint", typecheck: (projects) => ["tsc", ...projects], projects: ["."], exists: () => true }
/** The legs a change runs, each as its command. */
const legs = (changed: ReadonlyArray<string>) => mergeLegs("base", changed, repo, tools)

law("ThePairsLinesAreTheRuns", "an installed file's change runs its acceptance as a leg; a document's runs none", () => {
  const installed = legs(["cmd/leaf/server.ts"])
  const accepts = (all: ReturnType<typeof legs>) => all.filter((leg) => leg.argv.includes("scripts/accept.ts"))
  const owed = installed.filter((leg) => leg.note.includes("accept owes"))
  return must(
    accepts(installed).length === 1 && owed.length === 0 && accepts(legs(["README.md"])).length === 0,
    `the legs leave the built pair unverified: ${installed.map((leg) => leg.name).join(", ")}${owed.map((leg) => ` (${leg.note})`).join("")}`,
  )
})
