// @reads all
// @reads-reason scans the repository's sources for names that must be gone
// Run ledger-one, row D-D: the run directory (tmp/orchestrate/<run>: plan.md, a unit's spec.md, log.md, requests and findings, a verify's batch files) and the skill scripts the plugins ran to read and write it.
// A repo law: it names what may not come back. The one-time import beside the new store
// still reads the old place, so it is the one exception, until the hosts are moved and it goes too.
// Row D-D is not finished: OWED holds, per law, the exact files that still name the old store (sim/owed-law.ts), so one
// file more or fewer is red. What the row has left, each step taking its files off a line and deleting an empty line:
// - the roles' prompts (agents.json, written by `bun run agents` from the orchestrate skill's protocol.md and this
//   repository's orchestrator.md) tell every role to keep its unit in run files: they must name the ledger's documents
//   and calls (mods/orchestrate/run-docs.ts), and the skill's scripts go;
// - a measured reason's receipt (EVIDENCE_ROOT in mods/orchestrate/reasons.ts) is a file under the run directory: it
//   must be a ledger document, or sit under a root of its own; then the two recorded fixtures that quote that path;
// - a verifier's hand-back names its findings by a file (findingsPathOf, batchFileOf and the digest's backfill, with
//   their tests): it must name the document.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Glob } from "bun"
import { Effect, FileSystem } from "effect"
import { describe } from "bun:test"
import { lawsOf, must, type Owed } from "../sim/owed-law.ts"

const KEPT: ReadonlyArray<string> = ["scripts/ledger-gone-rundir.test.ts","mods/orchestrate/ledger/import-runs.ts","mods/orchestrate/ledger/import-runs.test.ts"]
const SCOPE: ReadonlyArray<string> = ["mods/**/*.{ts,tsx,json}","cmd/**/*.{ts,tsx,json}","scripts/**/*.{ts,tsx,json}","tests/**/*.{ts,tsx,json}","scenarios/**/*.{ts,tsx,json}"]
const SOURCES = SCOPE.flatMap((glob) => [...new Glob(glob).scanSync()]).filter((file) => !file.includes("node_modules/") && !KEPT.includes(file)).sort()

/** A name of the old store, and the pattern that finds it. */
const GONE: ReadonlyArray<readonly [string, RegExp]> = [
  ["the run directory", /tmp\/orchestrate/],
  ["the skill's log and status scripts", /skills\/orchestrate\/scripts\/(log|status|transition)\.ts|\bstatusScript\b|\bUNIT_LOG\b/],
  ["a unit's files by name", /\blog\.md\b|\bspec\.md\b|round-\$?\{?[A-Za-z0-9]*\}?-(request|findings)\.md|batch-[^"\x60]*-findings\.md/],
]

/** The old store's own files. */
const FILES: ReadonlyArray<string> = ["mods/orchestrate/filestore/unit-logs.ts","mods/orchestrate/filestore/run-files.ts","mods/orchestrate/filestore/run-records.ts","mods/orchestrate/unit-log.ts","mods/status/process/run-tables.ts"]

/** The files of `files` (paths from the repository's root, where the laws run) that `keep` holds of. */
const filterFiles = (files: ReadonlyArray<string>, keep: (fs: FileSystem.FileSystem, at: string) => Effect.Effect<boolean, unknown>) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.filter(files, (file) => keep(fs, file)))

/** Every file found, closed by a bracket: an owed line holds the whole list, never a prefix of it. */
const foundIn = (files: ReadonlyArray<string>) => `still in [${files.join(", ")}]`

const UNIT = "ledger-one-rundir-gone"
/** The laws row D-D has not met yet: its unit deletes these lines, and none is ever added. */
const OWED: ReadonlyMap<string, Owed> = new Map([
  [
    "the run directory",
    { unit: UNIT, fails: foundIn(["cmd/orchestrate/commitments-offered-6d5f9bce.fixture.json", "cmd/orchestrate/refusal-texts-1abc6873.fixture.json", "mods/orchestrate/agents.json", "mods/orchestrate/reasons.ts"]) },
  ],
  ["the skill's log and status scripts", { unit: UNIT, fails: foundIn(["mods/orchestrate/agents.json"]) }],
  [
    "a unit's files by name",
    { unit: UNIT, fails: foundIn(["cmd/orchestrate/pass-recorded.sim.test.ts", "mods/digest/backfill.test.ts", "mods/orchestrate/agents.json", "mods/orchestrate/digest.test.ts", "mods/orchestrate/git/fleet.test.ts"]) },
  ],
])
const law = lawsOf(OWED)

/** Holds `files` to none that `keep` holds of. */
const none = (files: ReadonlyArray<string>, keep: (fs: FileSystem.FileSystem, at: string) => Effect.Effect<boolean, unknown>) =>
  Effect.flatMap(filterFiles(files, keep), (found) => must(found.length === 0, foundIn(found))).pipe(Effect.provide(BunServices.layer))

describe("D-D: the old store stays gone", () => {
  for (const [name, pattern] of GONE)
    law(name, "no source names it", () => none(SOURCES, (fs, at) => Effect.map(fs.readFileString(at), (text) => pattern.test(text))))

  law("the old store's files", "they are deleted", () => none(FILES, (fs, at) => fs.exists(at)))
})
