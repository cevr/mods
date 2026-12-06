// Host CLI to import old run folders (`tmp/orchestrate/<run>/...`) into the host's ledger, once and idempotently.
//
//   bun scripts/ledger-import-runs.ts [--store <ledger.db>] [--binary <orchestrate>] [--repo <key>] [--cwd <checkout>] [--runs-dir <dir>] [--json]
//
// Never modifies or removes any file on disk. When `--repo` is omitted, resolves the project from `--cwd` via `project-resolve`.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config as EffectConfig, Console, Context, Effect, Layer, Option, Path, Schema } from "effect"
import { LedgerCalls, type LedgerRefused } from "../mods/orchestrate/ledger-calls.ts"
import { importRunsWith } from "../mods/orchestrate/ledger/import-runs.ts"
import { refusalLine } from "../mods/orchestrate/ledger-store.ts"
import * as ProcessLedgerStore from "../mods/orchestrate/process/ledger-store.ts"
import { LedgerUnavailable } from "../mods/orchestrate/service.ts"

const decodeKey = Schema.decodeUnknownOption(Schema.String)
const ImportSummarySchema = Schema.Struct({
  runs: Schema.Finite,
  units: Schema.Finite,
  open: Schema.Finite,
  landed: Schema.Finite,
  dropped: Schema.Finite,
  documents: Schema.Finite,
  verifications: Schema.Finite,
  notImported: Schema.Array(Schema.Struct({ path: Schema.String, why: Schema.String })),
})
const encodeSummary = Schema.encodeSync(Schema.fromJsonString(ImportSummarySchema))

const unavailable = (reason: string) => new LedgerUnavailable({ reason })

export interface CliArgs {
  readonly binary: Option.Option<string>
  readonly store: Option.Option<string>
  readonly repo: Option.Option<string>
  readonly cwd: Option.Option<string>
  readonly runsDir: Option.Option<string>
  readonly json: boolean
}

export class CliUsageError extends Schema.TaggedError<CliUsageError>()("CliUsageError", { reason: Schema.String }) {}

/** Parses CLI flags for `scripts/ledger-import-runs.ts`. */
export const parseArgs = (argv: ReadonlyArray<string>): Effect.Effect<CliArgs, CliUsageError> =>
  Effect.suspend(() => {
    let binary: Option.Option<string> = Option.none()
    let store: Option.Option<string> = Option.none()
    let repo: Option.Option<string> = Option.none()
    let cwd: Option.Option<string> = Option.none()
    let runsDir: Option.Option<string> = Option.none()
    let json = false

    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i]!
      if (flag === "--json") {
        json = true
        continue
      }
      const next = Arr.get(argv, i + 1)
      if (Option.isNone(next)) return Effect.fail(new CliUsageError({ reason: `${flag} requires a value` }))
      i += 1
      if (flag === "--binary") binary = next
      else if (flag === "--store") store = next
      else if (flag === "--repo") repo = next
      else if (flag === "--cwd") cwd = next
      else if (flag === "--runs-dir") runsDir = next
      else return Effect.fail(new CliUsageError({ reason: `unknown flag ${flag}` }))
    }

    return Effect.succeed({ binary, store, repo, cwd, runsDir, json })
  })

const defaultBinary = Effect.gen(function* () {
  const envBin = yield* EffectConfig.String("ORCHESTRATE_BIN").pipe(EffectConfig.withDefault(""), Effect.orElseSucceed(() => ""))
  if (envBin !== "") return envBin
  const home = yield* EffectConfig.String("HOME").pipe(EffectConfig.withDefault("."), Effect.orElseSucceed(() => "."))
  return `${home}/.local/bin/orchestrate`
})

const resolveRepo = Effect.fn("LedgerImportRuns.resolveRepo")(function* (calls: LedgerCalls["Service"], given: Option.Option<string>, cwd: string) {
  if (Option.isSome(given)) return given.value
  yield* calls.needs(["project-resolve"])
  const answer = yield* calls.call("project-resolve", { cwd })
  return yield* Option.match(decodeKey(answer), {
    onNone: () => Effect.fail(unavailable(`could not resolve project for ${cwd}`)),
    onSome: Effect.succeed,
  })
})

/** Runs the CLI import through L0's `ProcessLedgerStore.callsLayer` and formats its summary. */
export const runImportCli = Effect.fn("LedgerImportRuns.runImportCli")(function* (argv: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const parsed = yield* parseArgs(argv)
  const binary = yield* Option.match(parsed.binary, { onNone: () => defaultBinary, onSome: Effect.succeed })
  const cwd = Option.getOrElse(parsed.cwd, () => path.resolve("."))
  const runsDir = Option.getOrElse(parsed.runsDir, () => path.join(cwd, "tmp", "orchestrate"))
  const built = yield* Layer.build(ProcessLedgerStore.callsLayer({ binary, store: parsed.store, directory: cwd, journal: Option.none() }))
  const calls = Context.get(built, LedgerCalls)
  const repo = yield* resolveRepo(calls, parsed.repo, cwd)
  const summary = yield* importRunsWith(calls, { repo, runsDir })
  if (parsed.json) yield* Console.log(encodeSummary(summary))
  else yield* Console.log(`imported ${summary.runs} runs, ${summary.units} units (${summary.open} open, ${summary.landed} landed, ${summary.dropped} dropped), ${summary.documents} documents, ${summary.verifications} verifications; not imported: ${summary.notImported.length} files`)
  if (!parsed.json) for (const each of summary.notImported) yield* Console.log(`  not imported ${each.path}: ${each.why}`)
  return summary
})

const formatFailure = (err: CliUsageError | LedgerRefused | LedgerUnavailable): string => {
  if (err._tag === "CliUsageError") return err.reason
  if (err._tag === "LedgerUnavailable") return err.reason
  return refusalLine(err.refusal)
}

if (import.meta.main) {
  BunRuntime.runMain(
    Effect.scoped(runImportCli(Bun.argv.slice(2))).pipe(
      Effect.catchTags({
        CliUsageError: (err) => Console.error(formatFailure(err)).pipe(Effect.andThen(Effect.fail(err))),
        LedgerUnavailable: (err) => Console.error(formatFailure(err)).pipe(Effect.andThen(Effect.fail(err))),
        LedgerRefused: (err) => Console.error(formatFailure(err)).pipe(Effect.andThen(Effect.fail(err))),
      }),
      Effect.provide(BunServices.layer),
    ),
  )
}
