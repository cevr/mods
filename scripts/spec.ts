// `bun scripts/spec.ts`: the TLA+ specs, checked exhaustively by the pinned everystate (package.json devDependencies;
// node_modules/.bin/everystate runs its native binary when the platform has one, its WebAssembly build else). A spec
// lives beside the mod it models (mods/<mod>/<Name>.tla) with its configurations (<Name>.cfg, <Name>.<variant>.cfg);
// AGENTS.md's Specs section says when a unit needs one. Only scripts and tests run everystate: no product code imports it.
//
// A configuration may expect violations, one line each: `\* expect: <Invariant> (why)`, a known fault the spec finds
// at this head, or a mutant's teeth. The check runs again without each expected invariant it breaks, so a
// configuration is green when exactly its expected invariants are broken and every other holds.
//
// Prints one line per configuration (states, depth, ms, verdict) and each counterexample as numbered actions with the
// variables each changes. A spec is affected by a change (`--changed`) when its own files change, when a file of its
// package changes (the merge check's impact data: scripts/merge-check.ts `packageOf`), or a file its `@reads`
// lines name. `--budget <ms>` fails a run that takes longer, every spec together (the gate's stage: 5 s).
//
// Exit: 0 green, 1 red (a violation not expected, an expected one not found, an error, past the budget).
//
// Usage: bun scripts/spec.ts --all [--budget <ms>]
//        bun scripts/spec.ts --changed <base>..<head> [--budget <ms>]
//        bun scripts/spec.ts <spec.tla> ...
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Clock, Console, Data, Duration, Effect, Exit, FileSystem, Option, Path, Result, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { changedPackages, packageOf, type Package } from "./merge-check.ts"
import { readMatcher, readsOf } from "./read-declarations.ts"
import { packagesOf } from "./workspace-packages.ts"

/** The folders specs live in: beside the mods (fixtures elsewhere are checked only when named). */
const HOMES = ["mods/", "cmd/"]
/** How many configurations are checked at once. */
const SPEC_CONCURRENCY = 4

/** One step of a counterexample: the action taken (none for the initial state) and every variable after it. */
export interface Step {
  readonly action: Option.Option<string>
  readonly state: Readonly<Record<string, string>>
}

const Outcome = Schema.Struct({
  status: Schema.String,
  name: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  distinct: Schema.Number,
  depth: Schema.Number,
  trace: Schema.optionalKey(Schema.Array(Schema.Struct({ action: Schema.NullOr(Schema.String), state: Schema.Record(Schema.String, Schema.String) }))),
})
const decodeOutcome = Schema.decodeUnknownOption(Schema.fromJsonString(Outcome))

/** What one check of one configuration found. */
export interface Checked {
  readonly status: string
  readonly name: Option.Option<string>
  readonly message: Option.Option<string>
  readonly states: number
  readonly depth: number
  readonly trace: ReadonlyArray<Step>
}

/**
 * The threads a configuration asks the checker for: `\* workers: <n>` (everystate's `-workers`; the result is the
 * same as with one). One when it asks none. A configuration asking more starts first: it is the stage's longest.
 */
export const workersOf = (cfg: string): number =>
  Option.getOrElse(Option.map(Option.fromNullishOr(/^\\\*\s*workers:\s*(\d+)/m.exec(cfg)), (match) => Math.max(1, Number(match[1]))), () => 1)

/** The invariants a configuration expects broken, in order. */
export const expectationsOf = (cfg: string): ReadonlyArray<string> =>
  [...cfg.matchAll(/^\\\*\s*expect:\s*(\w+)/gm)].map((match) => String(match[1]))

/** The configuration without invariant `name` (an `INVARIANT` line of its own, or one of an `INVARIANTS` list). */
export const withoutInvariant = (cfg: string, name: string): string =>
  cfg
    .split("\n")
    .flatMap((line) => {
      const words = line.trim().split(/\s+/)
      if (!/^INVARIANTS?$/.test(words[0] ?? "")) return [line]
      const kept = words.slice(1).filter((word) => word !== name)
      return Arr.match(kept, { onEmpty: () => [], onNonEmpty: (some) => [`${words[0]} ${some.join(" ")}`] })
    })
    .join("\n")

/** A counterexample as numbered actions, each with the variables it changed (the initial state in full). */
export const counterexample = (trace: ReadonlyArray<Step>): ReadonlyArray<string> =>
  trace.map((step, at) => {
    const before = Option.getOrElse(Option.map(Arr.get(trace, at - 1), (prior) => prior.state), (): Readonly<Record<string, string>> => ({}))
    const changed = Object.entries(step.state).filter(([key, value]) => before[key] !== value)
    const shown = changed.map(([key, value]) => `${key} = ${value}`).join(", ")
    return `  ${at}. ${Option.getOrElse(step.action, () => "Init")}${Arr.match(changed, { onEmpty: () => "", onNonEmpty: () => `: ${shown}` })}`
  })

/** A spec: its module file and its configurations' files, repository-relative. */
export interface Spec {
  readonly tla: string
  readonly cfgs: ReadonlyArray<string>
}

/** The specs of `files` (a repository's listing): each `.tla` in a spec home, with `<Name>.cfg` and `<Name>.*.cfg` beside it. */
export const specsOf = (files: ReadonlyArray<string>): ReadonlyArray<Spec> =>
  files
    .filter((file) => file.endsWith(".tla") && HOMES.some((home) => file.startsWith(home)))
    .toSorted()
    .map((tla) => {
      const stem = tla.slice(0, -".tla".length)
      return { tla, cfgs: files.filter((file) => file === `${stem}.cfg` || (file.startsWith(`${stem}.`) && file.endsWith(".cfg"))).toSorted() }
    })

/** The specs a change of `changed` affects: its own files, its package's, or what its `@reads` name (`source`: a spec's text). */
export const affectedSpecs = (specs: ReadonlyArray<Spec>, changed: ReadonlyArray<string>, packages: ReadonlyArray<Package>, source: (spec: Spec) => string): ReadonlyArray<Spec> => {
  const touched = changedPackages(packages, changed)
  return specs.filter((spec) => {
    const own = changed.some((file) => file === spec.tla || spec.cfgs.includes(file))
    const inPackage = Option.exists(packageOf(packages, spec.tla), (dir) => touched.has(dir))
    const reads = readsOf(source(spec))
    return own || inPackage || (reads.length > 0 && changed.some(readMatcher(reads)))
  })
}

class SpecRed extends Data.TaggedError("SpecRed")<{ readonly reason: string }> {}

/** One check of `tla` under the configuration text `cfg`, by the pinned everystate, killed at `timeoutMs`. */
const checkOnce = Effect.fn("Spec.checkOnce")(function* (root: string, tla: string, cfg: string, timeoutMs: number) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spec-" })
      const config = path.join(dir, "check.cfg")
      yield* fs.writeFileString(config, cfg)
      // The package's native binary for this platform when it ships one (what its launcher would run, without a bun
      // start per check), its launcher else (the WebAssembly build).
      const native = path.join(root, "node_modules/everystate/native", `${process.platform}-${process.arch}`, "everystate")
      const launcher = ["bun", path.join(root, "node_modules/everystate/bin/everystate.mjs")]
      const hasNative = yield* fs.exists(native)
      const [command, ...prefix] = Arr.match(Arr.filter([native], () => hasNative), { onEmpty: () => launcher, onNonEmpty: (some) => some })
      const threads = Arr.filter(["-workers", String(workersOf(cfg))], () => workersOf(cfg) > 1)
      const args = [...prefix, "-json", ...threads, "-config", config, path.join(root, tla)]
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: path.dirname(path.join(root, tla)),
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      const ran = yield* Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 3 }).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(1, timeoutMs))),
      )
      if (Option.isNone(ran)) return yield* new SpecRed({ reason: `past its time (${timeoutMs} ms)` })
      const [out, err] = ran.value
      const last = Option.getOrElse(Arr.last(out.trim().split("\n")), () => "")
      const read = decodeOutcome(last)
      if (Option.isNone(read)) return yield* new SpecRed({ reason: `everystate said no result: ${`${out}${err}`.trim().slice(0, 2_000)}` })
      const outcome = read.value
      return {
        status: outcome.status,
        name: Option.fromUndefinedOr(outcome.name),
        message: Option.fromUndefinedOr(outcome.message),
        states: outcome.distinct,
        depth: outcome.depth,
        trace: (outcome.trace ?? []).map((step): Step => ({ action: Option.fromNullOr(step.action), state: step.state })),
      } satisfies Checked
    }),
  ).pipe(Effect.catchTags({ PlatformError: (error) => Effect.fail(new SpecRed({ reason: error.message })) }))
})

/** What one configuration found: its checks, the expected violations met, and why it is red if it is. */
interface Verdict {
  readonly states: number
  readonly depth: number
  readonly ms: number
  readonly met: ReadonlyArray<{ readonly name: string; readonly trace: ReadonlyArray<Step> }>
  readonly red: Option.Option<string>
  readonly trace: ReadonlyArray<Step>
}

/** Checks one configuration: again without each expected invariant it breaks, until it holds or breaks another. */
const checkCfg = Effect.fn("Spec.checkCfg")(function* (root: string, tla: string, cfgText: string, deadline: number) {
  const expected = expectationsOf(cfgText)
  const started = yield* Clock.currentTimeMillis
  const met: Array<{ readonly name: string; readonly trace: ReadonlyArray<Step> }> = []
  let cfg = cfgText
  let states = 0
  let depth = 0
  for (;;) {
    const found = yield* checkOnce(root, tla, cfg, deadline - (yield* Clock.currentTimeMillis)).pipe(Effect.result)
    const ms = (yield* Clock.currentTimeMillis) - started
    if (Result.isFailure(found)) return { states, depth, ms, met, red: Option.some(found.failure.reason), trace: [] } satisfies Verdict
    const checked = found.success
    states = Math.max(states, checked.states)
    depth = Math.max(depth, checked.depth)
    const name = Option.getOrElse(checked.name, () => "")
    const meets = checked.status === "invariant" && expected.includes(name) && !met.some((each) => each.name === name)
    if (meets) {
      met.push({ name, trace: checked.trace })
      cfg = withoutInvariant(cfg, name)
      continue
    }
    const missing = expected.filter((each) => !met.some((done) => done.name === each))
    const red = Option.orElse(
      Option.liftPredicate(`${checked.status}${checked.name.pipe(Option.map((it) => ` ${it}`), Option.getOrElse(() => ""))}${checked.message.pipe(Option.map((it) => `: ${it}`), Option.getOrElse(() => ""))}`, () => checked.status !== "ok"),
      () => Option.liftPredicate(`expected ${missing.join(", ")} broken; it holds`, () => missing.length > 0),
    )
    return { states, depth, ms, met, red, trace: checked.trace } satisfies Verdict
  }
})

/** The verdict's lines: one summary line, then each counterexample. */
export const linesOf = (label: string, verdict: Verdict): ReadonlyArray<string> => {
  const known = Arr.match(verdict.met, { onEmpty: () => "", onNonEmpty: (some) => `; known violations: ${some.map((each) => each.name).join(", ")}` })
  const head = `${Option.match(verdict.red, { onNone: () => "ok  ", onSome: () => "FAIL" })} ${label}: ${verdict.states} states, depth ${verdict.depth}, ${verdict.ms} ms${known}${Option.match(verdict.red, { onNone: () => "", onSome: (why) => `: ${why}` })}`
  const shown = verdict.met.flatMap((each) => [`  ${each.name} is violated (expected):`, ...counterexample(each.trace)])
  const failed = Option.match(verdict.red, { onNone: () => [], onSome: () => Arr.match(verdict.trace, { onEmpty: () => [], onNonEmpty: (trace) => ["  counterexample:", ...counterexample(trace)] }) })
  return [head, ...shown, ...failed]
}

const git = Effect.fn("Spec.git")(function* (root: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const out = yield* spawner.string(ChildProcess.make("git", [...args], { cwd: root, forceKillAfter: "3 seconds" }))
  return out.split("\n").filter((line) => line !== "")
})

/** The specs the arguments name: `--all`, the ones `--changed <range>` affects, or the `.tla` files given. */
const chosen = Effect.fn("Spec.chosen")(function* (root: string, argv: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* git(root, ["ls-files", "--cached", "--others", "--exclude-standard"])
  const named = argv.filter((arg) => arg.endsWith(".tla"))
  if (named.length > 0)
    return named.map((tla): Spec => {
      const stem = tla.slice(0, -".tla".length)
      return { tla, cfgs: files.filter((file) => file === `${stem}.cfg` || (file.startsWith(`${stem}.`) && file.endsWith(".cfg"))).toSorted() }
    })
  const specs = specsOf(files)
  const range = Arr.get(argv, argv.indexOf("--changed") + 1)
  if (!argv.includes("--changed") || Option.isNone(range)) return specs
  const [base = "HEAD", head = "HEAD"] = range.value.split("..")
  const changed = yield* git(root, ["diff", "--name-only", "--no-renames", base, head, "--"])
  const sources = new Map(yield* Effect.forEach(specs, (spec) => Effect.map(fs.readFileString(path.join(root, spec.tla)).pipe(Effect.orElseSucceed(() => "")), (text) => [spec.tla, text] as const)))
  return affectedSpecs(specs, changed, yield* packagesOf(root), (spec) => sources.get(spec.tla) ?? "")
})

const program = Effect.fn("Spec.program")(function* (root: string, argv: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const started = yield* Clock.currentTimeMillis
  const budget = Option.getOrElse(Option.map(Option.filter(Arr.get(argv, argv.indexOf("--budget") + 1), () => argv.includes("--budget")), Number), () => 60_000)
  const specs = yield* chosen(root, argv)
  if (specs.length === 0) return yield* Console.log("spec: no spec affected")
  // Configurations are independent checker runs: they go side by side (one asking for more threads first, as the
  // longest), and their lines print in the listed order.
  const listed = yield* Effect.forEach(specs.flatMap((spec) => spec.cfgs.map((cfg) => ({ tla: spec.tla, cfg }))), ({ tla, cfg }, at) =>
    Effect.map(fs.readFileString(path.join(root, cfg)).pipe(Effect.orElseSucceed(() => "")), (text) => ({ at, tla, cfg, text })))
  const all = yield* Effect.forEach(
    listed.toSorted((a, b) => workersOf(b.text) - workersOf(a.text) || a.at - b.at),
    ({ at, tla, cfg, text }) =>
      checkCfg(root, tla, text, started + budget).pipe(Effect.map((verdict) => ({ at, verdict, lines: linesOf(`${tla} (${path.basename(cfg)})`, verdict).join("\n") }))),
    { concurrency: SPEC_CONCURRENCY },
  ).pipe(
    Effect.map((rows) => rows.toSorted((a, b) => a.at - b.at)),
    Effect.tap((rows) => Effect.forEach(rows, (row) => Console.log(row.lines))),
    Effect.map(Arr.map((row) => row.verdict)),
  )
  const took = (yield* Clock.currentTimeMillis) - started
  const unconfigured = specs.filter((spec) => spec.cfgs.length === 0).map((spec) => spec.tla)
  const red = all.filter((verdict) => Option.isSome(verdict.red)).length
  const over = took > budget
  yield* Console.log(
    `spec: ${all.length - red} of ${all.length} configurations green in ${took} ms${Option.match(Option.liftPredicate(budget, () => over), { onNone: () => "", onSome: (limit) => ` (past the budget of ${limit} ms)` })}${Arr.match(unconfigured, { onEmpty: () => "", onNonEmpty: (some) => `; no configuration: ${some.join(", ")}` })}`,
  )
  if (red > 0 || over || unconfigured.length > 0) return yield* new SpecRed({ reason: "red" })
})

if (import.meta.main)
  BunRuntime.runMain(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))))
      return yield* program(root, Bun.argv.slice(2))
    }).pipe(Effect.provide(BunServices.layer)),
    { disableErrorReporting: true, teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: () => 0, onFailure: () => 1 })) },
  )
