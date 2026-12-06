// The runner's dry mode: an eval input run as written, except that the model is the scripted one (scenarios/runner's
// model server behind the relay) and the run's output goes to `--out`. Every replicate dir is made, its system text
// dumped and its transcript exported, as a real run makes them, with no provider call. `--map from=to` rewrites a path
// prefix in every string of the input (another host's repository, fork or plugin folder, as this host holds them).
//
//   bun scripts/text-eval/dry.ts --input <input.json> --out <dir> [--map <from>=<to>]… [--no-wrapper] [--only <task>[/<condition>[/<n>]]] [--concurrency N] [--replicates N]
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { modelServer } from "../../scenarios/runner/server.ts"
import { simProvider } from "../../testbeds/gamut/gamut.ts"
import { Input } from "./spec.ts"
import { runStep } from "./steps.ts"

/** The input's JSON text with each string that starts with `from` starting with `to` instead (a path with no quote or backslash in it, as JSON holds it as is). */
export const mapped = (text: string, maps: ReadonlyArray<readonly [string, string]>): string =>
  maps.reduce((each, [from, to]) => each.replaceAll(`"${from}`, `"${to}`), text)

const decodeInput = Schema.decodeUnknownEffect(Schema.fromJsonString(Input))
const encodeInput = Schema.encodeSync(Schema.fromJsonString(Input))

const dry = Command.make(
  "dry",
  {
    input: Flag.String("input").pipe(Flag.withDescription("The eval's input file (spec.ts Input)")),
    out: Flag.String("out").pipe(Flag.withDescription("Where the dry run's input copy and runs go")),
    map: Flag.String("map").pipe(Flag.withDescription("from=to: a path prefix rewritten in every string of the input"), Flag.atLeast(0)),
    only: Flag.String("only").pipe(Flag.withDescription("A task, task/condition or task/condition/n"), Flag.optional),
    concurrency: Flag.Int("concurrency").pipe(Flag.withDefault(1)),
    noWrapper: Flag.Boolean("no-wrapper").pipe(Flag.withDescription("Drop each task's wrapper (a Linux scope, on a host with none)"), Flag.withDefault(false)),
    replicates: Flag.Int("replicates").pipe(Flag.withDescription("Replicates per condition (default: the input's)"), Flag.optional),
  },
  Effect.fn("textEval.dry")(function* (flags) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const out = path.resolve(flags.out)
    const maps = flags.map.flatMap((each) => Arr.filter([[each.slice(0, each.indexOf("=")), each.slice(each.indexOf("=") + 1)] as const], () => each.includes("=")))
    const written = yield* decodeInput(mapped(yield* fs.readFileString(flags.input), maps))
    const model = yield* modelServer
    const input: Input = {
      ...written,
      model: "sim/sim-model",
      providers: { sim: simProvider(1) },
      relay: { provider: "sim", upstream: `http://127.0.0.1:${model.port}/v1` },
      replicates: Option.getOrElse(flags.replicates, () => written.replicates),
      out: `${out}/eval`,
      tasks: written.tasks.map(({ wrapper, ...task }) => Option.match(Option.liftPredicate(wrapper, () => !flags.noWrapper), { onNone: () => task, onSome: (kept) => ({ ...task, wrapper: kept }) })),
    }
    yield* fs.makeDirectory(out, { recursive: true })
    yield* fs.writeFileString(`${out}/input.json`, `${encodeInput(input)}\n`)
    const records = yield* runStep(`${out}/input.json`, flags.only, Option.none(), flags.concurrency, false)
    yield* Console.log(
      records
        .map((record) => [record.task, record.condition, record.replicate, `turns ${record.turns}`, `run ${record.runExit}`, `setup ${record.setupExit}`, `acceptance ${record.acceptanceExit}`, `pluginErrors ${record.pluginErrors}`, `home files ${record.files.filter((file) => file.startsWith("~/")).length}`].join("\t"))
        .join("\n"),
    )
  }, Effect.scoped),
)

if (import.meta.main)
  BunRuntime.runMain(Command.run(dry, { version: "1.0.0" }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))))
