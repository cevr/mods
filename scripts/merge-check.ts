// A land's merge check (scripts/gate.ts --merge <base>): lint, the debt ratchet and the typecheck of what changed, and
// only the tests the change affects. The tests are two runs, one after the other (`landRuns`, `gate.ts --tests`):
// - `bun test --changed=<base>` over the test roots: the tests whose imports reach a changed file;
// - the tests it cannot see (`affected`): every test of a package whose package.json names a changed package (an
//   import through a workspace link, as cmd/orchestrate/server.test.ts imports @dotfiles/opencode-orchestrate); every
//   `@reads all` test of a changed package; every test whose narrow `@reads` globs match a changed path; and a changed
//   test itself. Outside the workspace packages, a top folder (scripts, tests, scenarios) is a package of its own.
// A documentation file (`*.md`) changes no package, so a docs-only change runs no test, no typecheck and no lint.
// A change to a shared input (the lock file, the root manifest, Bun's or TypeScript's config) changes every package.
// The repo laws (bunfig.toml's pathIgnorePatterns) never run here. After the land, `gate.ts --deep` runs every test and
// every law, and a red is reported, not a block.
import { Array as Arr, Option } from "effect"
import { ALL_READS, readMatcher } from "./read-declarations.ts"

/** A workspace package: its folder, its name and the names of the workspace packages it depends on. */
export interface Package {
  readonly dir: string
  readonly name: string
  readonly deps: ReadonlyArray<string>
}

/** What the selection reads of the repository: its packages, its test files (no tests/, no laws) and each test's `@reads`. */
export interface Repo {
  readonly packages: ReadonlyArray<Package>
  readonly tests: ReadonlyArray<string>
  readonly reads: (test: string) => ReadonlyArray<string>
}

/** The root package's folder: everything outside a workspace package (scripts/, tests/, scenarios/). */
export const ROOT_PACKAGE = "."

/** Inputs every package reads. */
export const SHARED = ["bun.lock", "package.json", "bunfig.toml", "tsconfig.json"]

/** Documentation: no package reads it. */
export const isDoc = (file: string) => file.endsWith(".md")

/** The package `file` belongs to; outside every workspace package, its top folder (scripts, tests, scenarios), else the root. */
export const packageOf = (packages: ReadonlyArray<Package>, file: string): string =>
  Option.match(Arr.findFirst(packages, (each) => file.startsWith(`${each.dir}/`)), {
    onNone: () => Option.getOrElse(Option.fromUndefinedOr(/^([^/]+)\//.exec(file)?.[1]), () => ROOT_PACKAGE),
    onSome: (found) => found.dir,
  })

/** The packages a change touches; a shared input touches them all. */
export const changedPackages = (packages: ReadonlyArray<Package>, changed: ReadonlyArray<string>): ReadonlySet<string> => {
  const sources = changed.filter((file) => !isDoc(file))
  if (sources.some((file) => SHARED.includes(file))) return new Set([ROOT_PACKAGE, ...packages.map((each) => each.dir)])
  return new Set(sources.map((file) => packageOf(packages, file)))
}

/**
 * The packages whose package.json names one of `changed`; `changed` themselves not among them. One step: the graph's
 * cycles (prime, update, orchestrate, subagents, queue) make its closure nearly every package, so a test two workspace
 * links away is the full run's after the land (`gate.ts --deep`), not the land's.
 */
export const dependents = (packages: ReadonlyArray<Package>, changed: ReadonlySet<string>): ReadonlySet<string> => {
  const seeds = packages.filter((each) => changed.has(each.dir))
  const names = new Set(seeds.map((each) => each.name))
  return new Set(packages.flatMap((each) => Arr.filter([each.dir], (dir) => !changed.has(dir) && each.deps.some((dep) => names.has(dep)))))
}

/** The tests `bun test --changed` cannot see that the change affects, sorted. */
export const affected = (repo: Repo, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
  const own = changedPackages(repo.packages, changed)
  if (own.size === 0) return []
  if (changed.some((file) => SHARED.includes(file))) return repo.tests.toSorted()
  const down = dependents(repo.packages, own)
  const matched = (test: string) => {
    const reads = repo.reads(test)
    if (reads.includes(ALL_READS)) return own.has(packageOf(repo.packages, test))
    return reads.length > 0 && changed.some(readMatcher(reads))
  }
  return repo.tests.filter((test) => changed.includes(test) || down.has(packageOf(repo.packages, test)) || matched(test)).toSorted()
}

/** The folders the land's `bun test --changed` looks in (tests/ is `bun run accept`). */
export const ROOTS = ["./mods", "./cmd", "./decider", "./lint", "./scripts", "./sim", "./sim-tui", "./testbeds"]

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
  const sources = changed.filter((file) => /\.tsx?$/.test(file) && tools.exists(file))
  const own = changedPackages(repo.packages, changed)
  const dirs = new Set(repo.packages.map((each) => each.dir))
  // A folder outside the workspace packages (scripts, tests, scenarios) is the root project's.
  const reach = new Set([...own, ...dependents(repo.packages, own)].map((dir) => [ROOT_PACKAGE, dir][Number(dirs.has(dir))]!))
  const projects = tools.projects.filter((project) => reach.has(project))
  const tests = affected(repo, changed).filter(tools.exists)
  const lint = Arr.match(sources, {
    onEmpty: () => [skipped("lint", "no changed source"), skipped("debt", "no changed source")],
    onNonEmpty: (files) => [
      { name: "lint", argv: [tools.oxlint, "--quiet", ...files.map((file) => `./${file}`)], note: `${files.length} changed files` },
      { name: "debt", argv: [tools.bun, "scripts/effect-debt.ts", "--check", "--since", base], note: "changed files" },
    ],
  })
  const types = Arr.match(projects, {
    onEmpty: () => skipped("types", "no changed package"),
    onNonEmpty: (some) => ({ name: "types", argv: [...tools.typecheck(some), "--no-pretty"], note: `${some.length} projects` }),
  })
  const run = Arr.match([...own], {
    onEmpty: () => skipped("tests", "no changed package"),
    onNonEmpty: () => ({ name: "tests", argv: [tools.bun, "scripts/gate.ts", "--tests", base, ...tests], note: `--changed=${base} + ${tests.length} affected` }),
  })
  return [...lint, types, run]
}
