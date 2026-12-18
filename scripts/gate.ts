// `bun run gate`: the full check, by hand, before a change is pushed.
//
// It links the fork's modules (scripts/link-fork.ts), runs lint (oxlint over the whole workspace), the Effect debt
// ratchet (`scripts/effect-debt.ts --check`), the timed-wait ratchet (`scripts/no-wait.ts --check`), the typecheck of every project and every TLA+ spec (scripts/spec.ts) at once, then every test outside
// tests/ (`bun test` over the test roots; the acceptance tests in tests/ are `bun run accept`), then the repo laws.
// No leg sees ANTHROPIC_BASE_URL, so no test asks a model.
//
// `--merge <base>` is a land's merge check (`rift.mergeCheck`): the link, then the legs scripts/merge-check.ts names
// over the paths changed since <base>: lint, debt and typecheck of what changed, the TLA+ specs it affects (5 s in all), the timed-wait ratchet,
// and only the tests the change affects (`--tests`). No repo law runs there. After the land, scripts/post-land.ts runs `--deep`: every test outside
// tests/ and every law, where a red is reported, not a block, and its failed files are kept by commit (GATE_HEALTH_DIR).
//
// The merge check's selection rule: a test runs when the change touches a file it reads. It reads what it imports
// (`bun test --changed=<base>` follows those, and scripts/reach.ts `loadReach` too, through @dotfiles/* exports), what
// it loads by path (a file its code names, and the entries of each plugin folder it names, as the simulated TUI loads
// `cmd/prime`), what its `@reads` globs name, and, by the package rule (`packageAffected`), every file of a package its
// package.json names. A `@reads all` test reads anything, so it is in every merge check's set, a document's change
// included. The set only widens: what the package rule selects stays in it. The merge check names the base's reds
// on that set from the deep run kept at the base (or the latest before it), and says when none is kept: main never
// stays red behind green land gates unseen.
//
// The repo laws are tests about the repository or about other tests: bunfig.toml's pathIgnorePatterns past the gamut
// fixture, so a plain `bun test` never runs them. `--laws` runs them.
//
// One full gate runs on a host at a time: it holds the host's checks lock (mods/work/process/flock.ts's `gateTurn`).
// A gate run by hand writes a `round` receipt (mods/work/receipt.ts) a land takes instead of running it again.
//
// Usage: bun scripts/gate.ts
//        bun scripts/gate.ts --merge <base> [--dry-run]   (--dry-run prints each step it would start, runs nothing)
//        bun scripts/gate.ts --tests <base> [test file …]  (`bun test --changed=<base>` over the roots, then the files)
//        bun scripts/gate.ts --laws   (the repo laws)
//        bun scripts/gate.ts --deep   (every test outside tests/, then the laws)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { $ } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Layer, Option } from "effect"
import { hostLocks, ledgerLayer, scriptReceipt } from "../mods/work/process/landing.ts"
import bunfig from "../bunfig.toml"
import { affected, baseNote, decodeHealth, encodeHealth, failedFiles, landRuns, mergeLegs, ROOTS, type LegSpec, type Repo } from "./merge-check.ts"
import * as Reach from "./reach.ts"
import { readsOf } from "./read-declarations.ts"
import { ENV as CALIBRATION } from "../sim/calibration.ts"
import { checkCommand, projects, root as ROOT } from "./typecheck.ts"
import { packagesOf } from "./workspace-packages.ts"

const ENV = process.env
const ARGV = process.argv.slice(2)
const bun = process.execPath
const oxlint = path.join(ROOT, "node_modules/.bin/oxlint")
const now = () => performance.now()
const say = console.log
const warn = (text: string) => process.stderr.write(text)
const elapsed = (from: number) => `${((now() - from) / 1000).toFixed(2)}s`

/** The spec stage's budget, ms, for every spec it checks together (scripts/spec.ts `--budget`). */
const SPEC_BUDGET_MS = 5_000

/** The gamut fixture: the one ignored path that is not a law. */
export const FIXTURE = "testbeds/gamut/fixture/**"

/** The law files, from the repository's root. */
export const LAWS: ReadonlyArray<string> = bunfig.test.pathIgnorePatterns.filter((pattern: string) => pattern !== FIXTURE)

/** The environment every leg runs in: without ANTHROPIC_BASE_URL. */
const legEnv = () => {
  const env = { ...ENV }
  delete env.ANTHROPIC_BASE_URL
  return env
}

/** Runs `argv` in ROOT with this process's output; answers its exit code. */
const inherit = (argv: ReadonlyArray<string>) => Bun.spawnSync([...argv], { cwd: ROOT, env: legEnv(), stdout: "inherit", stderr: "inherit" }).exitCode

interface Leg {
  readonly name: string
  readonly ok: boolean
  readonly output: string
  readonly time: string
  readonly note: string
}

type Runner = (leg: LegSpec) => Leg | Promise<Leg>

/** Runs a leg in ROOT, capturing its output. */
const run: Runner = (leg) => {
  const from = now()
  const child = Bun.spawn([...leg.argv], { cwd: ROOT, env: legEnv(), stdout: "pipe", stderr: "pipe" })
  return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(([out, err, code]) => ({
    name: leg.name,
    ok: code === 0,
    output: `${out}${err}`,
    time: elapsed(from),
    note: leg.note,
  }))
}

/** `--dry-run`'s runner: it prints the leg (`step <name>: <command>`) and answers it passed. */
const printed: Runner = (leg) => {
  say(`step ${leg.name}: ${leg.argv.join(" ")}`)
  return { name: leg.name, ok: true, output: "", time: "0.00s", note: leg.note }
}

const mark = (leg: Leg) => ["✗", "✓"][Number(leg.ok)]
const noted = (leg: Leg) => [` (${leg.note})`, ""][Number(leg.note === "")]

/** Prints the failed legs' output and the summary line; answers the exit code. */
const summary = (name: string, started: number, legs: ReadonlyArray<Leg>): number => {
  for (const leg of legs.filter((each) => !each.ok)) warn(`\n── ${leg.name} failed ──\n${leg.output.trimEnd()}\n`)
  const ok = legs.every((leg) => leg.ok)
  say(`${legs.map((leg) => `${mark(leg)} ${leg.name} ${leg.time}${noted(leg)}`).join("  ·  ")}\n${name} ${ok ? "green" : "red"} in ${elapsed(started)}`)
  return ok ? 0 : 1
}

/**
 * The simulated files' CPU-budget calibration (sim/calibration.ts): measured once a run, alone, right after the link and
 * before the checks and the tests, so the gate's own load never makes its host busy. A host too slow to judge fails it.
 */
const CALIBRATION_LEG: LegSpec = { name: "calibration", argv: [bun, "sim/calibrate.ts"], note: "the simulated files' CPU budget on this host" }

/** A leg as the next ones see it: the calibration's line printed and its value handed to the tests in `SIM_CPU_CALIBRATION`. */
const handOff = (leg: Leg): Leg => {
  if (leg.name !== CALIBRATION_LEG.name) return leg
  const lines = leg.output.split("\n")
  for (const line of lines.slice(0, 1)) say(line)
  for (const line of lines.filter((each) => each.startsWith(`${CALIBRATION}=`))) ENV[CALIBRATION] = line.slice(CALIBRATION.length + 1)
  return leg
}

/** The link, the calibration alone, then the checks at once, then the test legs one after another; answers the exit code. */
const linked = async (name: string, runner: Runner, checks: ReadonlyArray<LegSpec>, tests: ReadonlyArray<LegSpec>): Promise<number> => {
  const started = now()
  const link = await runner({ name: "link", argv: [bun, "scripts/link-fork.ts"], note: "" })
  if (!link.ok) return summary(name, started, [link])
  const legs: Array<Leg> = []
  for (const batch of [[CALIBRATION_LEG], checks]) legs.push(...(await Promise.all(batch.map(runner))).map(handOff))
  for (const leg of tests) legs.push(await runner(leg))
  return summary(name, started, legs)
}

/** The full gate's legs. */
const gate = () =>
  linked(
    "gate",
    run,
    [
      { name: "lint", argv: [oxlint, "--quiet"], note: "" },
      { name: "debt", argv: [bun, "scripts/effect-debt.ts", "--check"], note: "" },
      { name: "waits", argv: [bun, "scripts/no-wait.ts", "--check"], note: "timed waits in scenarios/ and tests/" },
      { name: "types", argv: [...checkCommand(), "--no-pretty"], note: `${projects().length + 1} projects` },
      { name: "specs", argv: [bun, "scripts/spec.ts", "--all", "--budget", String(SPEC_BUDGET_MS)], note: "every TLA+ spec" },
    ],
    [
      { name: "tests", argv: [bun, "test", "--parallel=4", "--timeout", "300000", ...ROOTS], note: "every test outside tests/" },
      { name: "laws", argv: [bun, "scripts/gate.ts", "--laws"], note: `${LAWS.length} laws` },
    ],
  )

/** The laws' run: the ignore list narrowed to the fixture, so the laws themselves load. */
const laws = (report: ReadonlyArray<string> = []) =>
  inherit([bun, "test", "--parallel=4", "--timeout", "300000", ...report, `--path-ignore-patterns=${FIXTURE}`, ...LAWS.map((file) => `./${file}`)])

/** Where the deep runs' outcomes are kept, one file per commit (GATE_HEALTH_DIR, else the user's state folder). */
const healthDir = () => ENV.GATE_HEALTH_DIR || path.join(ENV.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "opencode-gate/health")
const healthFile = (commit: string) => path.join(healthDir(), `${commit}.json`)

/**
 * Every test outside tests/, then the laws: what a land leaves to the run after it; non-zero when either fails. Its
 * outcome at HEAD (the failed files, from Bun's junit reports) is kept for the next merge check, whose base it is.
 */
const deep = () => {
  const reports = mkdtempSync(path.join(tmpdir(), "gate-deep-"))
  const junit = (name: string) => ["--reporter=junit", `--reporter-outfile=${path.join(reports, name)}`]
  const code = Math.max(inherit([bun, "test", "--parallel=4", "--timeout", "300000", ...junit("tests.xml"), ...ROOTS]), laws(junit("laws.xml")))
  const read = (name: string) => Option.match(Option.liftPredicate(path.join(reports, name), existsSync), { onNone: () => "", onSome: (file) => readFileSync(file, "utf8") })
  const named = failedFiles(`${read("tests.xml")}\n${read("laws.xml")}`)
  rmSync(reports, { recursive: true, force: true })
  // A red run whose report names no file (a worker that died) is still red.
  const failed = [named, [`(deep run exited ${code}, no failing file named)`]][Number(code !== 0 && named.length === 0)]!
  return $`git rev-parse HEAD`.cwd(ROOT).quiet().text().then((out) => {
    const commit = out.trim()
    mkdirSync(healthDir(), { recursive: true })
    writeFileSync(healthFile(commit), `${encodeHealth({ commit, failed })}\n`)
    return code
  })
}

/** The latest deep run's outcome at `base` or one of its last 200 ancestors, with how many commits back it is. */
const baseHealth = (base: string) =>
  $`git rev-list --max-count=200 ${base} --`.cwd(ROOT).quiet().nothrow().text().then((out) => {
    const commits = out.split("\n").filter(Boolean)
    const behind = commits.findIndex((commit) => existsSync(healthFile(commit)))
    return Option.flatMap(Option.liftPredicate(behind, (index) => index >= 0), (index) =>
      Option.map(decodeHealth(readFileSync(healthFile(String(commits[index])), "utf8").trim()), (health) => ({ health, behind: index })),
    )
  })

/** The merge check's tests: both runs, one after the other; non-zero when either fails. */
const tests = (base: string, files: ReadonlyArray<string>) => Math.max(0, ...landRuns(bun, base, files).map(inherit))

const isTest = (file: string) => /\.test\.tsx?$/.test(file) && !file.startsWith("tests/") && !file.startsWith("testbeds/gamut/fixture/")

/** The repository as the merge check reads it: its packages, its test files past tests/ and the laws, their `@reads`. */
export const repoOf = () =>
  Effect.runPromise(packagesOf(ROOT).pipe(Effect.provide(BunServices.layer))).then((packages) =>
    $`git ls-files -co --exclude-standard`.cwd(ROOT).quiet().text().then((out) => Reach.load().then((workspace): Repo => {
    const lawSet = new Set(LAWS)
    const listed = out.split("\n").filter((file) => isTest(file) && !lawSet.has(file) && existsSync(path.join(ROOT, file)))
    const reads = new Map(listed.map((file) => [file, readsOf(readFileSync(path.join(ROOT, file), "utf8"))]))
    // What each acceptance test's imports reach, as `--changed` reads the other tests' (scripts/reach.ts).
    const known = new Set(workspace.files)
    // What each test loads, file by file (scripts/reach.ts `loadReach`), shared across the tests and read once each.
    const memo = new Map<string, ReadonlyArray<string>>()
    const loaded = new Map<string, ReadonlySet<string>>()
    const loads = (file: string) => Option.getOrElse(Option.fromUndefinedOr(loaded.get(file)), () => {
      const reached = Reach.loadReach(workspace, file, memo, known)
      loaded.set(file, reached)
      return reached
    })
    return {
      packages,
      tests: listed,
      reads: (file) => Option.getOrElse(Option.fromUndefinedOr(reads.get(file)), () => []),
      loads,
      accepts: Reach.acceptanceTests(workspace),
      reaches: (accept) => Reach.importReach(workspace, accept, known),
    }
  })))

/** The paths changed since `base`, both sides of a rename. */
const changesSince = (base: string) =>
  $`git diff --name-only --no-renames ${base} HEAD --`.cwd(ROOT).quiet().text().then((out) => out.split("\n").filter(Boolean))

/** A land's merge check: the link, then lint, debt and types at once, then the affected tests. */
const mergeCheck = (base: string, runner: Runner) =>
  changesSince(base).then((changed) =>
    baseHealth(base).then((health) => repoOf().then((repo) => {
      const legs = mergeLegs(base, changed, repo, {
        bun,
        oxlint,
        typecheck: checkCommand,
        projects: [".", ...projects()],
        exists: (file) => existsSync(path.join(ROOT, file)),
      })
      // The TLA+ specs the change affects (scripts/spec.ts): exhaustive, in the same budget as a law.
      const specs = { name: "specs", argv: [bun, "scripts/spec.ts", "--changed", `${base}..HEAD`, "--budget", String(SPEC_BUDGET_MS)], note: "the specs the change affects" }
      // The timed-wait ratchet (scripts/no-wait.ts): whole-repo, a count per file against its budget, under a second.
      const waits = { name: "waits", argv: [bun, "scripts/no-wait.ts", "--check"], note: "timed waits in scenarios/ and tests/" }
      // The base's own reds on the selection, from the deep run after its land: a red the change did not make is the base's.
      const said = baseNote(base, health, affected(repo, changed))
      say(said)
      const tests = legs.filter((leg) => leg.name === "tests").map((leg) => ({ ...leg, note: `${leg.note}; ${said}` }))
      return linked("merge check", runner, [...legs.filter((leg) => leg.name !== "tests"), specs, waits], tests)
    })),
  )

/** The full gate: by hand, its `round` receipt written; under a land (RIFT_LAND_CHECK set), the land writes its own. */
const fullGate = () =>
  Option.match(Option.fromUndefinedOr(ENV.RIFT_LAND_CHECK), {
    onSome: gate,
    onNone: () => scriptReceipt(ROOT, "round", "bun run gate", gate, (code) => code, { callsLayer: ledgerLayer(ENV).pipe(Layer.provide(BunServices.layer)) }),
  })

/** The word after `flag`, else the default. */
const after = (flag: string, fallback: string) => [ARGV[ARGV.indexOf(flag) + 1], fallback].find(Boolean)!

const main = () => {
  if (ARGV.includes("--laws")) return laws()
  if (ARGV.includes("--deep")) return deep()
  if (ARGV.includes("--tests")) return tests(after("--tests", "HEAD"), ARGV.slice(ARGV.indexOf("--tests") + 2))
  if (ARGV.includes("--merge")) return mergeCheck(after("--merge", "HEAD"), [run, printed][Number(ARGV.includes("--dry-run"))]!)
  return hostLocks(ENV).gate(ROOT)(fullGate)
}

if (import.meta.main) process.exit(await main())
