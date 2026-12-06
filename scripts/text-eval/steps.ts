// The four steps over files, each one a caller can run alone: `run` writes a folder per replicate under
// `<out>/runs`; `audit` reads those and writes `audit.json` beside each; `blind` writes the judge's packets and,
// elsewhere, the key; `report` reads the key, the frozen scores and the audits.
import { Array as Arr, Console, Data, Effect, FileSystem, Match, Option, Order, Path, Predicate, Result, Schema } from "effect"
import { audit, auditTable, parseInventory, voidedBy } from "./audit.ts"
import { blind, type Replicate } from "./blind.ts"
import { report, reportLines } from "./report.ts"
import { poolPlugin } from "../../testbeds/anthropic-auth.ts"
import { giveBack, isUnder, LENT_PROVIDER, readLease } from "./lend.ts"
import { isPlugin, jobsOf, runDir, runOne, unlisted } from "./run.ts"
import { Audit, Input, type InventoryRow, Key, Record, Rule, Score } from "./spec.ts"

/** A step refused or failed: which, and why, in words a caller reads. */
export class StepFailed extends Data.TaggedError("StepFailed")<{ readonly step: string; readonly message: string }> {}

const json = <S extends Schema.Top>(schema: S) => Schema.fromJsonString(schema)

/** A file decoded by `schema`, or the step fails naming the file. */
const readAs = <S extends Schema.Codec<unknown, unknown, never, never>>(step: string, file: string, schema: S) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => new StepFailed({ step, message: `cannot read ${file}` })))
    return yield* Schema.decodeUnknownEffect(json(schema))(text).pipe(Effect.mapError((error) => new StepFailed({ step, message: `${file}: ${error.message}` })))
  })

const writeJson = <S extends Schema.Codec<unknown, unknown, never, never>>(file: string, schema: S, value: S["Type"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(file, `${Schema.encodeSync(json(schema))(value)}\n`)
  })

const readText = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
  })

/** Every replicate folder under `runs` (one that holds a `record.json`), relative to it, sorted. */
export const replicateDirs = Effect.fn("textEval.replicateDirs")(function* (runs: string) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(runs, { recursive: true }).pipe(Effect.mapError(() => new StepFailed({ step: "runs", message: `cannot read ${runs}` })))
  const dirs = names.flatMap((name) => Arr.filter([name.slice(0, -"/record.json".length)], () => name.endsWith("/record.json")))
  return Arr.sort(dirs, Order.String)
})

/** A ref the blinding takes out: a branch name with a separator or a digit (`text-audit/A`, `cond-B`), never a plain word (`base`, `main`) that code holds too. */
const namesARef = (ref: string): boolean => ref.length >= 4 && /[/_\-\d]/.test(ref)

// ── run ──

/** Whether a provider's API base is on this host: a scripted model, not a real provider. */
export const isLoopback = (upstream: string): boolean =>
  Option.exists(Option.liftPredicate(upstream, (url) => URL.canParse(url)), (url) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname))

/** Why a run with this lease (or none) may not start, if it may not. */
export const leaseRefusal = (input: Input, lent: boolean, out: string, scratchRoot: string): Option.Option<string> =>
  Option.fromUndefinedOr(
    [
      [!lent && !isLoopback(input.relay.upstream), `a real provider (${input.relay.upstream}) needs a lent login: run lend for this out folder first`] as const,
      [lent && input.relay.provider !== LENT_PROVIDER, `the lent login serves ${LENT_PROVIDER}, not ${input.relay.provider}`] as const,
      [lent && input.plugins.some((entry) => isPlugin(entry, poolPlugin)), "a lent login runs without the pool plugin: it would refresh the live store's logins"] as const,
      [lent && !isUnder(out, scratchRoot), `the scratch homes must sit under the out folder while a login is lent (${scratchRoot})`] as const,
    ].find(([refused]) => refused)?.[1],
  )

/** The input's plugins given as a path (absolute or relative) that is not on this host. */
export const missingPlugins = Effect.fn("textEval.missingPlugins")(function* (input: Input) {
  const fs = yield* FileSystem.FileSystem
  const paths = input.plugins.map((entry) => Match.value(entry).pipe(Match.when(Predicate.isString, (path) => path), Match.orElse((object) => object.package))).filter((path) => path.startsWith("/") || path.startsWith("."))
  return yield* Effect.filter(paths, (path) => Effect.map(fs.exists(path).pipe(Effect.orElseSucceed(() => false)), (there) => !there))
})

/**
 * Runs every replicate the input names (or those `only` names: `task`, `task/condition`, `task/condition/n`) that has no
 * record yet. A real provider needs a lent login (lend.ts); with one, the run gives it back when it ends, however it ends
 * (an interrupt, SIGINT or SIGTERM included).
 */
export const runStep = Effect.fn("textEval.runStep")(function* (inputFile: string, only: Option.Option<string>, scratch: Option.Option<string>, concurrency: number, keep: boolean) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const input = yield* readAs("run", inputFile, Input)
  const missing = yield* missingPlugins(input)
  yield* Effect.when(Effect.fail(new StepFailed({ step: "run", message: `the input loads plugins that are not there (every replicate would run another set): ${missing.join(", ")}` })), Effect.succeed(missing.length > 0))
  yield* fs.makeDirectory(input.out, { recursive: true })
  const out = yield* fs.realPath(input.out).pipe(Effect.mapError(() => new StepFailed({ step: "run", message: `cannot open ${input.out}` })))
  const scratchRoot = path.resolve(Option.getOrElse(scratch, () => `${out}/scratch`))
  const lent = Option.isSome(yield* readLease(out).pipe(Effect.mapError((error) => new StepFailed({ step: "run", message: error.message }))))
  yield* Option.match(leaseRefusal(input, lent, out, scratchRoot), { onNone: () => Effect.void, onSome: (message) => Effect.fail(new StepFailed({ step: "run", message })) })
  const returned = giveBack(out).pipe(
    Effect.flatMap((done) => Console.error(`returned the lent login: ${done.removed} files removed, ${done.left} left holding it`)),
    Effect.orDie,
  )
  return yield* runAll(input, out, scratchRoot, only, concurrency, keep, lent).pipe(Effect.ensuring(Effect.when(returned, Effect.succeed(lent)).pipe(Effect.asVoid)))
})

const runAll = Effect.fn("textEval.runAll")(function* (input: Input, out: string, scratchRoot: string, only: Option.Option<string>, concurrency: number, keep: boolean, lent: boolean) {
  const fs = yield* FileSystem.FileSystem
  const wanted = jobsOf({ ...input, out }).filter((job) =>
    Option.match(only, { onNone: () => true, onSome: (name) => `${job.task.id}/${job.condition}/${job.replicate}/`.startsWith(`${name.replace(/\/$/, "")}/`) }),
  )
  const fresh = yield* Effect.filter(wanted, (job) => Effect.map(fs.exists(`${runDir(out, job)}/record.json`), (done) => !done))
  // No replicate can list the out folder or the scratch: each enters only its own root, by its unguessable name.
  yield* unlisted([out, scratchRoot])
  return yield* Effect.forEach(fresh, (job) => runOne({ ...input, out }, job, scratchRoot, keep, lent), { concurrency: Math.max(1, Math.min(concurrency, 8)) })
}, Effect.scoped)

// ── audit ──

/** Audits every replicate under `runs` against the inventory; writes each `audit.json` and answers them all. */
export const auditStep = Effect.fn("textEval.auditStep")(function* (runs: string, inventoryFile: string) {
  const inventory = yield* Effect.flatMap(readText(inventoryFile), (text) =>
    Option.match(parseInventory(text), {
      onNone: () => Effect.fail(new StepFailed({ step: "audit", message: `${inventoryFile}: no tab-separated header with a path and a unique column, or a row with an empty path or a unique line under 20 characters` })),
      onSome: (rows) => Effect.succeed(rows),
    }),
  )
  const dirs = yield* replicateDirs(runs)
  return yield* Effect.forEach(dirs, (dir) => auditOne(runs, dir, inventory))
})

const auditOne = Effect.fn("textEval.auditOne")(function* (runs: string, dir: string, inventory: ReadonlyArray<InventoryRow>) {
  const record = yield* readAs("audit", `${runs}/${dir}/record.json`, Record)
  const system = yield* readText(`${runs}/${dir}/system.txt`)
  const transcripts = yield* readAs("audit", `${runs}/${dir}/transcript.json`, Schema.Array(Schema.Json))
  const result = audit(dir, record, system, transcripts, inventory)
  yield* writeJson(`${runs}/${dir}/audit.json`, Audit, result)
  return result
})

/** The audit's verdict: the table, and a failure naming every void replicate. */
export const auditVerdict = (audits: ReadonlyArray<Audit>) => {
  const lines = audits.flatMap(auditTable)
  const voided = audits.flatMap((each) => Arr.filter([`${each.run} (${voidedBy(each)})`], () => each.void))
  return Match.value(voided.length).pipe(
    Match.when(0, () => Result.succeed(lines)),
    Match.orElse(() => Result.fail(new StepFailed({ step: "audit", message: [...lines, `void: ${voided.join("; ")}`].join("\n") }))),
  )
}

// ── blind ──

/** Blinds every replicate under `runs`: the packets into `judge`, the key into `keyFile` (never inside `judge`). */
export const blindStep = Effect.fn("textEval.blindStep")(function* (runs: string, seed: string, judge: string, keyFile: string, inventoryFile: Option.Option<string>, strip: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (path.resolve(keyFile).startsWith(`${path.resolve(judge)}/`))
    return yield* new StepFailed({ step: "blind", message: `the key ${keyFile} must not be inside the judge's folder ${judge}` })
  const inventory = yield* Effect.map(Effect.forEach(Option.toArray(inventoryFile), readText), (texts) => texts.flatMap((text) => Option.getOrElse(Option.map(parseInventory(text), (rows) => rows.map((row) => row.path)), () => [])))
  const dirs = yield* replicateDirs(runs)
  const records = yield* Effect.forEach(dirs, (dir) => Effect.map(readAs("blind", `${runs}/${dir}/record.json`, Record), (record) => ({ dir, record })))
  const textOf = (task: string) => Arr.dedupe([...inventory, ...records.flatMap((each) => Arr.filter(each.record.text, () => each.record.task === task))])
  const replicates = yield* Effect.forEach(records, ({ dir, record }): Effect.Effect<Replicate, never, FileSystem.FileSystem> =>
    Effect.map(Effect.all([readText(`${runs}/${dir}/diff.patch`), readText(`${runs}/${dir}/acceptance.txt`)]), ([patch, tests]) => ({
      task: record.task,
      condition: record.condition,
      replicate: record.replicate,
      run: dir,
      patch,
      tests,
      names: [path.dirname(record.work), record.work, record.home, path.resolve(runs, dir), record.base, record.commit, ...record.refs.filter(namesARef), ...strip],
      text: textOf(record.task),
    })),
  )
  const blinded = blind(replicates, seed)
  yield* fs.remove(judge, { recursive: true, force: true })
  yield* Effect.forEach(blinded.packets, (packet) =>
    Effect.andThen(fs.makeDirectory(`${judge}/${packet.id}`, { recursive: true }), Effect.all([fs.writeFileString(`${judge}/${packet.id}/patch.diff`, packet.patch), fs.writeFileString(`${judge}/${packet.id}/tests.txt`, packet.tests)])),
  )
  yield* fs.writeFileString(`${judge}/ids.txt`, idsText(blinded.packets.map((packet) => packet.id)))
  yield* fs.makeDirectory(path.dirname(path.resolve(keyFile)), { recursive: true })
  yield* writeJson(keyFile, Key, blinded.key)
  return blinded.packets.map((packet) => packet.id)
})

const idsText = (ids: ReadonlyArray<string>): string => ids.map((id) => `${id}\n`).join("")

// ── report ──

/** The report over the key, a folder of `<id>.json` scores, the audits under `runs` and the rule: its lines, or a failure naming what blocks a verdict. */
export const reportStep = Effect.fn("textEval.reportStep")(function* (keyFile: string, scoresDir: string, runs: string, ruleFile: string) {
  const fs = yield* FileSystem.FileSystem
  const key = yield* readAs("report", keyFile, Key)
  const rule = yield* readAs("report", ruleFile, Rule)
  const scores = yield* Effect.forEach(key.entries, (entry) =>
    Effect.map(Effect.option(readAs("report", `${scoresDir}/${entry.id}.json`, Score)), (score) => Option.toArray(Option.map(score, (each) => [entry.id, each.total] as const))),
  )
  const audits = yield* Effect.forEach(key.entries, (entry) =>
    Effect.flatMap(fs.exists(`${runs}/${entry.run}/audit.json`).pipe(Effect.orElseSucceed(() => false)), (there) =>
      Match.value(there).pipe(
        Match.when(true, () => Effect.map(readAs("report", `${runs}/${entry.run}/audit.json`, Audit), (found) => [[entry.run, found] as const])),
        Match.orElse(() => Effect.succeed([])),
      ),
    ),
  )
  return yield* Result.match(report(key, new Map(scores.flat()), new Map(audits.flat()), rule), {
    onSuccess: (done) => Effect.succeed(reportLines(done.cells, done.verdicts)),
    onFailure: (blocked) => Effect.fail(new StepFailed({ step: "report", message: ["no verdict:", ...blocked].join("\n") })),
  })
})
