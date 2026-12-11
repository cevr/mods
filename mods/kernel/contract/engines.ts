// The cells the conformance suite runs, one column per engine. The obligations
// name a cell by its purpose and read only this table, so a new engine (the
// Luau worker) is a new column, never a change to an obligation. Every source,
// every engine-specific expected text and each expected difference lives here.
import { Config, Effect, Option, Path, Schema } from "effect"
import { PSYCHO_WORKER, WORKER } from "../worker/workers.ts"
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
  /** Returns 1, "two" and a table `{ three = 3 }` at once, where the language returns several values: each shows, in order. */
  readonly multiValue: Option.Option<{ readonly source: string; readonly display: string }>
  /** Ends on a table's missing field (`nil`), and in another cell on an empty string (`empty`): the two displays differ. */
  readonly nilAndEmpty: Option.Option<{ readonly nil: { readonly source: string; readonly display: string }; readonly empty: { readonly source: string; readonly display: string } }>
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

/** How a cell's several returned values show: each as a single value shows, separated by a tab, as print separates them. */
const MULTI_SHOWN = '1\ttwo\t{"three":3}'

/** The JSON text the `json` cell round-trips: keys in byte order, an integral number, a fraction, non-ASCII text, an empty object. */
export const JSON_TEXT = '{"a":[1,2.5,{"b":"\u00fc"}],"c":true,"e":{}}'
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const JSON_SHOWN = jsonText(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(JSON_TEXT))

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
  liveness: Option.some({ tools: ["shell"], binds: LIVENESS }),
  held: Option.some({ source: "let id; try { await tools.echo({}) } catch (error) { id = error.handle.id }; id", tool: "echo" }),
  json: { source: `JSON.stringify(JSON.parse(${jsonText(JSON_TEXT)}))`, display: JSON_SHOWN },
  // A JavaScript cell ends on one value.
  multiValue: Option.none(),
  // Bun's display is not this unit's: a missing field (undefined) shows nothing there (measured), see the follow-ups.
  nilAndEmpty: Option.none(),
}

const steps = (...list: ReadonlyArray<Schema.Json>) => jsonText(list)

/** The fake's data of every kind its store carries (JSON's): text with quotes, escapes and non-ASCII, numbers, booleans, nesting, empties. */
export const FAKE_KEPT = {
  text: 'ünï "q" \\ \n\t',
  empty: "",
  integer: 42,
  fraction: -1.5,
  large: 1e300,
  yes: true,
  no: false,
  list: [1, "two", [3, []]],
  record: { nested: { deep: {} } },
}

/**
 * The Luau data the store must carry across a restart, every kind (WORKER-CONTRACT.md "Snapshot and restore"): a
 * string with every byte, integers, a fraction, -0, NaN and the infinities, booleans, an array, a table with
 * number, boolean and string keys, nesting, a buffer, a vector, a table held twice and a cycle. `live` is a function.
 */
const LUAU_KEPT = [
  'local bytes = {} for i = 0, 255 do bytes[#bytes + 1] = string.char(i) end',
  'local shared = { "same" }',
  'kept = { text = table.concat(bytes), integer = 42, fraction = -1.5, negzero = -0, nan = 0 / 0, inf = math.huge, ninf = -math.huge, yes = true, no = false,',
  '  list = { 1, "two", { 3 } }, keys = { [1] = "a", [2.5] = "b", [true] = "c", x = { y = {} } }, buf = buffer.fromstring("raw\\0"), v = vector.create(1, 2, 3), a = shared, b = shared }',
  'kept.self = kept',
  'live = function() end',
].join("\n")

const LUAU_READ_KEPT = [
  'local bytes = {} for i = 0, 255 do bytes[#bytes + 1] = string.char(i) end',
  'return kept.text == table.concat(bytes) and kept.integer == 42 and kept.fraction == -1.5 and 1 / kept.negzero == -math.huge',
  '  and kept.nan ~= kept.nan and kept.inf == math.huge and kept.ninf == -math.huge and kept.yes == true and kept.no == false',
  '  and #kept.list == 3 and kept.list[2] == "two" and kept.list[3][1] == 3 and kept.keys[1] == "a" and kept.keys[2.5] == "b"',
  '  and kept.keys[true] == "c" and type(kept.keys.x.y) == "table" and buffer.tostring(kept.buf) == "raw\\0"',
  '  and kept.v == vector.create(1, 2, 3) and kept.a == kept.b and kept.a[1] == "same" and kept.self == kept',
].join("\n")

type Stored = Option.Option.Value<Cells["stored"]>

/** The fake's `stored` cells, which the host laws (worker/line-json-workers.test.ts) run too. */
export const FAKE_STORED: Stored = {
  source: steps({ let: "kept", value: FAKE_KEPT }, { function: "live" }),
  kept: "kept",
  live: "live",
  readKept: steps({ showVar: "kept" }),
  display: jsonText(FAKE_KEPT),
}

/** The Luau worker's `stored` cells, which the host laws run too against the real worker. */
export const LUAU_STORED: Stored = { source: LUAU_KEPT, kept: "kept", live: "live", readKept: LUAU_READ_KEPT, display: "true" }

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
  stored: Option.some(FAKE_STORED),
  liveness: Option.none(),
  held: Option.none(),
  json: { source: steps({ decode: JSON_TEXT, as: "t" }, { encode: "t", as: "text" }, { showVar: "text" }), display: JSON_SHOWN },
  multiValue: Option.some({ source: steps({ showMany: [1, "two", { three: 3 }] }), display: MULTI_SHOWN }),
  nilAndEmpty: Option.some({ nil: { source: steps({ let: "t", value: {} }, { showField: ["t", "missing"] }), display: "nil" }, empty: { source: steps({ show: "" }), display: '""' } }),
}

/**
 * The Luau worker's cells (atlas-kernel, the Ergo repository's
 * examples/atlas/cmd/atlas-kernel): tools.NAME(args) awaits a call,
 * tools.start.NAME(args) starts one and returns its handle, tools.all(handles)
 * awaits them; globals are the bindings; the clock and the seed are kernel.clock
 * and math.random's, given by open.
 */
const luauCells: Cells = {
  printAndValue: { source: 'print("hello") return 6 * 7', display: "hello\n42" },
  rawOutput: { source: 'print("raw") return 1', text: "raw\n", inDisplay: true },
  bind: { source: "answer = 41", name: "answer" },
  readBind: { source: "return answer + 1", display: "42" },
  throwAfterBind: { source: 'before = 7 error("boom")', name: "before", message: "boom" },
  readThrown: { source: "return before", display: "7" },
  callTool: { source: "local r = tools.echo({ n = 5 }) return r.n", tool: "echo", input: { n: 5 }, display: "5" },
  callFails: { source: "local ok, failed = pcall(tools.echo, { n = 0 }) return failed", tool: "echo" },
  parallel: {
    source: (count) => `local handles = {} for i = 0, ${count - 1} do handles[#handles + 1] = tools.start.echo({ i = i }) end return #tools.all(handles)`,
    tool: "echo",
  },
  unknownTool: { source: "local ok = pcall(function() return tools.missing({ n = 0 }) end) return not ok", display: "true" },
  settledValue: { source: "return { a = tools.start.echo({ n = 1 }), b = tools.start.echo({ n = 2 }) }", tool: "echo" },
  awaitForever: { source: "return tools.echo({ n = 0 })", tool: "echo" },
  // The worker reads the host's frames only while no cell computes, so a cell that never yields would hold it: the orphan awaits.
  orphan: { source: "return tools.echo({ n = 0 })", tools: ["echo"] },
  clockAndRandom: { source: 'return tostring(kernel.clock) .. " " .. tostring(math.random())' },
  attach: Option.none(),
  stored: Option.some(LUAU_STORED),
  liveness: Option.none(),
  held: Option.none(),
  // A JSON string is a Luau string literal: json.decode reads the text, json.encode writes keys in byte order.
  json: { source: `return json.encode(json.decode(${jsonText(JSON_TEXT)}))`, display: JSON_SHOWN },
  multiValue: Option.some({ source: 'return 1, "two", { three = 3 }', display: MULTI_SHOWN }),
  nilAndEmpty: Option.some({ nil: { source: "local t = {} return t.missing", display: "nil" }, empty: { source: 'return ""', display: '""' } }),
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

/** The engines. `bun` is today's worker; `fake` the line-JSON stand-in (line-json-fake.ts). */
export const ENGINES = {
  bun: {
    adapter: bunFrames,
    command: Effect.succeed(Option.some(["bun", "--config=/dev/null", "--no-env-file", WORKER])),
    cells: bunCells,
    // Measured: replaying each transcript gave the same frames and stdout; the clock and Math.random are the process's own.
    differs: { W20: [], W21: ["display"] },
  },
  psychoscript: {
    adapter: bunFrames,
    command: Effect.succeed(Option.some(["bun", "--config=/dev/null", "--no-env-file", PSYCHO_WORKER])),
    cells: psychoscriptCells,
    // As Bun: the clock and Math.random are the process's own.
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
  // The Luau worker: no command of its own, since its binary's path differs per host; KERNEL_WORKER names it.
  luau: {
    adapter: lineJson,
    command: Effect.succeed(Option.none()),
    cells: luauCells,
    // Measured: replaying each transcript gave the same frames; the clock and math.random come from open alone.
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
