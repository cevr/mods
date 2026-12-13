// The cells the conformance suite runs, one column per engine. The obligations
// name a cell by its purpose and read only this table, so a new engine is a new
// column, never a change to an obligation. Every source,
// every engine-specific expected text and each expected difference lives here.
import { Config, Effect, Option, Schema } from "effect"
import { PSYCHO_WORKER, WORKER } from "../worker/workers.ts"
import type { Adapter } from "./adapter.ts"
import { bunFrames } from "./bun-frames.ts"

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
  /**
   * W13's liveness table: bindings of each kind a restart may not bring back alive, each made by `make` and used by
   * `use` (a cell that ends on what the use gave, a hang shown within a second), with `tools` listed and answered as
   * a shell tool. None where the store's kinds are only data: the `stored` cell asks it.
   */
  readonly liveness: Option.Option<{ readonly tools: ReadonlyArray<string>; readonly binds: ReadonlyArray<{ readonly name: string; readonly make: string; readonly use: string }> }>
  /** Awaits a call of `tool` the host answers as still running, and ends on the handle's id. */
  readonly held: Option.Option<{ readonly source: string; readonly tool: string }>
  /** Decodes JSON_TEXT inside the cell and ends on the value encoded back as JSON: `display`, JSON_TEXT itself. */
  readonly json: { readonly source: string; readonly display: string }
}

/** A use that ends on how `expr` settled, or "hangs" past a second. */
const race = (expr: string) =>
  `await Promise.race([(${expr}).then((v) => "settled: " + JSON.stringify(v), (e) => "rejected: " + e.name), new Promise((r) => setTimeout(() => r("hangs"), 1000))])`

/** W13's liveness table on Bun's cells: each kind the restart probe found (closures to calls in flight). */
const LIVENESS = [
  { name: "inc", make: "let count = 0; const inc = () => ++count; inc()", use: "inc()" },
  { name: "acc", make: "class Acc { n = 1; get twice() { return this.n * 2 } add() { this.n++; return this } }; const acc = new Acc().add()", use: "[acc instanceof Acc, acc.add().twice]" },
  { name: "g", make: "function* gen() { yield 1; yield 2; yield 3 }; const g = gen(); g.next()", use: "g.next().value" },
  { name: "kept", make: "const kept = { list: [1, 2], when: new Date(0), m: new Map([[1, 'a']]) }", use: "[kept.list.join(','), kept.when.getTime(), kept.m.get(1)]" },
  { name: "forever", make: "const forever = new Promise(() => {})", use: race("forever") },
  { name: "later", make: "const later = Promise.resolve(7)", use: race("later") },
  { name: "timer", make: "const timer = new Promise((r) => setTimeout(() => r('rang'), 200))", use: race("timer") },
  { name: "sh", make: "const sh = await tools.shell({ command: 'x' })", use: "[sh.id, sh.output, (await sh.wait()).output, sh.state]" },
  { name: "readSh", make: "const readSh = async () => (await sh.refresh()).state", use: "await readSh()" },
  { name: "it", make: "async function* ag() { yield 'a'; yield 'b' }; const it = ag(); await it.next()", use: "(await it.next()).value" },
  // Each use reads a copy of the body, so the body stays unread for the next use and the restore.
  { name: "resp", make: "const resp = await fetch('data:text/plain,hello')", use: race("resp.clone().text()") },
  { name: "readResp", make: "const readResp = () => resp.clone().text()", use: race("readResp()") },
  { name: "unanswered", make: "const unanswered = tools.shell({ command: 'y' })", use: race("unanswered.then((h) => h.id)") },
]

/** The JSON text the `json` cell round-trips: keys in byte order, an integral number, a fraction, non-ASCII text, an empty object. */
export const JSON_TEXT = '{"a":[1,2.5,{"b":"\u00fc"}],"c":true,"e":{}}'
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const JSON_SHOWN = jsonText(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(JSON_TEXT))

/** One engine: its protocol, the command that starts its worker, its cells, and what it is known to break. */
export interface Engine {
  readonly adapter: Adapter
  readonly command: ReadonlyArray<string>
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
  liveness: Option.some({ tools: ["shell"], binds: LIVENESS }),
  held: Option.some({ source: "let id; try { await tools.echo({}) } catch (error) { id = error.handle.id }; id", tool: "echo" }),
  json: { source: `JSON.stringify(JSON.parse(${jsonText(JSON_TEXT)}))`, display: JSON_SHOWN },
}

/**
 * The psychoscript worker (worker/psycho-program.ts): Bun's frames and host, its cells in a psychoscript session. The
 * cells are Bun's, word for word: the same TypeScript, the same tools surface, the same `stored` cell.
 */
const psychoscriptCells: Cells = bunCells

/**
 * The psychoscript build this column last passed on: its version (exact, as mods/kernel/package.json pins it) and the
 * build hash its snapshots carry. worker/psycho-pin.test.ts fails when the installed engine is another, so an upgrade
 * changes these only together with a green `bun test mods/kernel/contract` on the new build.
 */
export const PSYCHOSCRIPT_CHECKED = { version: "0.17.0", build: "e0febec91949bea7" } as const

/** The engines: Bun's worker and psychoscript's, each its own program over the same frames (bun-frames.ts). */
export const ENGINES = {
  bun: {
    adapter: bunFrames,
    command: ["bun", "--config=/dev/null", "--no-env-file", WORKER],
    cells: bunCells,
    // Measured: replaying each transcript gave the same frames and stdout; the clock and Math.random are the process's own.
    differs: { W20: [], W21: ["display"] },
  },
  psychoscript: {
    adapter: bunFrames,
    command: ["bun", "--config=/dev/null", "--no-env-file", PSYCHO_WORKER],
    cells: psychoscriptCells,
    // As Bun: the clock and Math.random are the process's own.
    differs: { W20: [], W21: ["display"] },
  },
} satisfies Readonly<Record<string, Engine>>

export type EngineName = keyof typeof ENGINES

/**
 * The one line a contract run fails with when its environment still names an outside worker: `KERNEL_WORKER_ENGINE`
 * naming Luau, or `KERNEL_WORKER` (an outside worker binary for any column). Both left with Luau: no column takes an
 * outside binary now, and running the engines' own workers instead would pass unannounced.
 */
export const outsideWorkerOf = (engine: Option.Option<string>, worker: Option.Option<string>): Option.Option<string> => {
  const engines = Object.keys(ENGINES).join(", ")
  if (Option.contains(engine, "luau")) return Option.some(`Luau was retired; the engines are ${engines}`)
  if (Option.isSome(engine) || Option.isSome(worker))
    return Option.some(`KERNEL_WORKER: outside workers were retired with Luau (the line-JSON contract, last held at 00c95d0f); the engines are ${engines}, each run as its own program`)
  return Option.none()
}

/** `outsideWorkerOf` this process's environment, an empty variable as unset. */
export const outsideWorker = Effect.gen(function* () {
  const set = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.filter((text) => text !== "")))
  return outsideWorkerOf(yield* set("KERNEL_WORKER_ENGINE"), yield* set("KERNEL_WORKER"))
}).pipe(Effect.orDie)
