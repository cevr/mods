// `bun run gate`: the full check, by hand, before a change is pushed.
//
// It links the fork's modules (scripts/link-fork.ts), runs lint (oxlint over the whole workspace), the Effect debt
// ratchet (`scripts/effect-debt.ts --check`), the timed-wait ratchet (`scripts/no-wait.ts --check`), the typecheck of every project and every TLA+ spec (scripts/spec.ts) at once, then every test outside
// tests/ (`bun test` over the test roots; the acceptance tests in tests/ are `bun run accept`), then the repo laws.
// No leg sees ANTHROPIC_BASE_URL, so no test asks a model.
//
// `--merge <base>` is the check of a merge queue's one run (`rift.mergeCheck`, mods/orchestrate/MergeQueue.tla): what it
// passes is installable as it stands, and nothing verifies after it. The link, then the legs scripts/merge-check.ts names
// over the paths changed since <base>: lint, debt and typecheck of what changed, the TLA+ specs it affects (5 s in all), the timed-wait ratchet,
// the tests the change affects (`--tests`), then every other test outside tests/ and every law (`--deep`, its failed files
// kept by commit in GATE_HEALTH_DIR), the acceptance the change reaches and every acceptance file still owed, and, when
// an installed file changed, the install rehearsal and the kept scenarios on the built pair. Last, the units' own laws,
// which the runner names in RIFT_LAND_LINES. Each is one line of the result in RIFT_LAND_RESULT (scripts/merge-run-lines.ts),
// a red one with the changed paths it reads (`blame`), by which the runner finds the unit it is laid to.
//
// The selection rule of the affected tests, which run first: a test runs when the change touches a file it reads. It reads what it imports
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
//        bun scripts/gate.ts [--reports <dir>] --tests <base> [test file …]  (`bun test --changed=<base>` over the roots, then the files)
//        bun scripts/gate.ts --laws   (the repo laws)
//        bun scripts/gate.ts --deep [--reports <dir>]   (every test outside tests/, less those `--tests` reported in <dir>, then the laws)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { $ } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { decodeDeepReport } from "./accept-ledger.ts"
import { hostLocks, ledgerLayer, scriptReceipt } from "../mods/work/process/landing.ts"
import bunfig from "../bunfig.toml"
import { affected, baseNote, decodeHealth, drivenBy, encodeHealth, failedFiles, INSTALL, installed, landRuns, MANIFEST, mergeLegs, readBy, reportedFiles, REPORTS, ROOTS, SERIAL, type LegSpec, type Repo } from "./merge-check.ts"
import { clearResult, lawLegs, LINES_ENV, printedLines, type Ran, RESULT_ENV, unitLaws, writeResult } from "./merge-run-lines.ts"
import * as Reach from "./reach.ts"
import { acceptReach, testReadInputs } from "./read-inputs.ts"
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

/**
 * The spec leg's budget, ms, for every spec it checks together (scripts/spec.ts `--budget`). It is wall time, so the leg
 * runs alone, first of those that run one after another: beside the typecheck it would time the typecheck too.
 */
const SPEC_BUDGET_MS = 5_000

/** The gamut fixture: the one ignored path that is not a law. */
export const FIXTURE = "testbeds/gamut/fixture/**"

/** The law files, from the repository's root. */
export const LAWS: ReadonlyArray<string> = bunfig.test.pathIgnorePatterns.filter((pattern: string) => pattern !== FIXTURE)

/** The environment every leg runs in: without ANTHROPIC_BASE_URL, and without the run's own files, which a test that runs a merge check would write over. */
const legEnv = () => {
  const env = { ...ENV }
  for (const name of ["ANTHROPIC_BASE_URL", LINES_ENV, RESULT_ENV]) delete env[name]
  return env
}

/** Runs `argv` in ROOT with this process's output; answers its exit code. */
const inherit = (argv: ReadonlyArray<string>) => Bun.spawnSync([...argv], { cwd: ROOT, env: legEnv(), stdout: "inherit", stderr: "inherit" }).exitCode

/** A leg as it ended. */
export interface Leg extends LegSpec {
  readonly ok: boolean
  readonly exit: number
  readonly output: string
  readonly seconds: number
}

export type Runner = (leg: LegSpec) => Leg | Promise<Leg>

/** Runs a leg in ROOT, capturing its output. */
const run: Runner = (leg) => {
  const from = now()
  const child = Bun.spawn([...leg.argv], { cwd: ROOT, env: legEnv(), stdout: "pipe", stderr: "pipe" })
  return Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(([out, err, code]) => ({
    ...leg,
    ok: code === 0,
    exit: code,
    output: `${out}${err}`,
    seconds: (now() - from) / 1000,
  }))
}

/** `--dry-run`'s runner: it prints the leg (`step <name>: <command>`) and answers it passed. */
const printed: Runner = (leg) => {
  say(`step ${leg.name}: ${leg.argv.join(" ")}`)
  return { ...leg, ok: true, exit: 0, output: "", seconds: 0 }
}

const mark = (leg: Leg) => ["✗", "✓"][Number(leg.ok)]
const noted = (leg: Leg) => [` (${leg.note})`, ""][Number(leg.note === "")]

/** Prints the failed legs' output and the summary line; answers the exit code. */
const summary = (name: string, started: number, legs: ReadonlyArray<Leg>): number => {
  for (const leg of legs.filter((each) => !each.ok)) warn(`\n── ${leg.name} failed ──\n${leg.output.trimEnd()}\n`)
  const ok = legs.every((leg) => leg.ok)
  say(`${legs.map((leg) => `${mark(leg)} ${leg.name} ${leg.seconds.toFixed(2)}s${noted(leg)}`).join("  ·  ")}\n${name} ${ok ? "green" : "red"} in ${elapsed(started)}`)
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

/** The link, the calibration alone, then the checks at once, then the other legs one after another, less those whose `needs` is red; answers each leg run. */
export const linked = async (runner: Runner, checks: ReadonlyArray<LegSpec>, tests: ReadonlyArray<LegSpec>): Promise<ReadonlyArray<Leg>> => {
  const link = await runner({ name: "link", argv: [bun, "scripts/link-fork.ts"], note: "" })
  if (!link.ok) return [link]
  const legs: Array<Leg> = []
  for (const batch of [[CALIBRATION_LEG], checks]) legs.push(...(await Promise.all(batch.map(runner))).map(handOff))
  for (const leg of tests) {
    if (legs.some((ran) => ran.name === leg.needs && !ran.ok)) say(`not run: ${leg.name} (${leg.needs} is red)`)
    else legs.push(await runner(leg))
  }
  return [link, ...legs]
}

/** The full gate's legs. */
const gate = (started = now()) =>
  linked(
    run,
    [
      { name: "lint", argv: [oxlint, "--quiet"], note: "" },
      { name: "debt", argv: [bun, "scripts/effect-debt.ts", "--check"], note: "" },
      { name: "waits", argv: [bun, "scripts/no-wait.ts", "--check"], note: "timed waits in scenarios/ and tests/" },
      { name: "types", argv: [...checkCommand(), "--no-pretty"], note: `${projects().length + 1} projects` },
    ],
    [
      { name: "specs", argv: [bun, "scripts/spec.ts", "--all", "--budget", String(SPEC_BUDGET_MS)], note: "every TLA+ spec" },
      { name: "tests", argv: [bun, "test", "--parallel=4", "--timeout", "300000", ...ROOTS], note: "every test outside tests/" },
      { name: "laws", argv: [bun, "scripts/gate.ts", "--laws"], note: `${LAWS.length} laws` },
    ],
  ).then((legs) => summary("gate", started, legs))

/** The laws' run: the ignore list narrowed to the fixture, so the laws themselves load. */
const laws = (report: ReadonlyArray<string> = []) =>
  inherit([bun, "test", "--parallel=4", "--timeout", "300000", ...report, `--path-ignore-patterns=${FIXTURE}`, ...LAWS.map((file) => `./${file}`)])

/** Where the deep runs' outcomes are kept, one file per commit (GATE_HEALTH_DIR, else the user's state folder). */
const healthDir = () => ENV.GATE_HEALTH_DIR || path.join(ENV.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "opencode-gate/health")
const healthFile = (commit: string) => path.join(healthDir(), `${commit}.json`)

/** The flags that make `bun test` write a junit report at `file`. */
const junit = (file: string) => ["--reporter=junit", `--reporter-outfile=${file}`]
/** The files' text, one after another; a missing one is empty. */
const textOf = (dir: string, names: ReadonlyArray<string>) => names.flatMap((name) => Arr.filter([path.join(dir, name)], (file) => existsSync(file)).map((file) => readFileSync(file, "utf8"))).join("\n")

/**
 * Every test outside tests/, then the laws; non-zero when either fails. With `given` (a merge check's reports folder)
 * the test files its `--tests` leg reported are not run again, and the reports are left there. The outcome at HEAD (the
 * failed files, from Bun's junit reports) is kept for the next merge check, whose base it is.
 */
const deep = (given: Option.Option<string>) => testFiles().then((listed) => {
  const reports = Option.getOrElse(given, () => mkdtempSync(path.join(tmpdir(), "gate-deep-")))
  const before = textOf(reports, REPORTS.tests)
  const ran = new Set(reportedFiles(before))
  const left = listed.flatMap((file) => Arr.filter([`./${file}`], (named) => !ran.has(file) && ROOTS.some((root) => named.startsWith(`${root}/`))))
  const rest = Arr.match([...ran], { onEmpty: () => ROOTS, onNonEmpty: () => left })
  const [forTests, forLaws] = REPORTS.deep.map((name) => junit(path.join(reports, name)))
  const tested = Arr.match(rest, { onEmpty: () => 0, onNonEmpty: (some) => inherit([bun, "test", "--parallel=4", "--timeout", "300000", ...forTests!, ...some]) })
  const code = Math.max(tested, laws(forLaws))
  const named = failedFiles(`${before}\n${textOf(reports, REPORTS.deep)}`)
  if (Option.isNone(given)) rmSync(reports, { recursive: true, force: true })
  // A red run whose report names no file (a worker that died) is still red.
  const failed = [named, [`(deep run exited ${code}, no failing file named)`]][Number(code !== 0 && named.length === 0)]!
  return $`git rev-parse HEAD`.cwd(ROOT).quiet().text().then((out) => {
    const commit = out.trim()
    mkdirSync(healthDir(), { recursive: true })
    writeFileSync(healthFile(commit), `${encodeHealth({ commit, failed })}\n`)
    return code
  })
})

/** The latest deep run's outcome at `base` or one of its last 200 ancestors, with how many commits back it is. */
const baseHealth = (base: string) =>
  $`git rev-list --max-count=200 ${base} --`.cwd(ROOT).quiet().nothrow().text().then((out) => {
    const commits = out.split("\n").filter(Boolean)
    const behind = commits.findIndex((commit) => existsSync(healthFile(commit)))
    return Option.flatMap(Option.liftPredicate(behind, (index) => index >= 0), (index) =>
      Option.map(decodeHealth(readFileSync(healthFile(String(commits[index])), "utf8").trim()), (health) => ({ health, behind: index })),
    )
  })

/** The merge check's tests: both runs, one after the other, each reported in `reports` when given; non-zero when either fails. */
const tests = (base: string, files: ReadonlyArray<string>, reports: Option.Option<string>) =>
  Math.max(0, ...landRuns(bun, base, files).map(([program = bun, word = "test", ...flags], at) => inherit([program, word, ...Option.match(reports, { onNone: () => [], onSome: (dir) => junit(path.join(dir, REPORTS.tests[at]!)) }), ...flags])))

const isTest = (file: string) => /\.test\.tsx?$/.test(file) && !file.startsWith("tests/") && !file.startsWith("testbeds/gamut/fixture/")

/** The test files past tests/, the laws and the fixture. */
const testFiles = () => {
  const lawSet = new Set(LAWS)
  return $`git ls-files -co --exclude-standard`.cwd(ROOT).quiet().text().then((out) => out.split("\n").filter((file) => isTest(file) && !lawSet.has(file) && existsSync(path.join(ROOT, file))))
}

/** The repository as the merge check reads it: its packages, its test files past tests/ and the laws, their `@reads`. */
export const repoOf = () =>
  Effect.runPromise(packagesOf(ROOT).pipe(Effect.provide(BunServices.layer))).then((packages) =>
    testFiles().then((listed) => Reach.load().then((workspace): Repo => {
    const lawSet = new Set(LAWS)
    const reads = new Map(listed.map((file) => [file, readsOf(readFileSync(path.join(ROOT, file), "utf8"))]))
    // What each acceptance test's imports reach, as `--changed` reads the other tests' (scripts/reach.ts).
    const known = new Set(workspace.files)
    // What each test loads, file by file (scripts/reach.ts `loadReach`), shared across the tests and read once each.
    const memo = new Map<string, ReadonlyArray<string>>()
    const driven = new Map<string, ReadonlyArray<string>>()
    const loaded = new Map<string, ReadonlySet<string>>()
    const loads = (file: string) => Option.getOrElse(Option.fromUndefinedOr(loaded.get(file)), () => {
      const reached = Reach.loadReach(workspace, file, memo, known)
      loaded.set(file, reached)
      return reached
    })
    return {
      packages,
      tests: listed,
      // A law is in no selection, but a red one is laid to what it reads.
      reads: (file) => Option.getOrElse(Option.fromUndefinedOr(reads.get(file)), () => Arr.filter([file], () => lawSet.has(file)).flatMap((law) => readsOf(readFileSync(path.join(ROOT, law), "utf8")))),
      loads,
      accepts: Reach.acceptanceTests(workspace),
      reaches: (accept) => Reach.importReach(workspace, accept, known),
      drives: (accept, file) => testReadInputs(workspace, accept).has(file) || acceptReach(workspace, accept, driven).has(file),
      stages: Reach.importReach(workspace, "scripts/daily.ts", known),
    }
  })))

/** The paths changed since `base`, both sides of a rename. */
const changesSince = (base: string) =>
  $`git diff --name-only --no-renames ${base} HEAD --`.cwd(ROOT).quiet().text().then((out) => out.split("\n").filter(Boolean))

/** oxlint's own report, as far as the blame reads it. */
const Linted = Schema.fromJsonString(Schema.Struct({ diagnostics: Schema.Array(Schema.Struct({ filename: Schema.String })) }))
const Verdicts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean))
/** A compiler error's line, its file first: the compiler has no other report. */
const COMPILED = /^(\S[^\n(]*\.tsx?)\(\d+,\d+\): error /gm

/** The paths of `changed` a kept scenario of `names` reads: what it covers or imports, and the whole install for one every run picks. */
const scenarioReads = Effect.fn("Gate.scenarioReads")(function* (repo: Repo, changed: ReadonlyArray<string>, names: ReadonlyArray<string>) {
  const { KEPT } = yield* Effect.promise(() => import("../scenarios/kept/index.ts"))
  const { scenarioFiles } = yield* Effect.promise(() => import("../scenarios/runner/impact.ts"))
  const { pick } = yield* Effect.promise(() => import("../scenarios/runner/scenario.ts"))
  const failed = KEPT.filter((each) => names.includes(each.name))
  const reaches = yield* scenarioFiles(names)
  const covered = failed.map((each) => ({ ...each, always: false }))
  const whole = failed.some((each) => each.always)
  return changed.filter((file) => (whole && installed(repo, file)) || pick(covered, [], Option.some([file]), reaches).length > 0)
})

/** The paths of `changed` that a TLA+ spec reads: its own files, its package's, or what its `@reads` name. */
const specReads = Effect.fn("Gate.specReads")(function* (repo: Repo, changed: ReadonlyArray<string>) {
  const { affectedSpecs, specsOf } = yield* Effect.promise(() => import("./spec.ts"))
  const { files } = yield* Effect.promise(() => Reach.load())
  const fs = yield* FileSystem.FileSystem
  const specs = specsOf(files)
  const texts = new Map(yield* Effect.forEach(specs, (spec) => Effect.map(fs.readFileString(path.join(ROOT, spec.tla)), (text) => [spec.tla, text] as const)))
  return changed.filter((file) => affectedSpecs(specs, [file], repo.packages, (spec) => texts.get(spec.tla) ?? "").length > 0)
})

/**
 * The changed paths a red leg reads, from what it reported in `reports`: a test leg's are those its failed files read,
 * lint's the files with a finding, the types' what the files with an error load, the scenarios' what the failed ones
 * cover. A test leg that names no failed file, or one that reads no changed path, names none: it is nobody's.
 * Any other leg that names nothing finer is laid to all it reads, and a unit's law to no path: it is its unit's.
 */
export const blame = Effect.fn("Gate.blame")(function* (leg: Leg, changed: ReadonlyArray<string>, repo: Repo, reports: string) {
  const fs = yield* FileSystem.FileSystem
  const text = (name: string) => fs.readFileString(path.join(reports, name)).pipe(Effect.orElseSucceed(() => ""))
  const among = (paths: ReadonlyArray<string>) => changed.filter((file) => paths.includes(file))
  const all = leg.reads ?? []
  const orAll = (paths: ReadonlyArray<string>) => Arr.match(among(paths), { onEmpty: () => all, onNonEmpty: (some) => some })
  const reads = (test: string) => Option.match(Arr.findFirst(repo.accepts, (accept) => accept === test), { onNone: () => readBy(repo, changed, test), onSome: (accept) => drivenBy(repo, changed, accept) })
  const tested = (names: ReadonlyArray<string>) => Effect.map(Effect.forEach(names, text), (xmls) => among(failedFiles(xmls.join("\n")).flatMap(reads)))
  const accepted = (name: string) =>
    Effect.map(text(name), (json) => among(Option.toArray(decodeDeepReport(json)).flatMap((report) => report.files.filter((file) => file.status === "failed").flatMap((file) => reads(file.file)))))
  const named = {
    lint: () =>
      Effect.map(Effect.promise(() => $`${[...leg.argv]} --format json`.cwd(ROOT).quiet().nothrow().text()), (json) =>
        orAll(Option.toArray(Schema.decodeUnknownOption(Linted)(json)).flatMap((read) => read.diagnostics.map((each) => path.relative(ROOT, path.resolve(ROOT, each.filename))))),
      ),
    types: () =>
      Effect.sync(() => {
        const errors = [...new Set([...Bun.stripANSI(leg.output).matchAll(COMPILED)].map((match) => path.relative(ROOT, path.resolve(ROOT, String(match[1])))))]
        const loaded = changed.filter((file) => errors.some((error) => error === file || repo.loads(error).has(file)))
        return Arr.match(loaded, { onEmpty: () => all, onNonEmpty: (some) => among([...some, ...all.filter((file) => MANIFEST.test(file))]) })
      }),
    specs: () => specReads(repo, changed),
    tests: () => tested(REPORTS.tests),
    deep: () => tested(REPORTS.deep),
    accept: () => accepted(REPORTS.accept),
    owed: () => accepted(REPORTS.owed),
    scenarios: () =>
      Effect.flatMap(text(`${REPORTS.scenarios}/verdicts.json`), (json) => {
        const failed = Option.toArray(Schema.decodeUnknownOption(Verdicts)(json)).flatMap((verdicts) => Object.keys(verdicts).filter((name) => !verdicts[name]))
        return Effect.map(scenarioReads(repo, changed, failed), orAll)
      }),
  }
  return yield* Option.match(Arr.findFirst(Object.entries(named), ([name]) => name === leg.name), { onNone: () => Effect.succeed(all), onSome: ([, read]) => read() })
})

/** The lines of the legs a run ran: each red one with the changed paths it is laid to. */
export const ranLines = (legs: ReadonlyArray<Leg>, changed: ReadonlyArray<string>, repo: Repo, reports: string) =>
  Effect.forEach(legs, (leg) =>
    Effect.map(Effect.when(blame(leg, changed, repo, reports), Effect.succeed(!leg.ok)), (paths): Ran => ({
      name: leg.name,
      exit: leg.exit,
      seconds: leg.seconds,
      units: leg.units ?? [],
      paths: Option.getOrElse(paths, () => []),
      output: leg.output,
    })),
  )

/** The merge check's legs, in the order they run: the checks that run at once, then the others one after another. */
export const mergePlan = (base: string, legs: ReadonlyArray<LegSpec>, changed: ReadonlyArray<string>, unitLegs: ReadonlyArray<LegSpec>, reports: Option.Option<string>) => {
  const reported = (flag: string, name: string) => Option.match(reports, { onNone: () => [], onSome: (dir) => [flag, path.join(dir, name)] })
  // The TLA+ specs the change affects (scripts/spec.ts): exhaustive, in the same budget as a law.
  const specs = { name: "specs", argv: [bun, "scripts/spec.ts", "--changed", `${base}..HEAD`, "--budget", String(SPEC_BUDGET_MS)], note: "the specs the change affects" }
  // The timed-wait ratchet (scripts/no-wait.ts): whole-repo, a count per file against its budget, under a second.
  const waits = { name: "waits", argv: [bun, "scripts/no-wait.ts", "--check"], note: "timed waits in scenarios/ and tests/", reads: changed.filter((file) => /^(?:scenarios|tests)\/|^scripts\/no-wait\./.test(file)) }
  const deepLeg = { name: "deep", argv: [bun, "scripts/gate.ts", "--deep", ...reported("--reports", "")], note: "every other test outside tests/, and the laws" }
  // Every due acceptance file, those that bound a time too: no later run takes what this one leaves.
  const owed = { name: "owed", argv: [bun, "scripts/accept.ts", "--owed", "--settled", "--strict", ...reported("--json", REPORTS.owed)], note: "every acceptance file still due" }
  const serial = SERIAL.map((name) => legs.filter((leg) => leg.name === name))
  const [selected = [], accept = [], ...pair] = serial
  return { checks: [...legs.filter((leg) => !SERIAL.includes(leg.name)), waits], serial: [specs, ...selected, deepLeg, ...accept, owed, ...pair.flat(), ...unitLegs] }
}

/** A merge queue's check of HEAD over `base`; `dry` prints each step, runs nothing and writes no result. */
const mergeCheck = Effect.fn("Gate.mergeCheck")(function* (base: string, dry: boolean) {
  const fs = yield* FileSystem.FileSystem
  const started = now()
  const result = Option.filter(Option.fromUndefinedOr(ENV[RESULT_ENV]), () => !dry)
  yield* Effect.forEach(Option.toArray(result), clearResult, { discard: true })
  const ofUnits = yield* unitLaws(Option.fromUndefinedOr(ENV[LINES_ENV]))
  const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(ROOT).quiet().text())).trim()
  const changed = yield* Effect.promise(() => changesSince(base))
  const health = yield* Effect.promise(() => baseHealth(base))
  const repo = yield* Effect.promise(repoOf)
  // Short, under the temp dir: a scenario's servers put sockets under it.
  const reports = yield* fs.makeTempDirectoryScoped({ prefix: "merge-" })
  const shown = Option.liftPredicate(reports, () => !dry)
  const legs = mergeLegs(base, changed, repo, {
    bun,
    oxlint,
    typecheck: checkCommand,
    projects: [".", ...projects()],
    exists: (file) => existsSync(path.join(ROOT, file)),
    ...Option.match(Option.fromUndefinedOr(ENV.OPENCODE_DEV), { onNone: () => ({}), onSome: (fork) => ({ fork }) }),
    ...Option.match(shown, { onNone: () => ({}), onSome: (dir) => ({ reports: dir }) }),
  })
  // The base's own reds on the selection, from the deep run at it: a red the change did not make is the base's.
  const said = baseNote(base, health, affected(repo, changed))
  say(said)
  const noted = legs.map((leg) => ({ ...leg, note: [leg.note, ...Arr.filter([said], () => leg.name === "tests")].join("; ") }))
  const rehearsed = Option.liftPredicate(INSTALL, (name) => legs.some((leg) => leg.name === name))
  const plan = mergePlan(base, noted, changed, lawLegs(ofUnits, rehearsed), shown)
  const ran = yield* Effect.promise(() => linked([run, printed][Number(dry)]!, plan.checks, plan.serial))
  const lines = yield* ranLines(ran, changed, repo, reports)
  const code = summary("merge check", started, ran)
  if (dry) return code
  for (const line of printedLines(lines)) say(line)
  yield* Effect.forEach(Option.toArray(result), (file) => writeResult(file, head, lines), { discard: true })
  return code
}, Effect.scoped)

/** The full gate: by hand, its `round` receipt written; under a land (RIFT_LAND_CHECK set), the land writes its own. */
const fullGate = () =>
  Option.match(Option.fromUndefinedOr(ENV.RIFT_LAND_CHECK), {
    onSome: () => gate(),
    onNone: () => scriptReceipt(ROOT, "round", "bun run gate", () => gate(), (code) => code, { callsLayer: ledgerLayer(ENV).pipe(Layer.provide(BunServices.layer)) }),
  })

/** The word after `flag`, else the default. */
const after = (flag: string, fallback: string) => [ARGV[ARGV.indexOf(flag) + 1], fallback].find(Boolean)!

/** The merge check's reports folder, when the caller is one. */
const reportsGiven = () => Option.filter(Option.fromUndefinedOr(ARGV[ARGV.indexOf("--reports") + 1]), () => ARGV.includes("--reports"))

const main = () => {
  if (ARGV.includes("--laws")) return laws()
  if (ARGV.includes("--deep")) return deep(reportsGiven())
  if (ARGV.includes("--tests")) return tests(after("--tests", "HEAD"), ARGV.slice(ARGV.indexOf("--tests") + 2), reportsGiven())
  if (ARGV.includes("--merge")) return Effect.runPromise(mergeCheck(after("--merge", "HEAD"), ARGV.includes("--dry-run")).pipe(Effect.provide(BunServices.layer)))
  return hostLocks(ENV).gate(ROOT)(fullGate)
}

if (import.meta.main) process.exit(await main())
