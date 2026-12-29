// `bun run accept`: the acceptance tests (tests/*.test.ts), most of which run
// real OpenCode from OPENCODE_DEV on a scripted model, without ANTHROPIC_BASE_URL.
// Each file is its own `bun test` in a process group of its own, so each has
// its own outcome, time and stop. Three runs over one ledger of passes
// (scripts/accept-ledger.ts), keyed on what each file reaches (scripts/reach.ts
// `acceptKey`), kept per host in ACCEPT_LEDGER (default ~/.cache/opencode-accept/passed.json):
//
// - `bun run accept:land [base]` (`accept:affected` is the same): the due land
//   files (a file is due when the ledger holds no pass with its current key
//   younger than 24 h; it is land unless it says `// accept: deep (` or
//   `// accept: one at a time`), those near the change since `base` first
//   (default: where HEAD left origin/main; `A..B` replays a range), each group
//   cheapest first. It ends within 60 s (ACCEPT_BUDGET_MS) of its process's
//   start, the wait behind a yielding deep run included: no file starts after
//   3/4 of it, the files still running at 5/6 are stopped with every process
//   they started, and every due file not run is owed, by name. A land file at
//   or over its 20 s share on a quiet host fails the run.
// - `bun run accept:owed`: every due file, deep ones too, with no deadline. The
//   files that bound a time (`// accept: one at a time`) stay owed, `waits for a
//   settled host`, unless `--settled` is given. A file that fails (not by a
//   leak) runs once more, alone, at the end: a pass then is `passed on its
//   second run`, named. With `--strict` (the line of a merge check, after which nothing verifies) a due file it could
//   not prove (skipped, stopped, held from its second run) fails the run too; one that is off until enabled does not.
// - `bun run accept`: every file, the ledger ignored; passes still recorded.
// - A file that says `// accept: off until <VAR> is set (<why>)` is no run's while <VAR> is empty: owed
//   `off until enabled`, a known state, never run to skip everything and be owed as skipped.
//
// The owed and full runs go in two phases (scripts/accept-plan.ts): a pool as
// wide as the cores the 1-minute load leaves free (or `--parallel=N`), then the
// files marked `// accept: one at a time`, one by one. A pass needs exit 0, no
// failed test, no skip but declared ones, no leaked server and no bun test
// flags. The closing line accounts for every acceptance file: passed, failed,
// owed, or skipped as passed before. Each run's output goes to a log per file
// (ACCEPT_LOGS, default ~/.cache/opencode-accept/logs/<head, 12 hex>/, the newest
// 5 heads kept); `--json <file>` writes the outcome for the post-land step.
//
// Usage: bun scripts/accept.ts [--land [base] | --owed [--settled] [--strict]] [--list] [--parallel=N] [--json <file>] [tests/<name>.test.ts ...] [-- <bun test flags>]
// --list prints the run's due files and its closing line, without the lock;
// named acceptance files narrow the run to them (the others are owed).
//
// One run at a time per machine: an flock on ACCEPT_LOCK (default
// $TMPDIR/opencode-accept.flock, mods/work/process/flock.ts), which ends with its
// holder; the holder's pid, checkout and mode are written beside it. A land run
// behind a deep run (`owed`, `all`) sets a wanted mark (`<lock>.wanted/<pid>`);
// the deep run, which looks every 250 ms, stops what it runs, writes the ledger,
// gives the lock up, and takes it again once it is free and no live mark is set
// (scripts/accept-yield.ts, mods/orchestrate/AcceptLock.tla). The ledger is written only
// under the lock. A run from a checkout older than this lock takes the old
// directory lock ($TMPDIR/opencode-accept.lock) and does not exclude this one.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { $, type Subprocess } from "bun"
import { Array as Arr, Console, Deferred, Effect, Fiber, Option, Stream } from "effect"
import { holdingIfFree } from "../mods/work/process/flock.ts"
import { descendants, listing, type Proc, servers, stop, survivors, table, watch, type Watch } from "./leaks.ts"
import { readyFork } from "./fork.ts"
import * as Swarm from "./accept-plan.ts"
import { heading, isSerial, plan, poolWidth, requestedWidth, scenariosOf } from "./accept-plan.ts"
import * as Accept from "./accept-ledger.ts"
import * as Yield from "./accept-yield.ts"
import { acceptReadKey, acceptReach, testReadInputs } from "./read-inputs.ts"
import { acceptanceTests, acceptSharedKey, fromRepository, load, packageOf, ROOT, selectionPaths, type Workspace } from "./reach.ts"
import { swarmInputs } from "./test-impact.ts"
import { decodeGitPaths, nulFields, parseNameStatus } from "./git-paths.ts"
import { swarmTests } from "./test-population.ts"

const ENV = { ...process.env }
const ARGS = process.argv.slice(2)
const dash = ARGS.indexOf("--")
/** Flags after `--` go to every `bun test`; a run with any records no pass. */
const rest = ARGS.slice(dash + 1).filter(() => dash >= 0)
const own = (dash < 0 && ARGS) || ARGS.slice(0, dash)
const mode: Accept.Mode = ((own.includes("--land") || own.includes("--affected")) && "land") || (own.includes("--owed") && "owed") || "all"
const listOnly = own.includes("--list")
const settledHost = own.includes("--settled")
const strict = own.includes("--strict")
const jsonOut = Option.filter(Option.fromUndefinedOr(own[own.indexOf("--json") + 1]), () => own.includes("--json"))
const window = (mode === "land" && Accept.windowOf(Number(ENV.ACCEPT_BUDGET_MS ?? Accept.BUDGET_MS))) || Accept.OPEN
const LEDGER = ENV.ACCEPT_LEDGER ?? path.join(os.homedir(), ".cache/opencode-accept/passed.json")
const LOCK = ENV.ACCEPT_LOCK ?? path.join(os.tmpdir(), "opencode-accept.flock")
const OWNER = `${LOCK}.owner.json`
const MARKS = `${LOCK}.wanted`
const MARK = path.join(MARKS, String(process.pid))
const LOGS = ENV.ACCEPT_LOGS ?? path.join(os.homedir(), ".cache/opencode-accept/logs")
/** When the daily long swarm last ran to its end on this host. */
const SWARM_STATE = ENV.ACCEPT_SWARM ?? path.join(path.dirname(LEDGER), "swarm.json")
/** The daily long swarm's box (ACCEPT_LONG_SWARM_MS, for the runner's own test). */
const LONG_SWARM_MS = Number(ENV.ACCEPT_LONG_SWARM_MS ?? Swarm.LONG_SWARM_MS)
/** How long past its box a suite's swarm may run before it is stopped (its last seed, a TUI's boot). */
const SWARM_GRACE_MS = 3000
/** How many heads' logs are kept. */
const LOG_HEADS = 5
/** Where each file's junit report goes. */
const REPORTS = path.join(os.tmpdir(), `opencode-accept-${process.pid}`)
const cores = os.availableParallelism()
const load1 = () => Option.getOrElse(Option.fromUndefinedOr(os.loadavg()[0]), () => 0)

/** The wait behind another land run: off this run's clock (that run ends inside its own 60 s). */
let offClock = 0
/** Milliseconds since this process started. */
const sinceStart = () => performance.now()
/** The run's clock: since the process started, less the wait behind another land run. */
const elapsed = () => sinceStart() - offClock
/** The wall clock, for the ledger's times. */
const wallNow = () => Date.now()
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

const say = (...lines: ReadonlyArray<string>) => Effect.when(Console.log(lines.join("\n")), Effect.sync(() => lines.length > 0))

const disk: Accept.Disk = {
  read: (file) => Option.map(Option.liftPredicate(file, existsSync), (found) => readFileSync(found, "utf8")),
  write: (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  },
  rename: renameSync,
}

interface LandInputs {
  readonly files: ReadonlyArray<string>
  readonly text: (file: string) => string
  readonly reached: ReadonlyMap<string, ReadonlySet<string>>
  readonly workspace: Workspace
  readonly suites: ReadonlyArray<string>
  readonly swarmReach: ReturnType<typeof swarmInputs>
}

/** What the whole run shares once its files are chosen. */
interface Run extends LandInputs {
  readonly keys: ReadonlyMap<string, string>
  readonly tiers: ReadonlyMap<string, Accept.Tier>
  readonly candidates: ReadonlyArray<Accept.Candidate>
  readonly named: ReadonlyArray<string>
  readonly selection: Accept.Selection
  /** The ledger as this run has written it. */
  ledger: Accept.Ledger
  readonly timed: Array<Accept.Timed>
  readonly loads: Array<number>
  /** Done when a signal asks the run to stop. */
  readonly signalled: Deferred.Deferred<boolean>
  /** Done when a live wanted mark asks this deep run to give the lock up; a new one per hold. */
  wanted: Deferred.Deferred<boolean>
  /** The checkout's head, and where this head's logs go. */
  readonly head: string
  readonly logs: string
  /** What the swarms of this run found failing: one failed outcome per suite with a failing seed. */
  readonly swarmed: Array<Accept.Outcome>
}

/** A file's `bun test` while it runs. */
interface Running {
  readonly file: string
  readonly child: Subprocess<"ignore", "pipe", "pipe">
  readonly watching: Watch
}

/** The acceptance files: tests/*.test.ts, or ACCEPT_FILES (a glob, for the runner's own test's stand-ins). */
const filesOf = (all: ReadonlyArray<string>) =>
  Option.match(Option.fromUndefinedOr(ENV.ACCEPT_FILES), {
    onNone: () => all,
    onSome: (glob) => globbed(glob),
  })

/** A glob's files, absolute and sorted; none when its folder does not exist. */
const globbed = (glob: string) => {
  const { dir, rest: pattern } = Accept.globRoot(path.resolve(ROOT, glob))
  if (!existsSync(dir)) return []
  return [...new Bun.Glob(pattern).scanSync({ cwd: dir })].map((file) => path.join(dir, file)).sort()
}

/** The simulated suites: every `*.sim.test.ts(x)` the workspace holds, or ACCEPT_SIM_FILES (a glob, for the runner's own test's stand-ins). */
const suitesOf = (workspace: Workspace) =>
  Option.match(Option.fromUndefinedOr(ENV.ACCEPT_SIM_FILES), {
    onNone: () => swarmTests(workspace),
    // Named from opencode/ where they are inside it, as sim/seed.ts's runner names them in what it prints.
    onSome: (glob) => globbed(glob).map((file) => Option.getOrElse(Option.liftPredicate(path.relative(ROOT, file), (each) => !each.startsWith("..")), () => file)),
  })

/** The path facts shared by the live and listed land plans of one snapshot. */
export const analyzeLand = (workspace: Workspace): LandInputs => {
  const files = filesOf(acceptanceTests(workspace))
  const texts = new Map<string, string>()
  const text = (file: string) => {
    const cached = texts.get(file)
    if (cached) return cached
    const content = readFileSync(path.resolve(ROOT, file), "utf8")
    texts.set(file, content)
    return content
  }
  const memo = new Map<string, ReadonlyArray<string>>()
  const reached = new Map(files.map((file) => [file, acceptReach(workspace, file, memo)]))
  return { files, text, reached, workspace, suites: suitesOf(workspace), swarmReach: swarmInputs(workspace) }
}

const prepare = Effect.fn("Accept.prepare")(function* (signalled: Deferred.Deferred<boolean>) {
  const workspace = yield* Effect.promise(load)
  const inputs = analyzeLand(workspace)
  const { files, text, reached } = inputs
  const read = Accept.readLedger(disk, LEDGER)
  if (Option.isSome(read.problem)) yield* Console.error(`accept: ${read.problem.value}`)
  const shared = yield* Effect.promise(() => acceptSharedKey([`accept-ledger:${Accept.KEY_VERSION}`, "bun test --timeout 300000"]))
  const keys = new Map(files.map((file) => [file, acceptReadKey(workspace, file, shared, reached.get(file) ?? [file])]))
  const tiers = new Map(files.map((file) => [file, Accept.tierOf(text(file))]))
  const candidates = files.map((file) => ({ file, tier: tiers.get(file) ?? "land", key: keys.get(file) ?? "", ...Option.match(Accept.offUntil(text(file), ENV), { onNone: () => ({}), onSome: (off) => ({ off }) }) }))
  const named = own.filter((arg) => files.includes(arg))
  const selection = selectFrom(candidates, read.ledger, named, text)
  const head = (yield* git(["rev-parse", "HEAD"])).trim()
  const logs = path.join(LOGS, head.slice(0, 12) || "no-head")
  const wanted = yield* Deferred.make<boolean>()
  const run: Run = { ...inputs, keys, tiers, candidates, named, selection, ledger: read.ledger, timed: [], loads: [load1()], signalled, wanted, head, logs, swarmed: [] }
  return run
})

/** What a run of this mode does with each file under `ledger`; a deep run without `--settled` holds the files that bound a time. */
const selectFrom = (candidates: ReadonlyArray<Accept.Candidate>, ledger: Accept.Ledger, named: ReadonlyArray<string>, text: (file: string) => string) =>
  Accept.holdTiming(Accept.select(mode, candidates, ledger, wallNow(), named), (file) => isSerial(text(file)), mode !== "owed" || settledHost)

/** The affected argv command's plan, passed to live land and printed by `--list`. */
export const affectedCommand = Effect.fn("Accept.affectedCommand")(function* (args: ReadonlyArray<string>, run: LandInputs) {
  const { files, base } = yield* changedSince(args)
  const changed = yield* Effect.promise(() => selectionPaths(run.workspace, base, files))
  const affected = run.files.filter((file) => {
    const inputs = testReadInputs(run.workspace, file)
    const reached = run.reached.get(file) ?? new Set<string>()
    if (changed.some((path) => inputs.has(path) || reached.has(path))) return true
    const text = run.text(file)
    const driven = scenariosOf(text).filter((scenario) => existsSync(path.join(ROOT, scenario))).map(run.text)
    return Accept.isNear([text, ...driven], reached, changed, (each) => Option.fromUndefinedOr(packageOf(each)))
  })
  const suites = Option.match(Option.fromUndefinedOr(ENV.ACCEPT_SIM_FILES), {
    // A stand-in suite is outside the workspace: every one named is reached.
    onSome: () => run.suites,
    onNone: () => Swarm.reachedSuites(run.suites, run.swarmReach, changed),
  })
  return { changed, affected, suites }
})

/** A land run: the due land files, near the change first, under the window. */
const land = Effect.fn("Accept.land")(function* (run: Run) {
  const { changed, affected, suites } = yield* affectedCommand(own, run)
  const affectedSet = new Set(affected)
  const near = new Set(run.selection.run.filter((file) => affectedSet.has(file)))
  const estimate = (file: string) => Accept.estimate(run.ledger, file)
  const order = Accept.landOrder(run.selection.run, near, estimate)
  const width = Accept.landWidth(cores, run.loads[0] ?? 0, requested())
  yield* say(
    `accept: land: ${order.length} due land files (${near.size} near the ${changed.length} files changed), ${width} at a time (${cores} cores, 1-minute load ${(run.loads[0] ?? 0).toFixed(1)}); no start after ${seconds(window.startBy)}, stop at ${seconds(window.stopAt)}`,
  )
  // First the swarm: the simulated suites the change reaches, fresh seeds from the head, for a third of the budget.
  const box = Swarm.swarmBox(window.end)
  if (listOnly) {
    yield* say(`accept: swarm (land): would run ${suites.length} simulated suites the change reaches for ${seconds(box)}, from seed ${Swarm.swarmFirst(run.head, "land")}`)
    yield* say(...suites.map((suite) => `  swarm: ${suite}`))
    // All affected readers before tier, ledger and budget decisions. This is
    // the exact set the live path uses to prioritize runs, including deep debt.
    yield* say(...affected.map((file) => `  affected: ${file}`))
  } else yield* swarm(run, "land", suites, box, width)
  if (!listOnly) return yield* pool(run, order, width)
  const played = Accept.simulate(order, estimate, width, window, elapsed())
  yield* say(...played.ran.map((slot) => `  due: ${slot.file} (would ${(slot.stopped && "be stopped") || "run"}, est ${seconds(estimate(slot.file))})`))
  yield* say(...played.unstarted.map((file) => `  due: ${file} (past the budget, est ${seconds(estimate(file))})`))
  return order.map(listed)
})

const listed = (file: string): Accept.Outcome => ({ file, status: "owed", why: "listed", detail: "" })

/** An owed or full run's files in phases: the pool, then the one-at-a-time files. */
const phases = Effect.fn("Accept.phases")(function* (run: Run, files: ReadonlyArray<string>) {
  const outcomes: Array<Accept.Outcome> = []
  for (const step of plan(files, run.text, poolWidth(cores, run.loads[0] ?? 0, requested()))) {
    yield* say(heading(step, cores, run.loads[0] ?? 0))
    if (listOnly) {
      yield* say(...step.files.map((file) => `  due: ${file}`))
      outcomes.push(...step.files.map(listed))
    } else outcomes.push(...(yield* pool(run, step.files, step.width)))
  }
  return outcomes
})

const requested = () => {
  const width = requestedWidth(own)
  return (width.ok && width.width) || Option.none()
}

/** The base a land run orders by: the argument after --land/--affected, else where HEAD left origin/main. */
const baseOf = (args: ReadonlyArray<string>) => {
  const flag = args.findIndex((arg) => arg === "--land" || arg === "--affected")
  const given = Option.liftPredicate(args[flag + 1] ?? "--", (arg) => !arg.startsWith("--") && !arg.endsWith(".test.ts"))
  return Option.match(given, {
    onSome: Effect.succeed,
    onNone: () => Effect.map(git(["merge-base", "HEAD", "origin/main"]), (base) => base.trim() || "HEAD"),
  })
}

/** A git command's output in ROOT; empty when it fails. */
const git = (args: ReadonlyArray<string>) => Effect.promise(() => $`git ${args}`.cwd(ROOT).quiet().nothrow().text())
const gitPaths = (args: ReadonlyArray<string>) => Effect.promise(() => $`git ${args}`.cwd(ROOT).quiet().arrayBuffer().then(decodeGitPaths))

/** The files changed since the base (committed or not, untracked too), or in the range `A..B`. */
const changedSince = Effect.fn("Accept.changedSince")(function* (args: ReadonlyArray<string>) {
  const base = yield* baseOf(args)
  const diff = yield* gitPaths(["-C", ROOT, "diff", "--name-status", "-z", "-M", "-C", base, "--"])
  const untracked = (!base.includes("..") && (yield* gitPaths(["-C", ROOT, "ls-files", "-z", "--others", "--exclude-standard"]))) || ""
  return { files: [...new Set([...parseNameStatus(diff).flatMap(({ paths }) => paths), ...nulFields(untracked)].map(fromRepository))], base: base.split("..")[0] || "HEAD" }
})

/** Runs `order` `width` at a time under the window: a file starts only before its start bound and while no land run wants the lock, and is stopped at the stop bound, a signal or a yield. */
const pool = (run: Run, order: ReadonlyArray<string>, width: number) =>
  Effect.forEach(
    order,
    (file) =>
      Effect.suspend(() => {
        if (Deferred.isDoneUnsafe(run.signalled)) return Effect.succeed(Accept.owe(file, "signal", "not started"))
        if (Deferred.isDoneUnsafe(run.wanted)) return Effect.succeed(Accept.owe(file, "yielded", "not started"))
        if (!Accept.canStart(window, elapsed())) return Effect.succeed(Accept.owe(file, "budget", "not started"))
        return runFile(run, file)
      }),
    { concurrency: width },
  )

const stopped = (why: Accept.Why): Ended => ({ why: Option.some(why), code: 1, output: "" })

/** How a file's `bun test` ended: run to its exit (with its code and output), or stopped, and why. */
interface Ended {
  readonly why: Option.Option<Accept.Why>
  readonly code: number
  readonly output: string
}

/** What stops a running file: a signal, a land run that wants the lock, or the window's stop bound. */
const stopper = (run: Run) =>
  Effect.raceAll([
    Effect.as(Deferred.await(run.signalled), stopped("signal")),
    Effect.as(Deferred.await(run.wanted), stopped("yielded")),
    Effect.as(Effect.suspend(() => (Number.isFinite(window.stopAt) && Effect.sleep(Math.max(0, window.stopAt - elapsed()))) || Effect.never), stopped("budget")),
  ])

/** Waits for a file's `bun test` to exit, with its output. */
const exited = (running: Running) =>
  Effect.map(
    Effect.all([Effect.promise(() => new Response(running.child.stdout).text()), Effect.promise(() => new Response(running.child.stderr).text()), Effect.promise(() => running.child.exited)], {
      concurrency: 3,
    }),
    ([out, err, code]): Ended => ({ why: Option.none(), code, output: `${out}${err}`.trimEnd() }),
  )

/** Where a file's output goes for this head. */
const logOf = (run: Run, file: string) => path.join(run.logs, `${path.basename(file)}.log`)

/** One file's `bun test`, its leak check and its outcome; a stopped one is owed. `second` marks its second run. */
const runFile = Effect.fn("Accept.runFile")(function* (run: Run, file: string, second = false) {
  const began = elapsed()
  const report = path.join(REPORTS, `${Bun.hash(file).toString(36)}.xml`)
  const running = start(file, report)
  const ended = yield* Effect.raceFirst(exited(running), stopper(run))
  const ms = elapsed() - began
  run.timed.push({ file, tier: run.tiers.get(file) ?? "land", ms })
  if (Option.isSome(ended.why)) {
    yield* stopRun(running)
    yield* say(`accept: stopped ${file} after ${seconds(ms)} (${Accept.whyWords(ended.why.value)})`)
    return Accept.owe(file, ended.why.value, `stopped after ${seconds(ms)}`)
  }
  writeLog(run, file, ended.output, second)
  const leakedAny = yield* leaked(running.watching.stop(), Accept.leakGrace(window, elapsed()), run.wanted)
  // A yield that cut the leak check leaves the file unproven: owed, never passed and never failed.
  if (Option.isNone(leakedAny)) return Accept.owe(file, "yielded", `ended in ${seconds(ms)}, its leak check cut by the yield`)
  const finish = { file, code: ended.code, report: Accept.parseReport(Option.getOrElse(disk.read(report), () => "")), leaked: leakedAny.value, ms, recordable: rest.length === 0 }
  const outcome = Accept.verdict({ ...finish, forked: Boolean(ENV.OPENCODE_DEV), declared: Accept.declaredSkips(run.text(file)) })
  if (outcome.status === "failed") yield* say(ended.output, `accept: failed ${file} in ${seconds(ms)}: ${outcome.reason} (log ${logOf(run, file)})`)
  else yield* say(`accept: ${outcome.status} ${file} in ${seconds(ms)}`)
  settle(run, outcome)
  return outcome
})

/**
 * A swarm (`what`: `land`, or `daily` in the deep run): `suites` run `width` at a time, each its own `bun test`
 * under sim/seed.ts's swarm mode, from the head's first seed, on its slot of `boxMs`; a suite still running past
 * the box (with SWARM_GRACE_MS) is stopped, the seeds it passed still counted, and none starts after the box. A
 * signal or a land run's mark stops it too. Each suite with a failing seed is a failed outcome naming the replay
 * line, kept in `run.swarmed`; a suite stopped, or not started, with none is owed (timed out at the box, or
 * stopped by the signal or the yield), what failed only as it was stopped named in its detail; one that passed with a
 * CPU budget past its limit on a loaded host (`sim-unjudged`, reported, not judged) is owed, `waits for a settled
 * host`, so the closing line counts it. True when it ran
 * to its end (no signal, no yield).
 */
const swarm = Effect.fn("Accept.swarm")(function* (run: Run, what: "land" | "daily", suites: ReadonlyArray<string>, boxMs: number, width: number) {
  if (suites.length === 0) return true
  const label = (what === "land" && "land") || `daily:${Math.floor(wallNow() / Swarm.LONG_SWARM_EVERY_MS)}`
  const first = Swarm.swarmFirst(run.head, label)
  const slot = Swarm.swarmSlot(boxMs, width, suites.length)
  const began = elapsed()
  const endsAt = began + boxMs + SWARM_GRACE_MS
  yield* say(`accept: swarm (${what}): ${suites.length} simulated suites, ${Math.min(width, suites.length)} at a time, ${seconds(slot)} each in a ${seconds(boxMs)} box, from seed ${first}`)
  const unstarted = (file: string): Swarmed => {
    const why = (Deferred.isDoneUnsafe(run.signalled) && "signal") || (Deferred.isDoneUnsafe(run.wanted) && "yielded") || "budget"
    return { file, passed: 0, failing: [], stopped: [], code: 0, cut: Option.some(why), detail: "not started", unjudged: [] }
  }
  const ran = yield* Effect.forEach(
    suites,
    (file) =>
      Effect.suspend(() => {
        if (Deferred.isDoneUnsafe(run.signalled) || Deferred.isDoneUnsafe(run.wanted) || elapsed() >= began + boxMs) return Effect.succeed(unstarted(file))
        return swarmSuite(run, file, first, slot, endsAt)
      }),
    { concurrency: Math.max(1, width) },
  )
  const seeds = ran.reduce((sum, each) => sum + each.passed + each.failing.length, 0)
  yield* say(Swarm.swarmLine(what, suites, seeds, elapsed() - began, first))
  for (const each of ran) {
    if (each.failing.length > 0) {
      yield* say(...each.failing.map((seed) => `accept: swarm: a failing seed: ${Swarm.replayLine(each.file, seed)}`))
      run.swarmed.push({ file: each.file, status: "failed", ms: 0, reason: `a swarm seed failed: ${each.failing.map((seed) => Swarm.replayLine(each.file, seed)).join("; ")}` })
    } else if (Option.isSome(each.cut)) run.swarmed.push(Accept.owe(each.file, each.cut.value, `its swarm ${timedOut(each.cut.value)}: ${each.detail}`))
    else if (each.code !== 0) run.swarmed.push({ file: each.file, status: "failed", ms: 0, reason: `its swarm exited ${each.code} with no failing seed named (log ${logOf(run, each.file)})` })
    else if (each.unjudged.length > 0) run.swarmed.push(Accept.owe(each.file, "unsettled", `its CPU past its budget was reported, not judged: ${each.unjudged.join("; ")} (log ${logOf(run, each.file)})`))
  }
  return !Deferred.isDoneUnsafe(run.signalled) && !Deferred.isDoneUnsafe(run.wanted)
})

/** How a cut swarm's owed line says what cut it. */
const timedOut = (why: Accept.Why) => (why === "budget" && "timed out at its box") || `was cut (${Accept.whyWords(why)})`

/** A stream read to its end chunk by chunk into `into`, so what it printed so far can be read at any moment. */
const hear = (stream: ReadableStream<Uint8Array>, into: Array<string>) =>
  Stream.fromReadableStream({ evaluate: () => stream, onError: (error) => error }).pipe(
    Stream.decodeText,
    Stream.runForEach((chunk) => Effect.sync(() => into.push(chunk))),
    Effect.ignore,
  )

/** What one suite's swarm did: the seeds it passed, those that failed, those that failed only as it was stopped, its exit code, and why it was stopped, if it was. */
interface Swarmed {
  readonly file: string
  readonly passed: number
  readonly failing: ReadonlyArray<number>
  readonly stopped: ReadonlyArray<number>
  readonly code: number
  readonly cut: Option.Option<Accept.Why>
  readonly detail: string
  /** The CPU budgets it passed on a loaded host, reported, not judged (`unjudgedRead`). */
  readonly unjudged: ReadonlyArray<string>
}

/**
 * One suite's swarm: its `bun test` under SIM_SWARM, stopped at `endsAt`, a signal or a yield; the seeds it passed and
 * those that failed. A seed that fails only after the stop was decided is the stop's (its teardown runs the tests
 * left, a TUI torn down under them): named, never a failing seed.
 */
const swarmSuite = Effect.fn("Accept.swarmSuite")(function* (run: Run, file: string, first: number, slot: number, endsAt: number) {
  const running = spawnTest(file, [], { SIM_SWARM: String(first), SIM_SWARM_MS: String(slot) })
  const child = running.child
  // Read from the start and as it comes, so a suite stopped at the box still says which seeds it passed, and what it printed before the stop.
  const out: Array<string> = []
  const err: Array<string> = []
  const reading = yield* Effect.forkChild(Effect.all([hear(child.stdout, out), hear(child.stderr, err)], { concurrency: 2 }))
  const box = Effect.as(Effect.suspend(() => Effect.sleep(Math.max(0, endsAt - elapsed()))), stopped("budget"))
  const ended = yield* Effect.raceFirst(
    Effect.map(Effect.promise(() => child.exited), (code): Ended => ({ why: Option.none(), code, output: "" })),
    Effect.raceAll([box, Effect.as(Deferred.await(run.signalled), stopped("signal")), Effect.as(Deferred.await(run.wanted), stopped("yielded"))]),
  )
  const atStop = [out.join("").length, err.join("").length]
  if (Option.isSome(ended.why)) yield* stopRun(running)
  yield* Fiber.join(reading)
  running.watching.stop()
  const streams = [out.join(""), err.join("")]
  const text = streams.join("")
  writeLog(run, file, text, false)
  const read = Option.match(ended.why, {
    onNone: () => ({ ...Swarm.swarmRead(text, file), stopped: [] }),
    onSome: () => Swarm.swarmCut(streams.map((each, index) => ({ text: each, atStop: atStop[index] ?? each.length })), file),
  })
  const detail = `stopped after ${read.passed} seeds${Arr.filter([`; seeds that failed only as it was stopped, not judged: ${read.stopped.join(", ")}`], () => read.stopped.length > 0).join("")} (log ${logOf(run, file)})`
  if (Option.isSome(ended.why)) yield* say(`accept: swarm: stopped ${file} (${Accept.whyWords(ended.why.value)}) ${detail}`)
  if (read.failing.length > 0 || (Option.isNone(ended.why) && ended.code !== 0)) yield* say(text)
  const swarmed: Swarmed = {
    file,
    passed: read.passed,
    failing: read.failing,
    stopped: read.stopped,
    code: Number(Option.isNone(ended.why)) * ended.code,
    cut: ended.why,
    detail,
    unjudged: Swarm.unjudgedRead(text, file),
  }
  return swarmed
})

/** Writes a file's output to its log; a second run's goes after the first's. */
const writeLog = (run: Run, file: string, output: string, second: boolean) => {
  mkdirSync(run.logs, { recursive: true })
  const before = (second && Option.getOrElse(disk.read(logOf(run, file)), () => "")) || ""
  const header = (second && `\n---- second run, alone, 1-minute load ${load1().toFixed(1)} ----\n`) || ""
  writeFileSync(logOf(run, file), `${before}${header}${output}\n`)
}

/** Keeps the logs of the newest LOG_HEADS heads. */
const pruneLogs = () => {
  const heads = Option.getOrElse(
    Option.map(Option.liftPredicate(LOGS, existsSync), (dir) => readdirSync(dir).map((name) => path.join(dir, name))),
    () => [],
  )
  const newest = [...heads].sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
  for (const old of newest.slice(LOG_HEADS)) rmSync(old, { recursive: true, force: true })
}

/** Starts a file's `bun test` in a process group of its own and watches what it starts. */
const start = (file: string, report: string): Running => {
  mkdirSync(REPORTS, { recursive: true })
  return spawnTest(file, ["--reporter=junit", `--reporter-outfile=${report}`, ...rest], {})
}

/**
 * A `bun test` of `file` with `flags`, in a process group of its own, watched: this process's environment less the
 * real model's URL, the runner's own ACCEPT_* and any SIM_* (a seed to replay, a swarm), with `extra` over it.
 */
const spawnTest = (file: string, flags: ReadonlyArray<string>, extra: Readonly<Record<string, string>>): Running => {
  const env = { ...Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== "ANTHROPIC_BASE_URL" && !name.startsWith("ACCEPT_") && !name.startsWith("SIM_"))), ...extra }
  const target = (path.isAbsolute(file) && file) || `./${file}`
  const child = Bun.spawn([process.execPath, "test", "--timeout", "300000", ...flags, target], {
    cwd: ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  })
  return { file, child, watching: watch(child.pid, 1000, sampled) }
}

/** Records an outcome and writes the ledger whole when it changed it; only ever under the lock. */
const settle = (run: Run, outcome: Accept.Outcome) => {
  const next = Accept.record(run.ledger, outcome, run.keys.get(outcome.file) ?? "", wallNow())
  if (next === run.ledger) return
  run.ledger = next
  Accept.writeLedger(disk, LEDGER, process.pid, next)
}

/** One process table read shared by every watch within half a second. */
const sampled = (() => {
  let rows: ReadonlyArray<Proc> = []
  let at = Number.NEGATIVE_INFINITY
  return () => {
    if (elapsed() - at > 500) {
      rows = table()
      at = elapsed()
    }
    return rows
  }
})()

/**
 * Stops a running file: its group while its `bun test` lives, then every process it started that still
 * runs, by the pid its watch saw or the process table shows under it now (the watch samples once a
 * second, so a child started since is read here, before the SIGTERM hands it to pid 1).
 */
const stopRun = (running: Running) =>
  Effect.gen(function* () {
    const tree = [...running.watching.stop(), ...descendants(table(), running.child.pid)]
    signalRun(running, "SIGTERM")
    // A test's own process groups (its servers, its drive runs) are outside the run's.
    yield* Effect.promise(() => stop(survivors(tree, table()), Yield.STOP_GRACE_MS))
    signalRun(running, "SIGKILL")
  })

/** Signals a file's process group, only while its leader, the `bun test` this run started, has not exited. */
const signalRun = (running: Running, name: NodeJS.Signals) => {
  if (Number.isInteger(running.child.exitCode) || Boolean(running.child.signalCode)) return
  try {
    process.kill(-running.child.pid, name)
  } catch {
    // The group ended in between.
  }
}

/**
 * Whether a finished file left a server or drive run behind; stops those and names every survivor. None
 * when a land run wanted the lock during the grace: the survivors are stopped and the file proves nothing.
 */
const leaked = Effect.fn("Accept.leaked")(function* (seen: ReadonlyArray<Proc>, graceMs: number, wanted: Deferred.Deferred<boolean>) {
  // A test's teardown may still be ending what it started.
  const deadline = elapsed() + graceMs
  let left = survivors(seen, table())
  while (left.length > 0 && elapsed() < deadline && !Deferred.isDoneUnsafe(wanted)) {
    yield* Effect.sleep(Yield.POLL_MS)
    left = survivors(seen, table())
  }
  if (left.length > 0 && Deferred.isDoneUnsafe(wanted)) {
    yield* Effect.promise(() => stop(left, Yield.STOP_GRACE_MS))
    return Option.none<boolean>()
  }
  const strays = servers(left)
  const others = left.filter((proc) => !strays.includes(proc))
  if (others.length > 0) yield* Console.warn(`accept: ${others.length} test processes outlived the run:\n${listing(others)}`)
  if (strays.length === 0) return Option.some(false)
  yield* Console.error(`accept: the run leaked ${strays.length} OpenCode servers or drive runs; stopping them:\n${listing(strays)}`)
  yield* Effect.promise(() => stop(strays))
  return Option.some(true)
})

/** Prints the shares and the closing line, writes `--json`; the run's exit code. */
const finish = Effect.fn("Accept.finish")(function* (run: Run, ran: ReadonlyArray<Accept.Outcome>) {
  run.loads.push(load1())
  const outcomes = Accept.latest([...run.selection.settled, ...ran, ...run.swarmed])
  const quiet = Accept.isQuiet(cores, run.loads)
  const judged = Accept.shares(mode, run.timed, quiet)
  yield* say(...judged.reported)
  if (judged.broken.length > 0) yield* Console.error(judged.broken.join("\n"))
  if (!quiet && mode === "land" && !listOnly)
    yield* say(`accept: the host is loaded (1-minute load ${run.loads.map((each) => each.toFixed(1)).join(" at the start, ")} at the end, ${cores} cores): land shares reported, not judged`)
  yield* say(...outcomes.flatMap((outcome) => Option.toArray(Accept.secondLoad(outcome))).map(([file, load]) => `accept: passed ${file} on its second run at load ${load.toFixed(1)}`))
  yield* say(...Accept.closing(mode, outcomes, elapsed() / 1000))
  rmSync(REPORTS, { recursive: true, force: true })
  yield* Effect.forEach(Option.toArray(jsonOut), (file) => Effect.sync(() => writeJson(run, outcomes, file)))
  if (Deferred.isDoneUnsafe(run.signalled)) return 130
  const unproven = outcomes.filter((outcome) => strict && outcome.status === "owed" && outcome.why !== "off" && run.files.includes(outcome.file))
  if (unproven.length > 0) yield* Console.error(`accept: --strict: ${unproven.length} due files not proven: ${unproven.map((outcome) => outcome.file).join(", ")}`)
  return Accept.exitOf(outcomes, [...judged.broken, ...unproven.map((outcome) => outcome.file)])
})

/** The run's outcome for the post-land step. */
const writeJson = (run: Run, outcomes: ReadonlyArray<Accept.Outcome>, file: string) => {
  const ranFile = (outcome: Accept.Outcome) => (outcome.status === "passed" || outcome.status === "failed") && existsSync(logOf(run, outcome.file))
  const files = outcomes.map((outcome) => Accept.deepFile(outcome, (ranFile(outcome) && logOf(run, outcome.file)) || ""))
  const report: Accept.DeepReport = { head: run.head, host: os.hostname(), load: { start: run.loads[0] ?? 0, end: run.loads.at(-1) ?? 0 }, files }
  disk.write(file, Accept.encodeDeepReport(report))
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Who holds the lock, as its owner file says, when that holder still lives. */
const holder = () => Option.filter(Option.flatMap(disk.read(OWNER), Accept.decodeOwner), (owner) => alive(owner.pid))

/** The pids of the live wanted marks. */
const liveMarks = () =>
  Yield.liveMarks(
    Option.getOrElse(Option.map(Option.liftPredicate(MARKS, existsSync), (dir) => readdirSync(dir).map(Number).filter(Number.isInteger)), () => []),
    alive,
  )

/** Runs `body` holding the lock when no other run holds it; none at once, running nothing, when one does. The kernel frees it when this process ends. */
const tryLock = <A>(body: Effect.Effect<A>): Effect.Effect<Option.Option<A>> =>
  Effect.flatMap(riftRuntime, (rift) =>
    Effect.promise(() =>
      rift.Effect.runPromise(
        rift.Effect.map(rift.Effect.orDie(holdingIfFree(LOCK, rift.Effect.promise(() => Effect.runPromise(body)))), (got) =>
          rift.Option.match(got, { onNone: () => Option.none<A>(), onSome: (value) => Option.some(value) }),
        ),
      ),
    ),
  )

/**
 * The `effect` flock.ts runs on: mods/work's own (the fork's 4.1, linked there by `bun run link-fork`),
 * not the root's 4.0, so its Effects run on that runtime and this program meets them as a promise.
 * Resolved from flock.ts's folder, so it is whichever copy flock.ts loads.
 */
type RiftRuntime = typeof import("../mods/work/node_modules/effect/dist/index.js")
const riftRuntime = Effect.promise((): Promise<RiftRuntime> => import(Bun.resolveSync("effect", path.join(ROOT, "mods/work/process"))))

const writeOwner = () => disk.write(OWNER, Accept.encodeOwner({ pid: process.pid, root: ROOT, mode }))

const unmark = () => rmSync(MARK, { force: true })

/**
 * The run under the lock, once it holds it: waits while another run holds it. A land run behind a
 * yielding run sets its wanted mark, and that wait is on its clock; behind another land run it is off it.
 * None when a signal stopped the wait.
 */
const underLock = <A>(signalled: Deferred.Deferred<boolean>, body: Effect.Effect<A>) =>
  Effect.gen(function* () {
    const from = sinceStart()
    let told = ""
    let behindLand = 0
    for (;;) {
      if (Deferred.isDoneUnsafe(signalled)) {
        unmark()
        yield* Console.error("accept: stopped by a signal while it waited for the lock; it ran nothing, so every due file is still owed")
        return Option.none<A>()
      }
      // A deep run takes the lock only while no live mark is set.
      const may = mode === "land" || Yield.deepMayTake(true, liveMarks())
      // The wait ends as the lock is taken: its line comes before the run under it.
      const taken = Effect.andThen(Effect.sync(writeOwner), Effect.sync(unmark)).pipe(Effect.andThen(Effect.suspend(() => say(waitLine(sinceStart() - from, behindLand)))))
      const held = (may && (yield* tryLock(Effect.andThen(taken, body)))) || Option.none<A>()
      if (Option.isSome(held)) return held
      const owner = Option.map(holder(), (each) => each.mode)
      if (Yield.marks(mode, owner) && !existsSync(MARK)) disk.write(MARK, String(process.pid))
      const line = waitingLine(owner)
      if (line !== told) yield* say(line)
      told = line
      const paused = sinceStart()
      yield* Effect.sleep(Yield.POLL_MS)
      if (!Yield.onClock(owner)) {
        behindLand += sinceStart() - paused
        offClock += sinceStart() - paused
      }
    }
  })

const waitingLine = (owner: Option.Option<Accept.Mode>) => {
  const who = Option.getOrElse(Option.map(holder(), (each) => `the ${each.mode} run in ${each.root} (pid ${each.pid})`), () => "another run")
  if (mode !== "land") return `accept: waiting for the lock: ${who} holds it, or a land run wants it (one at a time per machine)`
  if (Yield.marks(mode, owner)) return `accept: waiting for ${who} to give the lock up: marked wanted (on this run's clock)`
  return `accept: waiting for ${who} (one at a time per machine)`
}

/** The wait for the lock; a land run's with the part on its 60 s clock, a run with no deadline's alone. */
const waitLine = (waited: number, behindLand: number) => {
  if (mode !== "land") return `accept: waited ${seconds(waited)} for the lock`
  return `accept: waited ${seconds(waited)} for the lock (${seconds(waited - behindLand)} on the run's clock, ${seconds(behindLand)} behind another land run off it)`
}

/** Watches for a live wanted mark while this deep run holds the lock: one sets `run.wanted`. */
const watchMarks = (run: Run) =>
  Effect.forever(
    Effect.andThen(
      Effect.sleep(Yield.POLL_MS),
      Effect.suspend(() => Effect.when(Deferred.succeed(run.wanted, true), Effect.sync(() => !Yield.deepMayStart(liveMarks())))),
    ),
  )

/**
 * One hold of the lock by a deep run: reads the ledger again (a land run may have passed files meanwhile),
 * runs what is still due and not settled in this run, then the second runs; stops at a live mark.
 */
const deepHold = Effect.fn("Accept.deepHold")(function* (run: Run, done: ReadonlyArray<Accept.Outcome>) {
  run.wanted = yield* Deferred.make<boolean>()
  // Read under the lock: every write after builds on what a land run wrote while this run waited.
  const { passedMeanwhile, todo } = Accept.holdPlan(run.selection.run, done, selectFrom(run.candidates, readAgain(run), run.named, run.text))
  const watcher = yield* Effect.forkChild(watchMarks(run))
  const ran = yield* phases(run, todo)
  // Every first failure with no second run that ended, carried over a yield (before or during its second run) too.
  const again = Accept.secondRunsDue([...done, ...passedMeanwhile, ...ran]).filter(() => !Deferred.isDoneUnsafe(run.wanted))
  const second = yield* Effect.forEach(again, (file) => secondRun(run, file))
  yield* longSwarm(run)
  yield* Fiber.interrupt(watcher)
  return { outcomes: [...passedMeanwhile, ...ran, ...second], yielded: Deferred.isDoneUnsafe(run.wanted) }
})

/**
 * The daily long swarm, in an owed run that names no files: every simulated suite for LONG_SWARM_MS, once
 * the last one that ran to its end is a day old (SWARM_STATE). A yield or a signal cuts it; it stays due,
 * and the next hold runs it again.
 */
const longSwarm = Effect.fn("Accept.longSwarm")(function* (run: Run) {
  if (mode !== "owed" || listOnly || run.named.length > 0 || run.suites.length === 0 || Deferred.isDoneUnsafe(run.wanted)) return
  const last = Option.flatMap(disk.read(SWARM_STATE), Swarm.decodeSwarmState)
  if (!Swarm.longSwarmDue(Option.map(last, (state) => state.at), wallNow())) return
  const whole = yield* swarm(run, "daily", run.suites, LONG_SWARM_MS, poolWidth(cores, load1(), requested()))
  if (whole) disk.write(SWARM_STATE, Swarm.encodeSwarmState({ at: wallNow(), head: run.head }))
})

/** A failed file's second run, alone, at the end of the run; the load is printed with it. One that bounds a time waits for a settled host (`heldSecond`). */
const secondRun = Effect.fn("Accept.secondRun")(function* (run: Run, file: string) {
  const load = load1()
  const held = Accept.heldSecond(file, isSerial(run.text(file)), load, cores)
  if (Option.isSome(held)) {
    yield* say(`accept: ${file} ${held.value.detail}, so it stays owed`)
    return held.value
  }
  yield* say(`accept: ${file} failed; running it once more, alone, at 1-minute load ${load.toFixed(1)}`)
  // An ended second run is marked `second`, so `secondRunsDue` never gives the file another; one a yield stopped is not.
  return Accept.afterSecond(yield* runFile(run, file, true), load)
})

/** The ledger read again after the lock was given up and taken back. */
const readAgain = (run: Run) => {
  run.ledger = Accept.readLedger(disk, LEDGER).ledger
  return run.ledger
}

/** A deep run: holds of the lock until one ends without a yield, each giving the lock up at a live mark and taking it back once none is set. */
const deep = Effect.fn("Accept.deep")(function* (run: Run) {
  const outcomes: Array<Accept.Outcome> = []
  for (;;) {
    const hold = yield* underLock(run.signalled, deepHold(run, outcomes))
    if (Option.isNone(hold)) return { outcomes, stopped: true }
    outcomes.push(...hold.value.outcomes)
    if (!hold.value.yielded) return { outcomes, stopped: false }
    const marked = liveMarks()
    const cut = hold.value.outcomes.filter((outcome) => outcome.status === "owed" && outcome.why === "yielded").map((outcome) => outcome.file)
    yield* say(`accept: yielded the lock to a land run (pid ${marked.join(", ") || "gone"}); ${cut.length} files stopped or not yet started stay owed until it goes on: ${cut.join(", ") || "none"}; it goes on once the lock is free and no land run wants it`)
  }
})

const main = Effect.fn("Accept.main")(function* () {
  const requestedOk = requestedWidth(own)
  if (!requestedOk.ok) return yield* refuse(requestedOk.problem)
  if (!ENV.OPENCODE_DEV) yield* say("accept: OPENCODE_DEV is not set, so the real-OpenCode tests skip and record no pass. Point it at the fork.")
  else {
    // A fork that is not installed here would fail every real-OpenCode test for a reason none of them names.
    const checked = readyFork(ENV.OPENCODE_DEV)
    if ("problem" in checked) return yield* refuse(checked.problem)
    // Each package reaches the fork's modules through link-fork's links, and one added since this checkout last
    // linked has none: real OpenCode then fails to load a plugin a test gives it (the host laws' probe in sim/,
    // after a land), and the test fails for a reason it cannot name. Link first, as the gate does.
    const linked = yield* Effect.promise(() => $`${process.execPath} ${path.join(ROOT, "scripts/link-fork.ts")}`.cwd(ROOT).env(ENV).nothrow().quiet())
    if (linked.exitCode !== 0) return yield* refuse(`link-fork failed:\n${linked.stdout.toString()}${linked.stderr.toString()}`)
  }
  const signalled = yield* Deferred.make<boolean>()
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => Effect.runFork(Deferred.succeed(signalled, true)))
  process.on("exit", unmark)
  if (listOnly) {
    const run = yield* prepare(signalled)
    const outcomes = yield* Effect.suspend(() => (mode === "land" && land(run)) || phases(run, run.selection.run))
    return yield* finish(run, outcomes)
  }
  pruneLogs()
  if (mode === "land") {
    const ran = yield* underLock(
      signalled,
      Effect.gen(function* () {
        const run = yield* prepare(signalled)
        return yield* finish(run, yield* land(run))
      }),
    )
    return Option.getOrElse(ran, () => 130)
  }
  const run = yield* prepare(signalled)
  const ran = yield* deep(run)
  if (ran.stopped && ran.outcomes.length === 0) return 130
  return yield* finish(run, ran.outcomes)
})

/** Ends the run before it starts, naming why. */
const refuse = (problem: string) => Effect.as(Console.error(`accept: ${problem}`), 1)

if (import.meta.main) process.exit(await Effect.runPromise(main()))
