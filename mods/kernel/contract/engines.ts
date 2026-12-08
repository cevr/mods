// The cells the conformance suite runs, one column per engine. The obligations
// name a cell by its purpose and read only this table, so a new engine (the
// Luau worker) is a new column, never a change to an obligation. Every source,
// every engine-specific expected text and each expected difference lives here.
import { Config, Effect, Option, Path, Schema } from "effect"
import { WORKER } from "../worker/workers.ts"
import type { Adapter } from "./adapter.ts"
import { bunFrames } from "./bun-frames.ts"
import { lineJson } from "./line-json.ts"

export interface Cells {
  /** Prints "hello", then ends on the value 42. */
  readonly printAndValue: { readonly source: string; readonly display: string }
  /** Writes `text` as output outside the display's console, when the engine has such a channel (`inDisplay` false). */
  readonly rawOutput: { readonly source: string; readonly text: string; readonly inDisplay: boolean }
  /** Binds `name` to 41. */
  readonly bind: { readonly source: string; readonly name: string }
  /** Ends on that binding plus one. */
  readonly readBind: { readonly source: string; readonly display: string }
  /** Binds `name` to 7, then fails with `message`. */
  readonly throwAfterBind: { readonly source: string; readonly name: string; readonly message: string }
  /** Ends on that binding. */
  readonly readThrown: { readonly source: string; readonly display: string }
  /** Calls `tool` with `input`, ends on its result's `n`. */
  readonly callTool: { readonly source: string; readonly tool: string; readonly input: Schema.Json; readonly display: string }
  /** Calls `tool`, catches its failure, ends on the failure's message. */
  readonly callFails: { readonly source: string; readonly tool: string }
  /** Starts `count` calls of `tool` (input `{ i }`) at once, awaits all, ends on their count. */
  readonly parallel: { readonly source: (count: number) => string; readonly tool: string }
  /** Calls a tool the listing lacks and catches it: ends on `display`. */
  readonly unknownTool: { readonly source: string; readonly display: string }
  /** Ends on the results of two calls of `tool` left pending in the value (inputs `{ n: 1 }`, `{ n: 2 }`). */
  readonly settledValue: { readonly source: string; readonly tool: string }
  /** Awaits one call of `tool` that is never answered. */
  readonly awaitForever: { readonly source: string; readonly tool: string }
  /** Runs while its host dies: a computation that never yields where the engine can, else `awaitForever`. */
  readonly orphan: { readonly source: string; readonly tools: ReadonlyArray<string> }
  /** Ends on the clock and a random number, as the cell sees them. */
  readonly clockAndRandom: { readonly source: string }
  /** Attaches a.png, b.png, then a.png again. */
  readonly attach: Option.Option<{ readonly source: string; readonly files: ReadonlyArray<string> }>
  /** Binds `kept` to plain data and `live` to something the store cannot carry; `readKept` ends on the data. */
  readonly stored: Option.Option<{ readonly source: string; readonly kept: string; readonly live: string; readonly readKept: string; readonly display: string }>
  /** Awaits a call of `tool` the host answers as still running, and ends on the handle's id. */
  readonly held: Option.Option<{ readonly source: string; readonly tool: string }>
}

/** One engine: its protocol, the command that starts it unless `KERNEL_WORKER` names another, its cells, and what it is known to break. */
export interface Engine {
  readonly adapter: Adapter
  readonly command: Effect.Effect<Option.Option<ReadonlyArray<string>>, never, Path.Path>
  readonly cells: Cells
  /** Per obligation, the differences the engine is recorded to have (W20, W21). */
  readonly differs: { readonly W20: ReadonlyArray<string>; readonly W21: ReadonlyArray<string> }
}

const bunCells: Cells = {
  printAndValue: { source: 'console.log("hello"); 6 * 7', display: "hello\n42" },
  rawOutput: { source: 'process.stdout.write("raw\\n"); 1', text: "raw\n", inDisplay: false },
  bind: { source: "let answer = 41", name: "answer" },
  readBind: { source: "answer + 1", display: "42" },
  throwAfterBind: { source: 'let before = 7; throw new Error("boom")', name: "before", message: "boom" },
  readThrown: { source: "before", display: "7" },
  callTool: { source: "(await tools.echo({ n: 5 })).n", tool: "echo", input: { n: 5 }, display: "5" },
  callFails: { source: "let failed; try { await tools.echo({}) } catch (error) { failed = error.message }; failed", tool: "echo" },
  parallel: {
    source: (count) => `const all = Array.from({ length: ${count} }, (_, i) => tools.echo({ i })); (await Promise.all(all)).length`,
    tool: "echo",
  },
  unknownTool: { source: "let threw = false; try { await tools.missing({}) } catch { threw = true }; threw", display: "true" },
  settledValue: { source: "({ a: tools.echo({ n: 1 }), b: tools.echo({ n: 2 }) })", tool: "echo" },
  awaitForever: { source: "await tools.echo({})", tool: "echo" },
  orphan: { source: "for (;;) {}", tools: [] },
  clockAndRandom: { source: "`${Date.now()} ${Math.random()}`" },
  attach: Option.some({ source: 'attach("a.png", "b.png", "a.png")', files: ["a.png", "b.png"] }),
  stored: Option.some({ source: "let kept = { list: [1, 2] }; let live = new Promise(() => {})", kept: "kept", live: "live", readKept: "kept.list.join(',')", display: "1,2" }),
  held: Option.some({ source: "let id; try { await tools.echo({}) } catch (error) { id = error.handle.id }; id", tool: "echo" }),
}

const encodeSteps = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const steps = (...list: ReadonlyArray<Schema.Json>) => encodeSteps(list)

const fakeCells: Cells = {
  printAndValue: { source: steps({ print: "hello" }, { show: 42 }), display: "hello\n42" },
  rawOutput: { source: steps({ print: "raw" }, { show: 1 }), text: "raw\n", inDisplay: true },
  bind: { source: steps({ let: "answer", value: 41 }), name: "answer" },
  readBind: { source: steps({ let: "next", plus: ["answer", 1] }, { showVar: "next" }), display: "42" },
  throwAfterBind: { source: steps({ let: "before", value: 7 }, { throw: "boom" }), name: "before", message: "boom" },
  readThrown: { source: steps({ showVar: "before" }), display: "7" },
  callTool: { source: steps({ call: "echo", input: { n: 5 }, as: "r" }, { showField: ["r", "n"] }), tool: "echo", input: { n: 5 }, display: "5" },
  callFails: { source: steps({ call: "echo", input: {}, as: "failed", onError: "message" }, { showVar: "failed" }), tool: "echo" },
  parallel: { source: (count) => steps({ fanout: "echo", count, as: "n" }, { showVar: "n" }), tool: "echo" },
  unknownTool: { source: steps({ call: "missing", input: {}, as: "threw", onError: "flag" }, { showVar: "threw" }), display: "true" },
  settledValue: { source: steps({ gather: "echo", inputs: [{ n: 1 }, { n: 2 }] }), tool: "echo" },
  awaitForever: { source: steps({ call: "echo", input: {}, as: "never" }), tool: "echo" },
  orphan: { source: steps({ call: "echo", input: {}, as: "never" }), tools: ["echo"] },
  clockAndRandom: { source: steps({ now: "t" }, { random: "r" }, { showVars: ["t", "r"] }) },
  attach: Option.none(),
  stored: Option.none(),
  held: Option.none(),
}

/** The engines. `bun` is today's worker; `fake` the line-JSON stand-in (line-json-fake.ts). */
export const ENGINES = {
  bun: {
    adapter: bunFrames,
    command: Effect.succeed(Option.some(["bun", "--config=/dev/null", "--no-env-file", WORKER])),
    cells: bunCells,
    // Measured: replaying each transcript gave the same frames and stdout; the clock and Math.random are the process's own.
    differs: { W20: [], W21: ["display"] },
  },
  fake: {
    adapter: lineJson,
    command: Effect.gen(function* () {
      const path = yield* Path.Path
      return Option.some(["bun", yield* path.fromFileUrl(new URL("./line-json-fake.ts", import.meta.url))])
    }).pipe(Effect.orDie),
    cells: fakeCells,
    differs: { W20: [], W21: [] },
  },
} satisfies Readonly<Record<string, Engine>>

export type EngineName = keyof typeof ENGINES

const Argv = Schema.fromJsonString(Schema.Array(Schema.String))

/**
 * The command for `engine`: `KERNEL_WORKER` (a JSON array: the program and its arguments) when
 * `KERNEL_WORKER_ENGINE` names this engine, else the engine's own.
 */
export const commandOf = (name: EngineName) =>
  Effect.gen(function* () {
    const chosen = yield* Config.option(Config.String("KERNEL_WORKER_ENGINE"))
    const argv = yield* Config.option(Config.schema(Argv, "KERNEL_WORKER"))
    if (Option.contains(chosen, name) && Option.isSome(argv)) return argv
    return yield* ENGINES[name].command
  }).pipe(Effect.orDie)
