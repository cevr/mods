// A land's merge check (scripts/gate.ts --merge <base>): lint, the debt ratchet and the typecheck of what changed, and
// only the tests the change affects. The tests are two runs, one after the other (`landRuns`, `gate.ts --tests`):
// - `bun test --changed=<base>` over the test roots: the tests whose imports reach a changed file;
// - the tests it cannot see (`affected`): every test of a package whose package.json names a changed package (an
//   import through a workspace link, as cmd/orchestrate/server.test.ts imports @dotfiles/opencode-orchestrate); every
//   `@reads all` test of a changed package; every test whose narrow `@reads` globs match a changed path; and a changed
//   test itself.
// A file changes a package only inside a workspace package or a test root's folder (scripts/, testbeds/). A root file
// (bun.lock, package.json, effect-debt.json, …), a document (`*.md`), tests/ (`bun run accept`) and scenarios/
// change none: they add no test to `affected`. Changed code anywhere (scenarios/ and tests/ included) still runs the
// `--changed` run, which finds the tests importing it, and typechecks the root project, which checks it or imports it.
// A package.json change is its package's. effect-debt.json runs the debt ratchet.
// The acceptance tests a change owes are named in the tests leg's note (`owedAccepts`): each changed one, and each whose
// relative imports reach a changed file (scripts/reach.ts `importReach`), as tests/cli-tree.test.ts reaches
// mods/update/trees.ts, the registry of plain-Bun commands.
// The run after the land (`gate.ts --deep`) runs every test and every repo law, and a red is reported, not a block.
import { Array as Arr, Option } from "effect"
import { ALL_READS, readMatcher } from "./read-declarations.ts"

/** A workspace package: its folder, its name and the names of the workspace packages it depends on. */
export interface Package {
  readonly dir: string
  readonly name: string
  readonly deps: ReadonlyArray<string>
}

/**
 * What the selection reads of the repository: its packages, its test files (no tests/, no laws) and each test's
 * `@reads`; and its acceptance tests (tests/*.test.ts) with the files each one's imports reach.
 */
export interface Repo {
  readonly packages: ReadonlyArray<Package>
  readonly tests: ReadonlyArray<string>
  readonly reads: (test: string) => ReadonlyArray<string>
  readonly accepts: ReadonlyArray<string>
  readonly reaches: (accept: string) => ReadonlySet<string>
}

/**
 * The acceptance tests a change owes (`bun run accept` runs them, the merge check names them): each changed one, and
 * each whose imports reach a changed file, as `--changed` selects the other tests. tests/cli-tree.test.ts imports
 * mods/update/trees.ts, so a new plain-Bun command (a COMMANDS entry) owes it.
 */
export const owedAccepts = (repo: Repo, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
  const own = changed.filter((file) => /^tests\/.*\.test\.tsx?$/.test(file))
  const reached = repo.accepts.filter((accept) => {
    const reaches = repo.reaches(accept)
    return changed.some((file) => reaches.has(file))
  })
  return [...new Set([...own, ...reached])].toSorted()
}

/** The folders the land's `bun test --changed` looks in (tests/ is `bun run accept`). */
export const ROOTS = ["./mods", "./cmd", "./decider", "./lint", "./scripts", "./sim", "./sim-tui", "./testbeds"]

const ROOT_DIRS = ROOTS.map((root) => root.slice(2))

/** The package `file` belongs to: its workspace package, else its test root's folder (scripts, testbeds), else none. */
export const packageOf = (packages: ReadonlyArray<Package>, file: string): Option.Option<string> =>
  Option.orElse(
    Option.map(Arr.findFirst(packages, (each) => file.startsWith(`${each.dir}/`)), (found) => found.dir),
    () => Arr.findFirst(ROOT_DIRS, (dir) => file.startsWith(`${dir}/`)),
  )

/** The packages a change touches; a document touches none. */
export const changedPackages = (packages: ReadonlyArray<Package>, changed: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(changed.filter((file) => !file.endsWith(".md")).flatMap((file) => Option.toArray(packageOf(packages, file))))

/**
 * The packages whose package.json names one of `changed`, changed themselves or not. One step: the graph's
 * cycles (prime, update, orchestrate, subagents, queue) make its closure nearly every package, so a test two workspace
 * links away is the full run's after the land (`gate.ts --deep`), not the land's.
 */
export const dependents = (packages: ReadonlyArray<Package>, changed: ReadonlySet<string>): ReadonlySet<string> => {
  const seeds = packages.filter((each) => changed.has(each.dir))
  const names = new Set(seeds.map((each) => each.name))
  return new Set(packages.flatMap((each) => Arr.filter([each.dir], () => each.deps.some((dep) => names.has(dep)))))
}

/** The tests `bun test --changed` cannot see that the change affects, sorted. */
export const affected = (repo: Repo, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
  const own = changedPackages(repo.packages, changed)
  const down = dependents(repo.packages, own)
  const within = (test: string, dirs: ReadonlySet<string>) => Option.exists(packageOf(repo.packages, test), (dir) => dirs.has(dir))
  const matched = (test: string) => {
    const reads = repo.reads(test)
    if (reads.includes(ALL_READS)) return within(test, own)
    return reads.length > 0 && changed.some(readMatcher(reads))
  }
  return repo.tests.filter((test) => changed.includes(test) || within(test, down) || matched(test)).toSorted()
}

/** The merge check's two test runs, as argv lists: `--changed=<base>` over the roots, then the affected files, if any. */
export const landRuns = (bun: string, base: string, files: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => [
  [bun, "test", "--parallel=4", "--timeout", "300000", `--changed=${base}`, ...ROOTS],
  ...Arr.match(files, { onEmpty: () => [], onNonEmpty: (some) => [[bun, "test", "--parallel=4", "--timeout", "300000", ...some.map((file) => `./${file}`)]] }),
]

/** A leg the merge check runs: its name, its command and what its summary notes. */
export interface LegSpec {
  readonly name: string
  readonly argv: ReadonlyArray<string>
  readonly note: string
}

/** What the legs need from the host. */
export interface Tools {
  readonly bun: string
  readonly oxlint: string
  /** The typecheck of the given projects (scripts/typecheck.ts). */
  readonly typecheck: (projects: ReadonlyArray<string>) => ReadonlyArray<string>
  /** The projects with a tsconfig.json, by folder (the root's is "."). */
  readonly projects: ReadonlyArray<string>
  readonly exists: (file: string) => boolean
}

const skipped = (name: string, note: string): LegSpec => ({ name, argv: ["true"], note })

/** The merge check's legs over the paths changed since `base` (each still on disk or not). */
export const mergeLegs = (base: string, changed: ReadonlyArray<string>, repo: Repo, tools: Tools): ReadonlyArray<LegSpec> => {
  const code = changed.filter((file) => /\.tsx?$/.test(file))
  const sources = code.filter(tools.exists)
  const own = changedPackages(repo.packages, changed)
  // A folder with no tsconfig of its own (scripts, scenarios, tests, decider, …) is the root project's. The root project
  // also checks every package file its own files import, under its own options (noUncheckedIndexedAccess, which no
  // package sets): so any changed code typechecks the root too. Its check is incremental (`-b`), so this costs little.
  const projectOf = (file: string) => Option.getOrElse(Arr.findFirst(tools.projects, (project) => project !== "." && (file === project || file.startsWith(`${project}/`))), () => ".")
  const reach = new Set([...Arr.match(code, { onEmpty: () => [], onNonEmpty: () => ["."] }), ...code.map(projectOf), ...[...dependents(repo.packages, own)].map(projectOf)])
  const projects = tools.projects.filter((project) => reach.has(project))
  const tests = affected(repo, changed).filter(tools.exists)
  const lint = Arr.match(sources, {
    onEmpty: () => skipped("lint", "no changed source"),
    onNonEmpty: (files) => ({ name: "lint", argv: [tools.oxlint, "--quiet", ...files.map((file) => `./${file}`)], note: `${files.length} changed files` }),
  })
  const debt = Arr.match([...sources, ...changed.filter((file) => file === "effect-debt.json")], {
    onEmpty: () => skipped("debt", "no changed source"),
    onNonEmpty: () => ({ name: "debt", argv: [tools.bun, "scripts/effect-debt.ts", "--check", "--since", base], note: "changed files" }),
  })
  // The acceptance tests (tests/) are `bun run accept`'s: the land names those the change owes, so it is seen that accept owes them.
  const owed = Arr.match(owedAccepts(repo, changed), { onEmpty: () => "", onNonEmpty: (some) => `; accept owes ${some.join(" ")}` })
  const types = Arr.match(projects, {
    onEmpty: () => skipped("types", "no changed code"),
    onNonEmpty: (some) => ({ name: "types", argv: [...tools.typecheck(some), "--no-pretty"], note: `${some.length} projects` }),
  })
  // Code outside the packages (scenarios/, tests/) is still what tests import: `--changed` finds them.
  const run = Arr.match([...own, ...code], {
    onEmpty: () => skipped("tests", `no changed package or code${owed}`),
    onNonEmpty: () => ({ name: "tests", argv: [tools.bun, "scripts/gate.ts", "--tests", base, ...tests], note: `--changed=${base} + ${tests.length} affected${owed}` }),
  })
  return [lint, debt, types, run]
}
