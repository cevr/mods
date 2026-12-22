// A cell's code that is correct in Node is correct here: an undefined field of a tool's input is dropped as
// JSON.stringify drops it, and node:fs does what Bun's own does, but for a recursive removal outside the host's
// temporary directory. Each law runs its cells through the real host (workers.ts); what Bun itself does is asked of a
// second worker, the Bun engine's, whose cells run on Bun's own globals.
import { describe, expect } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Arbitrary, Context, Effect, FileSystem, Layer, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "../frame.ts"
import { Workers, type Cell } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"
import { localTestProcess } from "../../../tests/scratch.ts"

const session = KernelSessionId.make("ses_psycho_node")
const none: Cell["call"] = () => Effect.fail(new CallFailed({ message: "no tools in this test" }))
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** A worker of each engine, both with `root`/work as their directory and `root`/tmp as the temporary one, made here. */
const engines = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "kernel-node-" }))
  yield* fs.makeDirectory(`${root}/work`)
  yield* fs.makeDirectory(`${root}/tmp`)
  const runtime = `${root}/runtime`
  yield* fs.writeFileString(runtime, `#!/bin/sh\nTMPDIR='${root}/tmp' exec '${localTestProcess.execPath}' "$@"\n`, { mode: 0o755 })
  const started = (program: string) =>
    Effect.gen(function* () {
      const workers = Context.get(yield* Layer.build(ProcessWorkers.layer({ program, timeoutMs: 20_000, runtime })), Workers)
      yield* workers.start(session, `${root}/work`)
      return (source: string, tools: Cell["tools"] = [], call: Cell["call"] = none) =>
        Effect.map(workers.evaluate(session, { source, tools, call }), (result) => result.display)
    })
  return { fs, root, shows: yield* started(ProcessWorkers.PSYCHO_WORKER), onBun: yield* started(ProcessWorkers.WORKER) }
})

/** Checks `property` over 150 generated values from a fixed seed; a failure shows the smallest value that breaks it. */
const holds = <S extends Schema.Constraint, E, R>(schema: S, property: (value: S["Type"]) => Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    const result = yield* Arbitrary.checkEffect(Arbitrary.schema(schema), property, { runs: 150, seed: 21 })
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
  })

// ── a tool's input ──────────────────────────────────────────────────────────

const Leaf = Schema.Struct({ kind: Schema.Literal("leaf"), value: Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]) })
const Hole = Schema.Union([Schema.Struct({ kind: Schema.Literal("undefined") }), Schema.Struct({ kind: Schema.Literal("function") })])
/** A field's name: any but `__proto__`, which psychoscript sets as the prototype when an object crosses to the host. */
const Key = Schema.String.check(Schema.makeFilter((key) => key !== "__proto__"))
/** A generated input: JSON with undefined and functions placed among its fields and items. */
type Input =
  | typeof Leaf.Type
  | typeof Hole.Type
  | { readonly kind: "list"; readonly items: ReadonlyArray<Input> }
  | { readonly kind: "record"; readonly fields: { readonly [key: string]: Input } }
const Input: Schema.Codec<Input> = Schema.Union([
  Leaf,
  Hole,
  Schema.Struct({ kind: Schema.Literal("list"), items: Schema.Array(Schema.suspend(() => Input)) }),
  Schema.Struct({ kind: Schema.Literal("record"), fields: Schema.Record(Key, Schema.suspend(() => Input)) }),
])

/** The input as a cell writes it. */
const sourceOf = (input: Input): string => {
  if (input.kind === "leaf") return jsonText(input.value)
  if (input.kind === "undefined") return "undefined"
  if (input.kind === "function") return "() => 1"
  if (input.kind === "list") return `[${input.items.map(sourceOf).join(", ")}]`
  return `{ ${Object.entries(input.fields).map(([key, field]) => `[${jsonText(key)}]: ${sourceOf(field)}`).join(", ")} }`
}
const fieldAt = (path: string, key: string) => {
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return `${path}.${key}`
  return `${path}[${jsonText(key)}]`
}
/** The paths of the functions in the input, as source. */
const functionsIn = (input: Input, path: string): ReadonlyArray<string> => {
  if (input.kind === "function") return [path]
  if (input.kind === "list") return input.items.flatMap((item, index) => functionsIn(item, `${path}[${index}]`))
  if (input.kind === "record") return Object.entries(input.fields).flatMap(([key, field]) => functionsIn(field, fieldAt(path, key)))
  return []
}

const TOOLS: Cell["tools"] = [{ id: "echo", description: "answers its input" }, { id: "shell", description: "runs commands" }]
/** A tool that keeps what each call gave it, as the text that crossed, and answers `answer`. */
const keeps = (into: Array<string>, answer: Json): Cell["call"] => (_name, input) =>
  Effect.sync(() => {
    into.push(jsonText(input))
    return answer
  })

describe("a tool's input", () => {
  it.scopedLive.layer(BunServices.layer)("crosses as JSON.stringify writes it, undefined fields dropped; one that holds a function is refused at its path", () =>
    Effect.gen(function* () {
      const { shows, onBun } = yield* engines
      yield* holds(Schema.Record(Key, Input), (fields) =>
        Effect.gen(function* () {
          const input: Input = { kind: "record", fields }
          const got: Array<string> = []
          const shown = yield* shows(`await tools.echo(${sourceOf(input)})`, TOOLS, keeps(got, ""))
          const functions = functionsIn(input, "input")
          if (functions.length > 0) return got.length === 0 && functions.some((path) => shown.includes(`TypeError: tools.echo: ${path} is a function`))
          return got.length === 1 && got[0] === (yield* onBun(`JSON.stringify(${sourceOf(input)})`))
        }),
      )
    }), 60_000)

  it.scopedLive.layer(BunServices.layer)("reaches a tool with its own handle, and names what else is not JSON", () =>
    Effect.gen(function* () {
      const { shows } = yield* engines
      const got: Array<string> = []
      const exited = { id: "sh_1", state: "exited", exitCode: 0, pid: 1, runtimeMs: 1, next: 0, truncated: false, output: "ok" }
      yield* shows('const opts = {}; (await tools.shell({ command: "true", workdir: opts.workdir })).output', TOOLS, keeps(got, exited))
      expect(got).toEqual(['{"command":"true"}'])
      const refusal = (input: string) => shows(`await tools.echo(${input})`, TOOLS)
      expect(yield* refusal("{ n: 0 / 0 }")).toBe("TypeError: tools.echo: input.n is NaN, which is not JSON")
      expect(yield* refusal("{ at: [new Date(0)] }")).toBe("TypeError: tools.echo: input.at[0] is a Date, which is not JSON")
      expect(yield* refusal("{ it: [1, Symbol.iterator] }")).toBe("TypeError: tools.echo: input.it[1] is a symbol, which is not JSON")
      expect(yield* refusal('{ "a b": { big: 1n } }')).toBe('TypeError: tools.echo: input["a b"].big is a bigint, which is not JSON')
    }))
})

// ── node:fs ─────────────────────────────────────────────────────────────────

/** The paths the steps use: a file, a directory and what is in it, two links, and the first two directories mkdtemp makes. */
const Place = Schema.Literals(["a", "b", "d", "d/x", "d/e", "link", "link/x", "nowhere", "#0", "#0/x", "#1"])
const Step = Schema.Union([
  Schema.Struct({ op: Schema.Literal("writeFile"), path: Place, text: Schema.Literals(["one", "two"]) }),
  Schema.Struct({ op: Schema.Literals(["copyFile", "rename"]), path: Place, to: Place }),
  Schema.Struct({ op: Schema.Literals(["unlink", "exists", "realpath", "access", "lstat", "mkdir"]), path: Place }),
  Schema.Struct({ op: Schema.Literal("rm"), path: Place, options: Schema.Struct({ recursive: Schema.Boolean, force: Schema.Boolean }) }),
  Schema.Struct({ op: Schema.Literal("mkdtemp"), path: Schema.Literals(["t-", "d/t-", "nowhere/t-"]) }),
])
const Steps = Schema.Array(Schema.Struct({ step: Step, sync: Schema.Boolean })).check(Schema.isMaxLength(20))
const stepsText = Schema.encodeSync(Schema.fromJsonString(Steps))

/**
 * A cell of either engine that binds `play`: it runs steps in `root` and answers each one's answer, or that it threw.
 * A path mkdtemp made is told by its number (`#0`), for its suffix is random.
 */
const PLAY = String.raw`import * as fs from "node:fs";
const play = async (root, steps) => {
  const made = [];
  const at = (path) => root + "/" + path.replace(/^#(\d)/, (_, n) => made[n] ?? "unmade");
  const told = (value) => made.reduce((text, name, n) => text.split(name).join("#" + n), String(value ?? "nothing").split(root).join(""));
  const run = async ({ step, sync }) => {
    const call = (...args) => sync || step.op === "exists" ? fs[step.op + "Sync"](...args) : fs.promises[step.op](...args);
    if (step.op === "writeFile") return call(at(step.path), step.text);
    if (step.op === "copyFile" || step.op === "rename") return call(at(step.path), at(step.to));
    if (step.op === "rm") return call(at(step.path), step.options);
    const answer = await call(at(step.path));
    if (step.op === "lstat") return [answer.isFile(), answer.isDirectory(), answer.isSymbolicLink()].join();
    if (step.op === "mkdtemp") made.push(answer.slice(root.length + 1));
    return answer;
  };
  const answers = [];
  for (const each of steps) {
    try { answers.push(told(await run(each))) } catch { answers.push("threw") }
  }
  return JSON.stringify({ answers, made });
};`
/** A Bun cell that binds `seed` (a file, a directory with one, a link to it and a link to nothing) and `treeOf`. */
const TREES = String.raw`import * as fs from "node:fs";
const seed = (root) => {
  fs.mkdirSync(root + "/d", { recursive: true });
  fs.writeFileSync(root + "/a", "seed a");
  fs.writeFileSync(root + "/d/x", "seed x");
  fs.symlinkSync("d", root + "/link");
  fs.symlinkSync("gone", root + "/nowhere");
};
const treeOf = (root, made) => {
  const named = (path) => made.reduce((text, name, n) => text.split(name.split("/").pop()).join("#" + n), path);
  return JSON.stringify(fs.readdirSync(root, { recursive: true }).map((path) => {
    const stat = fs.lstatSync(root + "/" + path);
    if (stat.isSymbolicLink()) return named(path) + " -> " + fs.readlinkSync(root + "/" + path);
    return named(path) + (stat.isFile() ? ": " + fs.readFileSync(root + "/" + path, "utf8") : "/");
  }).sort());
};`
const Played = Schema.Struct({ answers: Schema.Array(Schema.String), made: Schema.Array(Schema.String) })
const decodePlayed = Schema.decodeUnknownEffect(Schema.fromJsonString(Played))

describe("node:fs in a cell", () => {
  it.scopedLive.layer(BunServices.layer)("answers and leaves the same tree as Bun's own, over random steps", () =>
    Effect.gen(function* () {
      const { root, shows, onBun } = yield* engines
      yield* shows(PLAY)
      yield* onBun(PLAY)
      yield* onBun(TREES)
      let runs = 0
      /** The steps run by one engine in a fresh directory: the answers, and the tree they left. */
      const played = (engine: typeof shows, name: string, steps: typeof Steps.Type) =>
        Effect.gen(function* () {
          const dir = jsonText(`${root}/tmp/${name}`)
          yield* onBun(`seed(${dir})`)
          const { answers, made } = yield* decodePlayed(yield* engine(`await play(${dir}, ${stepsText(steps)})`))
          return jsonText([answers, yield* onBun(`treeOf(${dir}, ${jsonText(made)})`)])
        })
      yield* holds(Steps, (steps) =>
        Effect.gen(function* () {
          const run = ++runs
          return (yield* played(shows, `cell-${run}`, steps)) === (yield* played(onBun, `bun-${run}`, steps))
        }),
      )
    }), 60_000)

  it.scopedLive.layer(BunServices.layer)("removes a tree only under the temporary directory, links resolved", () =>
    Effect.gen(function* () {
      const { fs, root, shows } = yield* engines
      yield* shows('import { rmSync } from "node:fs"; import { rm } from "node:fs/promises"')
      const remove = (path: string) => shows(`rmSync(${jsonText(`${root}/${path}`)}, { recursive: true, force: true })`)
      yield* fs.makeDirectory(`${root}/out/kept`, { recursive: true })
      yield* fs.makeDirectory(`${root}/tmp/gone/deep`, { recursive: true })
      yield* fs.symlink(`${root}/out`, `${root}/tmp/exit`)
      yield* fs.symlink(`${root}/tmp/gone`, `${root}/out/entry`)
      for (const path of ["out", "out/kept", "tmp/exit", "tmp/exit/kept", "out/entry", "tmp"]) {
        expect(yield* remove(path)).toContain("use tools.shell")
        expect(yield* fs.exists(`${root}/${path}`)).toBe(true)
      }
      expect(yield* shows('await rm("../out", { recursive: true })')).toContain("use tools.shell")
      expect(yield* fs.exists(`${root}/out/kept`)).toBe(true)
      yield* remove("tmp/gone")
      expect(yield* fs.exists(`${root}/tmp/gone`)).toBe(false)
      // Nothing there: force says nothing, as in Node.
      expect(yield* remove("out/never")).toBe("")
    }))

  it.scopedLive.layer(BunServices.layer)("a function a cell lacks says so by name, with those there are", () =>
    Effect.gen(function* () {
      const { shows } = yield* engines
      const lacking = yield* shows('import { cpSync } from "node:fs"; cpSync("a", "b")')
      expect(lacking).toContain("node:fs has no cpSync in a cell")
      expect(lacking).toContain("copyFileSync, existsSync")
      expect(yield* shows('import { existsSync } from "node:fs/promises"; existsSync("a")')).toContain("node:fs/promises has no existsSync in a cell. It has: access, appendFile, copyFile")
    }))

  it.scopedLive.layer(BunServices.layer)("access and copyFile take the modes they can keep, and refuse the others", () =>
    Effect.gen(function* () {
      const { fs, root, shows } = yield* engines
      yield* fs.writeFileString(`${root}/work/shut`, "", { mode: 0o400 })
      const tried = (call: string) => shows(`import * as fs from "node:fs"; ${call}; "done"`)
      expect(yield* tried('fs.accessSync("shut", fs.constants.R_OK)')).toBe("done")
      expect(yield* tried('fs.accessSync("shut", fs.constants.W_OK)')).toContain("PermissionDenied")
      expect(yield* tried('fs.accessSync("shut", fs.constants.X_OK)')).toContain("cannot check X_OK")
      expect(yield* tried('fs.copyFileSync("shut", "other", fs.constants.COPYFILE_EXCL)')).toContain("COPYFILE_EXCL")
      expect(yield* fs.exists(`${root}/work/other`)).toBe(false)
    }))
})
