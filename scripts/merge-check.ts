// A land's merge check (scripts/gate.ts --merge <base>): lint, the debt ratchet and the typecheck of what changed, and
// only the tests the change affects. The tests are two runs, one after the other (`landRuns`, `gate.ts --tests`):
// - `bun test --changed=<base>` over the test roots: the tests whose imports reach a changed file;
// - the tests it cannot see (`affected`): every test of a package whose package.json names a changed package (an
//   import through a workspace link, as cmd/orchestrate/server.test.ts imports @dotfiles/opencode-orchestrate); every
//   `@reads all` test, of any package, on any change; every test whose narrow `@reads` globs match a changed path;
//   every test whose load reach (scripts/reach.ts `loadReach`: imports, files named by path, plugin folders loaded by
//   path) holds a changed path; and a changed test itself.
// A file changes a package only inside a workspace package or a test root's folder (scripts/, testbeds/). A root file
// (bun.lock, package.json, effect-debt.json, …), a document (`*.md`), tests/ (`bun run accept`) and scenarios/
// change none: they add no test to `affected` but the `@reads all` tests and those that load them. Changed code anywhere (scenarios/ and tests/ included) still runs the
// `--changed` run, which finds the tests importing it, and typechecks the root project, which checks it or imports it.
// A package.json change is its package's. effect-debt.json runs the debt ratchet.
// The acceptance tests a change owes (`owedAccepts`) run as a leg: each changed one, and each whose relative imports
// reach a changed file (scripts/reach.ts `importReach`), as tests/cli-tree.test.ts reaches mods/update/trees.ts, the
// registry of plain-Bun commands.
// A change to what a host installs (`installed`) also runs on the pair a host would get (scenarios/runner/pair.ts): the
// install rehearsal makes it as the update does, the release build and its plugin tree, and the kept scenarios the
// change reaches boot it. The gate adds the lines no change selects: every other test, the repo laws and the owed
// acceptance files. Nothing verifies after the land.
import { Array as Arr, Option, Schema } from "effect"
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
  /** The files a test loads (scripts/reach.ts `loadReach`): its imports, the files its code names, the plugin folders it loads. */
  readonly loads: (test: string) => Pick<ReadonlySet<string>, "has">
  readonly accepts: ReadonlyArray<string>
  readonly reaches: (accept: string) => ReadonlySet<string>
  /** Whether an acceptance test reads a file any way it can: by import, by path, as a plugin or as a command. */
  readonly drives?: (accept: string, file: string) => boolean
  /** The files the install itself runs outside the packages: scripts/daily.ts and what it imports. */
  readonly stages?: Pick<ReadonlySet<string>, "has">
}

/** A package's files no host loads: its tests, benches and fixtures, its specs, and its prose but a skill it ships. */
const UNLOADED = /(?:\.(?:test|bench|fixture)\.tsx?|\.tla|\.cfg|(?<!(?:^|\/)SKILL)\.md)$/

/** Whether a host's install holds `file` and runs it: a package's own code, what the install runs, or what it resolves with. */
export const installed = (repo: Repo, file: string): boolean =>
  (/^(?:mods|cmd|decider)\//.test(file) && !UNLOADED.test(file)) || file === "package.json" || file === "bun.lock" || file.startsWith("patches/") || (repo.stages?.has(file) ?? false)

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

/**
 * The tests a package's change selects (the rule before 2026-12-16, kept whole so the selection only widens): a changed
 * test, the tests of each package that names a changed one, a `@reads all` test of a changed package, and a narrow
 * `@reads` that matches. Sorted.
 */
export const packageAffected = (repo: Repo, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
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

/**
 * The tests `bun test --changed` cannot see that the change can break, sorted: `packageAffected`'s, every `@reads all`
 * test (its scope is not known, so no change is outside it), and every test whose load reach (`Repo.loads`) holds a
 * changed path. The hold-cause land (528d020d..1dd77e09) changed mods/subagents/subagent-row.ts, which
 * cmd/prime/prime-dock-held.sim.test.tsx reaches only through the plugin folder the simulated TUI loads by path.
 */
export const affected = (repo: Repo, changed: ReadonlyArray<string>): ReadonlyArray<string> => {
  const old = new Set(packageAffected(repo, changed))
  const reads = (test: string) => repo.reads(test).includes(ALL_READS) || changed.some((file) => repo.loads(test).has(file))
  return repo.tests.filter((test) => old.has(test) || reads(test)).toSorted()
}

/** The changed paths a test reads, as the selection reads it: those whose change alone selects it, and itself; when there are none, those of its own package. */
export const readBy = (repo: Repo, changed: ReadonlyArray<string>, test: string): ReadonlyArray<string> => {
  const alone = { ...repo, tests: [test] }
  const home = packageOf(repo.packages, test)
  return Arr.match(changed.filter((file) => file === test || affected(alone, [file]).length > 0), {
    onEmpty: () => changed.filter((file) => Option.exists(packageOf(repo.packages, file), (dir) => Option.contains(home, dir))),
    onNonEmpty: (some) => some,
  })
}

/** The changed paths an acceptance test reads. */
export const drivenBy = (repo: Repo, changed: ReadonlyArray<string>, accept: string): ReadonlyArray<string> =>
  changed.filter((file) => file === accept || repo.reaches(accept).has(file) || (repo.drives?.(accept, file) ?? false))

/** The test files a Bun junit report (`bun test --reporter=junit`) names, from the repository's root, sorted. */
export const reportedFiles = (xml: string): ReadonlyArray<string> => suiteFiles(xml, () => true)

/** The test files a Bun junit report says failed, from the repository's root, sorted. */
export const failedFiles = (xml: string): ReadonlyArray<string> => suiteFiles(xml, (failures) => failures > 0)

const suiteFiles = (xml: string, keep: (failures: number) => boolean): ReadonlyArray<string> =>
  [...new Set([...xml.matchAll(/<testsuite\b([^>]*)>/g)].flatMap((match) => {
    const attrs = String(match[1])
    const count = (name: string) => Number(Option.getOrElse(Option.fromNullishOr(new RegExp(`\\b${name}="(\\d+)"`).exec(attrs)), () => ["", "0"])[1])
    const file = Option.map(Option.fromNullishOr(/\bfile="([^"]+)"/.exec(attrs)), (found) => String(found[1]).replace(/^\.\//, ""))
    return Option.toArray(Option.filter(file, () => keep(count("failures") + count("errors"))))
  }))].toSorted()

/** A deep run's outcome at a commit: `gate.ts --deep` writes one after each land, the merge check reads its base's. */
export const Health = Schema.Struct({ commit: Schema.String, failed: Schema.Array(Schema.String) })
export type Health = typeof Health.Type
const HealthJson = Schema.fromJsonString(Health)
export const encodeHealth = Schema.encodeSync(HealthJson)
export const decodeHealth = Schema.decodeUnknownOption(HealthJson)

/**
 * What the merge check says of its base, from the latest deep run at the base or an ancestor (`behind` commits back):
 * the base's red files the selection holds (`selected`), so a red the change did not make is named as the base's, and
 * no deep run at all is said too. Main must not stay red unseen behind green land gates.
 */
export const baseNote = (base: string, found: Option.Option<{ readonly health: Health; readonly behind: number }>, selected: ReadonlyArray<string>): string =>
  Option.match(found, {
    onNone: () => `no deep run recorded at the base ${base}`,
    onSome: ({ health, behind }) => {
      const at = [`${health.commit.slice(0, 8)}, ${behind} commits before the base`, `the base ${health.commit.slice(0, 8)}`][Number(behind === 0)]
      const chosen = new Set(selected)
      const ours = health.failed.filter((file) => chosen.has(file))
      const others = health.failed.length - ours.length
      if (health.failed.length === 0) return `deep run green at ${at}`
      const named = Arr.match(ours, { onEmpty: () => "", onNonEmpty: (some) => ` on ${some.length} selected: ${some.join(" ")}` })
      const rest = ["", `${[" ", "; "][Number(ours.length > 0)]}${others} more outside the selection`][Number(others > 0)]
      return `BASE RED: the deep run at ${at} failed${named}${rest}`
    },
  })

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
  /** The changed paths the leg reads, what a red one is laid to when it names nothing finer. */
  readonly reads?: ReadonlyArray<string>
  /** The leg this one runs on the outcome of: when that one is red, this one is not run. */
  readonly needs?: string
  /** The units whose law the leg is. */
  readonly units?: ReadonlyArray<string>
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
  /** The fork checkout the pair is built from (OPENCODE_DEV). */
  readonly fork?: string
  /** The folder the legs write their typed reports to, which a red leg's paths are read from. */
  readonly reports?: string
}

/** The legs that run one after another, in this order; the others run at once before them. */
export const INSTALL = "install"
export const SERIAL: ReadonlyArray<string> = ["tests", "accept", INSTALL, "scenarios"]

/** The reports each leg writes in the folder `Tools.reports`. */
export const REPORTS = { tests: ["tests-0.xml", "tests-1.xml"], deep: ["deep-tests.xml", "deep-laws.xml"], accept: "accept.json", owed: "owed.json", scenarios: "scenarios" } as const

/** A file that says what a project is compiled with. */
export const MANIFEST = /(?:^|\/)(?:package\.json|tsconfig\.json|bun\.lock)$/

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
    onNonEmpty: (files) => ({ name: "lint", argv: [tools.oxlint, "--quiet", ...files.map((file) => `./${file}`)], note: `${files.length} changed files`, reads: files }),
  })
  const debt = Arr.match([...sources, ...changed.filter((file) => file === "effect-debt.json")], {
    onEmpty: () => skipped("debt", "no changed source"),
    onNonEmpty: () => ({ name: "debt", argv: [tools.bun, "scripts/effect-debt.ts", "--check", "--since", base], note: "changed files", reads: changed.filter((file) => code.includes(file) || file === "effect-debt.json") }),
  })
  const inInstall = changed.filter((file) => installed(repo, file))
  const reported = (flag: string, name: string) => Option.toArray(Option.fromUndefinedOr(tools.reports)).flatMap((dir) => [flag, `${dir}/${name}`.replace(/\/$/, "")])
  const types = Arr.match(projects, {
    onEmpty: () => skipped("types", "no changed code"),
    onNonEmpty: (some) => ({ name: "types", argv: [...tools.typecheck(some), "--no-pretty"], note: `${some.length} projects`, reads: changed.filter((file) => code.includes(file) || MANIFEST.test(file)) }),
  })
  // Code outside the packages (scenarios/, tests/) is still what tests import: `--changed` finds them.
  const run = Arr.match([...own, ...code, ...tests], {
    onEmpty: () => skipped("tests", "no changed package or code"),
    onNonEmpty: () => ({ name: "tests", argv: [tools.bun, "scripts/gate.ts", ...reported("--reports", ""), "--tests", base, ...tests], note: `--changed=${base} + ${tests.length} affected` }),
  })
  const accepts = owedAccepts(repo, changed)
  const accept = Arr.match([...accepts, ...inInstall], {
    onEmpty: () => [],
    onNonEmpty: () => [{ name: "accept", argv: [tools.bun, "scripts/accept.ts", "--land", base, ...reported("--json", REPORTS.accept)], note: `the change reaches ${[accepts.join(" "), "no acceptance test by import"].find(Boolean)}` }],
  })
  const scenarios = [tools.bun, "scenarios/run.ts", "--fork", tools.fork ?? "OPENCODE_DEV-is-not-set"]
  const pair = Arr.match(inInstall, {
    onEmpty: () => [],
    onNonEmpty: (reads) => [
      { name: INSTALL, argv: [...scenarios, "--prewarm"], note: "the release build and its plugin tree, made as the update makes them", reads },
      { name: "scenarios", argv: [...scenarios, "--changed", `${base}..HEAD`, ...reported("--run", REPORTS.scenarios)], note: "the kept scenarios the change reaches, on that pair", reads, needs: INSTALL },
    ],
  })
  return [lint, debt, types, run, ...accept, ...pair]
}
