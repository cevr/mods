/**
 * The psychoscript engine behind today's worker boundary (frame.ts on fd 3 and 4): the same frame loop as the Bun
 * worker (program.ts `runWorker`), with cells run by a psychoscript `experimental.session()` instead of Bun's realm.
 * Spike only: chosen by the kernel's `engine: "psychoscript"` option, never by default.
 *
 * - A cell is TypeScript: Bun's transpiler strips its types, and the last expression statement is shown
 *   (`__kernelShow`), its promise and the promises one level inside it awaited, as Bun's worker does.
 * - Top-level `let`, `const`, `var`, `function` and `class` live in the session; a bare `x = 1` lands on its
 *   `globalThis` (`undeclaredAssignment: "create"`).
 * - `tools` is a program object rebuilt from each cell's listing (PRELUDE); every call goes through Bun's own
 *   `makeTools` in this process, so held calls (StillRunning with `.handle`), shell, subagent and call handles,
 *   `tools.start`, `tools.docs` and `docs.search` are the Bun worker's. A live handle crosses as an object whose
 *   data are getters over the live one and whose methods are host functions; it survives a restart (`liveCodec`).
 * - A snapshot is the whole session (`session.save()`), carried by one binding; functions, closures, classes and
 *   promises come back with it.
 * - The compute limit is the host's (it pauses while calls run); the VM yields to this process's loop, so a cut is
 *   heard while a cell computes, and `MAX_WORKER_RSS_BYTES` stops a cell whose process grows past it.
 *
 * @module
 */
import { Host as Psycho, Runtime, StreamingResponse, toBytes } from "psychoscript"
import { parseSync } from "oxc-parser"
import { dirname, basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import * as fs from "node:fs"
import type { Evaluation, Json, Listing, Snapshot, SnapshotBinding, Withheld } from "../frame.ts"
import { MAX_ATTACHMENTS_PER_CELL, MAX_BINDING_BYTES, MAX_CALLS_PER_CELL, MAX_DISPLAY_CHARS, MAX_DISPLAY_HEAD_CHARS, MAX_SOURCE_CHARS } from "../limits.ts"
import { makeBoundedOutput } from "../output.ts"
import { notHere, reasonFor } from "../tools.ts"
import { errorText, jsonInput, makeAttach, makeTools, toolPath, type Evaluator, type Host, type Ledger, type Mark } from "./program.ts"
import { Option } from "effect"

/** The psychoscript build the snapshots are written in: a restore into another build fails, and its bindings are lost. */
export const PSYCHOSCRIPT_VERSION = "0.17.0"

/** The process size past which the running cell is stopped: the stand-in for a heap limit the engine does not have. */
export const MAX_WORKER_RSS_BYTES = 1024 * 1024 * 1024

/** The namespaces a tool path holds beside its tool, as program.ts `makeTools` gives them. */
const NAMESPACES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["shell", ["handle", "list"]],
  ["subagent", ["handle", "list"]],
  ["handles", ["handle", "list"]],
]

/** Keys a live handle's methods never cross as: JavaScript reads them on its own. */
const NOT_METHODS = new Set(["constructor", "toJSON", "toString", "valueOf", "then", "inspect"])
/** Fields a handle gains as it runs (shell-handle.ts, call-handle.ts, subagent-handle.ts): a getter each, from the start. */
const LATER_FIELDS = ["exitCode", "signal", "timedOut", "backgrounded", "value", "error", "message", "note"]

/** A live handle's method, as the lifting calls it. */
type Method = (this: object, ...args: ReadonlyArray<unknown>) => unknown
const callMethod = (target: object, name: string, args: ReadonlyArray<unknown>) => (Reflect.get(target, name) as Method).call(target, ...args)

const methodsOf = (value: object): ReadonlyArray<string> => {
  const names = new Set<string>()
  for (let at: object | null = value; at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at))
    for (const key of Object.getOwnPropertyNames(at)) {
      if (NOT_METHODS.has(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(at, key)
      if (descriptor !== undefined && typeof descriptor.value === "function") names.add(key)
    }
  return [...names]
}
const isLive = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value) && methodsOf(value).length > 0
const dataOf = (value: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => typeof each !== "function"))

/** What a value the host made is in the program: data as it is, a live handle as getters over it and host methods. */
const makeLifting = (revive: (id: string) => Promise<object>) => {
  const hostOf = new WeakMap<object, object>()
  const lift = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(lift)
    if (!isLive(value)) return value
    const out: Record<string, unknown> = {}
    for (const key of new Set([...Object.keys(dataOf(value)), ...LATER_FIELDS])) out[key] = Psycho.getter(() => lift(Reflect.get(value, key)))
    for (const name of methodsOf(value))
      out[name] = Psycho.fn(async (args) => lift(await callMethod(value, name, args)), { type: "async" })
    hostOf.set(out, value)
    return out
  }
  /** A handle kept by a snapshot: its data, and methods that build the live one again (tools.handles) at their first use. */
  const revived = (data: Record<string, unknown>, methods: ReadonlyArray<string>) => {
    const holder: Record<string, unknown> = { ...data }
    let live: object | undefined
    for (const name of methods)
      Object.defineProperty(holder, name, {
        enumerable: false,
        value: async (...args: unknown[]) => {
          live ??= await revive(String(data.id ?? data.sessionID ?? ""))
          const result = await callMethod(live!, name, args)
          Object.assign(holder, dataOf(live))
          return result === live ? holder : result
        },
      })
    return holder
  }
  const encode = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(encode)
    if (typeof value !== "object" || value === null) return value
    const host = hostOf.get(value)
    if (host !== undefined) return { __live: { data: JSON.parse(JSON.stringify(dataOf(host))), methods: methodsOf(host) } }
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, encode(each)]))
  }
  const decode = (data: unknown): unknown => {
    if (Array.isArray(data)) return data.map(decode)
    if (typeof data !== "object" || data === null) return data
    const live = Reflect.get(data, "__live") as { data: Record<string, unknown>; methods: ReadonlyArray<string> } | undefined
    if (live !== undefined) return lift(revived(live.data, live.methods))
    return Object.fromEntries(Object.entries(data).map(([key, each]) => [key, decode(each)]))
  }
  return { lift, codec: { encode, decode } }
}

/** A logged or shown value as text: a string as itself, the program's own words for what cannot cross, else Bun.inspect. */
const display = (value: unknown): string => {
  if (typeof value === "string") return value
  if (typeof value === "object" && value !== null && typeof Reflect.get(value, "__kernelText") === "string") return Reflect.get(value, "__kernelText") as string
  try {
    return Bun.inspect(markers(value), { depth: 4 })
  } catch (cause) {
    return `[a value that cannot be shown: ${errorText(cause)}]`
  }
}
const FUNCTION_SHOWN = { [Bun.inspect.custom]: () => "[Function]" }
const markers = (value: unknown, depth = 0): unknown => {
  if (value === Psycho.functionMarker) return FUNCTION_SHOWN
  if (depth > 5 || typeof value !== "object" || value === null || ArrayBuffer.isView(value) || value instanceof Date) return value
  if (Array.isArray(value)) return value.map((each) => markers(each, depth + 1))
  if (value instanceof Map) return new Map([...value].map(([key, each]) => [markers(key, depth + 1), markers(each, depth + 1)]))
  if (value instanceof Set) return new Set([...value].map((each) => markers(each, depth + 1)))
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, markers(each, depth + 1)]))
}

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser", deadCodeElimination: false, trimUnusedImports: false })

/**
 * A cell as the session runs it: types stripped, and its last expression statement shown. A cell that does not parse
 * as JavaScript after the strip goes as it is, so the engine's own syntax error reaches the model.
 */
export const compileCell = (source: string): string => {
  const stripped = transpiler.transformSync(source)
  const parsed = parseSync("cell.js", stripped, { lang: "js", sourceType: "module" })
  if (parsed.errors.length > 0) return stripped
  const last = parsed.program.body.at(-1)
  if (last === undefined || last.type !== "ExpressionStatement" || "directive" in last && typeof last.directive === "string") return stripped
  const expression = last.expression
  return `${stripped.slice(0, last.start)}await __kernelShow(await (${stripped.slice(expression.start, expression.end)}));${stripped.slice(last.end)}`
}

/** The program side of the kernel: timers, console, the shown value, the call promise, `tools`, all and map. */
export const PRELUDE = "\"use strict\";\nconst __kernelTimers = new Map();\nlet __kernelTimerId = 0;\n// A cell's host calls end with the cell, so each cell arms every timer again (__kernelResume); the last arming alone fires.\nfunction __kernelArm(id, timer) {\n  const armed = {};\n  timer.armed = armed;\n  __kernel.sleep(Math.max(0, timer.until - __kernel.now())).then(() => {\n    if (__kernelTimers.get(id) !== timer || timer.armed !== armed) return;\n    if (timer.every === undefined) __kernelTimers.delete(id);\n    else { timer.until = __kernel.now() + timer.every; __kernelArm(id, timer) }\n    timer.fn(...timer.args);\n  });\n}\nfunction setTimeout(fn, ms = 0, ...args) {\n  const id = ++__kernelTimerId;\n  const timer = { fn, args, until: __kernel.now() + Math.max(0, Number(ms) || 0) };\n  __kernelTimers.set(id, timer);\n  __kernelArm(id, timer);\n  return id;\n}\nfunction clearTimeout(id) { __kernelTimers.delete(id) }\nfunction setInterval(fn, ms = 0, ...args) {\n  const id = ++__kernelTimerId;\n  const every = Math.max(1, Number(ms) || 0);\n  const timer = { fn, args, every, until: __kernel.now() + every };\n  __kernelTimers.set(id, timer);\n  __kernelArm(id, timer);\n  return id;\n}\nfunction clearInterval(id) { __kernelTimers.delete(id) }\nconst __kernelOpen = new Set();\n// After a restore: the host calls the saved session awaited died with its worker. Timers are set again from their\n// deadlines, and each call still awaited fails, named lost, instead of hanging.\nfunction __kernelRestored() {\n  for (const [id, timer] of __kernelTimers) __kernelArm(id, timer);\n  for (const open of __kernelOpen) open.reject(Object.assign(new Error(\"This call was in flight when the kernel stopped, and was lost with it; its tool may have run\"), { name: \"CallLost\" }));\n  __kernelOpen.clear();\n}\n// A call awaited by an earlier cell: its wait ended with that cell, so this one waits again (the host keeps the call).\nfunction __kernelWait(open) {\n  const armed = {};\n  open.armed = armed;\n  __kernel.await(open.token).then((r) => {\n    if (open.armed !== armed) return;\n    __kernelOpen.delete(open);\n    try { open.resolve(__kernelUnwrap(r)) } catch (e) { open.reject(e) }\n  });\n}\nfunction __kernelResume() {\n  for (const [id, timer] of __kernelTimers) __kernelArm(id, timer);\n  for (const open of __kernelOpen) __kernelWait(open);\n}\nfunction queueMicrotask(fn) { Promise.resolve().then(fn) }\nfunction __kernelErrorText(e) {\n  let text = (e.name || \"Error\") + (e.message ? \": \" + e.message : \"\");\n  if (Array.isArray(e.errors)) for (const each of e.errors.slice(0, 3)) text += \"\\n  \" + (each instanceof Error ? (each.name || \"Error\") + \": \" + each.message : String(each));\n  if (e.cause !== undefined) text += \"\\ncaused by \" + (e.cause instanceof Error ? (e.cause.name || \"Error\") + \": \" + e.cause.message : String(e.cause));\n  return text;\n}\nfunction __kernelPre(v) {\n  if (v instanceof Error) return { __kernelText: __kernelErrorText(v) };\n  if (typeof v === \"bigint\") return { __kernelText: String(v) + \"n\" };\n  if (typeof v === \"function\") return { __kernelText: \"[Function: \" + (v.name || \"anonymous\") + \"]\" };\n  if (typeof v === \"symbol\") return { __kernelText: String(v) };\n  return v;\n}\nfunction __kernelPrint(values) {\n  try { __kernel.print(values.map(__kernelPre)) } catch (e) { __kernel.print(values.map((v) => ({ __kernelText: String(v) }))) }\n}\nconst console = {\n  log: (...a) => __kernelPrint(a), info: (...a) => __kernelPrint(a), warn: (...a) => __kernelPrint(a),\n  error: (...a) => __kernelPrint(a), debug: (...a) => __kernelPrint(a), trace: (...a) => __kernelPrint(a),\n  dir: (v) => __kernelPrint([v]), table: (v) => __kernelPrint([v]),\n};\nconst __kernelIsPlain = (v) => v !== null && typeof v === \"object\" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);\nconst __kernelIsThen = (v) => v !== null && (typeof v === \"object\" || typeof v === \"function\") && typeof v.then === \"function\";\nasync function __kernelMember(v) {\n  if (!__kernelIsThen(v)) return v;\n  try { return await v } catch (e) { return e instanceof Error ? __kernelErrorText(e) : e }\n}\nasync function __kernelShow(v) {\n  if (v === undefined) return;\n  if (Array.isArray(v) && v.some(__kernelIsThen)) v = await Promise.all(v.map(__kernelMember));\n  else if (__kernelIsPlain(v) && Object.values(v).some(__kernelIsThen)) {\n    const keys = Object.keys(v);\n    const values = await Promise.all(keys.map((k) => __kernelMember(v[k])));\n    const out = {};\n    keys.forEach((k, i) => { out[k] = values[i] });\n    v = out;\n  }\n  __kernelPrint([v]);\n}\nfunction __kernelUnwrap(r) {\n  if (r.ok) return r.value;\n  const e = new Error(r.message);\n  e.name = r.name || \"Error\";\n  if (r.handle !== undefined) e.handle = r.handle;\n  throw e;\n}\nfunction __kernelCall(token) {\n  let settled;\n  const run = () => (settled ??= new Promise((resolve, reject) => {\n    const open = { token, resolve, reject };\n    __kernelOpen.add(open);\n    __kernelWait(open);\n  }));\n  // A promise to instanceof, which starts its wait only when awaited, as Bun's CallPromise tells the host.\n  const call = Object.create(Promise.prototype);\n  Object.defineProperties(call, {\n    then: { value: (a, b) => run().then(a, b) },\n    catch: { value: (b) => run().catch(b) },\n    finally: { value: (f) => run().finally(f) },\n    handle: { get: () => __kernel.handle(token).then(__kernelUnwrap) },\n  });\n  return call;\n}\nfunction __kernelTool(id, explicit) {\n  return (input) => {\n    const token = __kernel.begin(id, input, explicit);\n    return explicit ? __kernel.handle(token).then(__kernelUnwrap) : __kernelCall(token);\n  };\n}\nasync function __kernelAll(calls) {\n  const one = async (c) => {\n    try { return { ok: true, value: await (typeof c === \"function\" ? c() : c) } }\n    catch (e) { return { ok: false, error: e instanceof Error ? __kernelErrorText(e) : String(e) } }\n  };\n  if (Array.isArray(calls)) return Promise.all(calls.map(one));\n  if (!__kernelIsPlain(calls)) throw new TypeError(\"tools.all takes an array or a record of calls\");\n  const keys = Object.keys(calls);\n  const values = await Promise.all(keys.map((k) => one(calls[k])));\n  const out = {};\n  keys.forEach((k, i) => { out[k] = values[i] });\n  return out;\n}\nfunction __kernelNote(ledger, index, kind, value) {\n  try { __kernel.mapItem(ledger, index, kind, value) } catch { __kernel.mapItem(ledger, index, kind, String(value)) }\n}\nasync function __kernelMap(items, fn, options = {}) {\n  if (items == null || typeof items === \"string\" || typeof items[Symbol.iterator] !== \"function\" || typeof fn !== \"function\") throw new TypeError(\"tools.map takes a list of items, then a function of one\");\n  const limit = options.concurrency ?? 32;\n  if (!Number.isInteger(limit) || limit < 1) throw new TypeError(\"tools.map's concurrency is a whole number of 1 or more\");\n  const list = Array.from(items);\n  const ledger = __kernel.mapBegin(list.length);\n  const out = new Array(list.length);\n  let next = 0;\n  const lane = async () => {\n    while (next < list.length) {\n      const i = next++;\n      __kernel.mapItem(ledger, i, \"running\");\n      try {\n        const value = await fn(list[i], i);\n        out[i] = { ok: true, value };\n        __kernelNote(ledger, i, \"finished\", value);\n      } catch (e) {\n        const error = e instanceof Error ? __kernelErrorText(e) : String(e);\n        out[i] = { ok: false, error };\n        __kernelNote(ledger, i, \"finished\", error);\n      }\n    }\n  };\n  __kernelNote(ledger, -1, \"items\", list);\n  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, lane));\n  __kernel.mapDone(ledger);\n  return out;\n}\nconst __kernelRoot = new Set([\"list\", \"docs\", \"all\", \"map\", \"start\"]);\n// tools(id) reaches a tool by its id, a root name (all, map, ...) among them.\nconst tools = (id) => {\n  const { ids } = __kernel.listing();\n  if (!ids.includes(String(id))) throw new Error(__kernel.unknown(String(id)));\n  return __kernelTool(String(id), false);\n};\nfunction __kernelSync() {\n  const { ids, withheld, namespaces } = __kernel.listing();\n  for (const key of Object.keys(tools)) delete tools[key];\n  const start = {};\n  const refuse = (id) => () => { throw new Error(__kernel.unknown(id)) };\n  for (const id of [...ids, ...withheld]) {\n    const known = ids.includes(id);\n    const segments = id.split(\".\");\n    let node = tools;\n    let started = start;\n    segments.forEach((segment, i) => {\n      if (i < segments.length - 1) {\n        node[segment] ??= {};\n        started[segment] ??= {};\n        node = node[segment];\n        started = started[segment];\n        return;\n      }\n      const call = known ? __kernelTool(id, false) : refuse(id);\n      if (node[segment] !== undefined) Object.assign(call, node[segment]);\n      if (node === tools && __kernelRoot.has(segment)) return;\n      node[segment] = call;\n      started[segment] = known ? __kernelTool(id, true) : call;\n    });\n  }\n  for (const [path, keys] of namespaces) {\n    const node = tools[path];\n    if (node === undefined) continue;\n    for (const key of keys) if (node[key] === undefined) node[key] = (...args) => __kernel.ns(path, key, args).then(__kernelUnwrap);\n  }\n  const docs = (id) => __kernel.docs(id);\n  docs.search = (query, limit) => __kernel.search(query, limit);\n  const own = (value) => ({ value, enumerable: false, configurable: true, writable: true });\n  Object.defineProperties(tools, { list: own(() => __kernel.list()), docs: own(docs), all: own(__kernelAll), map: own(__kernelMap), start: own(start) });\n}\n"

/** A Buffer or Uint8Array as the program reads it. */
const bytesOf = (value: Buffer | Uint8Array) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength)

/** `node:fs` as far as cells use it: reads, writes, listings and stats, each relative path under the session's directory. */
const fsOf = (directory: string) => {
  const at = (path: unknown) => resolve(directory, String(path))
  const text = (encoding: unknown) => (typeof encoding === "string" || (typeof encoding === "object" && encoding !== null && "encoding" in encoding))
  const statOf = (stat: fs.Stats) => ({
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    isFile: Psycho.fn(() => stat.isFile()),
    isDirectory: Psycho.fn(() => stat.isDirectory()),
  })
  const sync = {
    readFileSync: Psycho.fn(([path, encoding]) => (text(encoding) ? fs.readFileSync(at(path), "utf8") : bytesOf(fs.readFileSync(at(path))))),
    writeFileSync: Psycho.fn(([path, data]) => fs.writeFileSync(at(path), data as string | Uint8Array)),
    appendFileSync: Psycho.fn(([path, data]) => fs.appendFileSync(at(path), data as string | Uint8Array)),
    existsSync: Psycho.fn(([path]) => fs.existsSync(at(path))),
    readdirSync: Psycho.fn(([path]) => fs.readdirSync(at(path))),
    mkdirSync: Psycho.fn(([path, options]) => fs.mkdirSync(at(path), options as fs.MakeDirectoryOptions)),
    statSync: Psycho.fn(([path]) => statOf(fs.statSync(at(path)))),
  }
  const promises = {
    readFile: Psycho.fn(async ([path, encoding]) => (text(encoding) ? fs.promises.readFile(at(path), "utf8") : bytesOf(await fs.promises.readFile(at(path)))), { type: "async" }),
    writeFile: Psycho.fn(([path, data]) => fs.promises.writeFile(at(path), data as string | Uint8Array), { type: "async" }),
    appendFile: Psycho.fn(([path, data]) => fs.promises.appendFile(at(path), data as string | Uint8Array), { type: "async" }),
    readdir: Psycho.fn(([path]) => fs.promises.readdir(at(path)), { type: "async" }),
    mkdir: Psycho.fn(([path, options]) => fs.promises.mkdir(at(path), options as fs.MakeDirectoryOptions), { type: "async" }),
    stat: Psycho.fn(async ([path]) => statOf(await fs.promises.stat(at(path))), { type: "async" }),
  }
  return { sync: { ...sync, promises }, promises }
}

const pathOf = (directory: string) => ({
  join: Psycho.fn((parts) => join(...parts.map(String))),
  resolve: Psycho.fn((parts) => resolve(directory, ...parts.map(String))),
  dirname: Psycho.fn(([path]) => dirname(String(path))),
  basename: Psycho.fn(([path, ext]) => basename(String(path), ext === undefined ? undefined : String(ext))),
  extname: Psycho.fn(([path]) => extname(String(path))),
  relative: Psycho.fn(([from, to]) => relative(String(from), String(to))),
  isAbsolute: Psycho.fn(([path]) => isAbsolute(String(path))),
  sep,
})

type PsychoSession = ReturnType<ReturnType<typeof Runtime.make>["experimental"]["session"]>

/**
 * A cell's error as the display shows it: Bun's head without the engine's stack lines (their line numbers are the
 * stripped code's), and a call of a tool the listing lacks in Bun's words (the program's tools has no trap for it).
 */
const shownError = (message: string, unknown?: (path: string) => string): string => {
  const head = message.split("\n").filter((line) => !/^\s+at /.test(line)).join("\n")
  const missing = /^TypeError: (tools(?:\.[A-Za-z_$][\w$]*)+) is not a function\.?$/.exec(head)
  return missing !== null && unknown !== undefined ? `Error: ${unknown(missing[1]!.slice("tools.".length))}` : head
}

type Ran = { readonly ok: true } | { readonly ok: false; readonly message: string }

/** The psychoscript evaluator: program.ts `makeEvaluator`'s shape, so `runWorker` serves it unchanged. */
export const makePsychoEvaluator = (host: Host, workingDirectory: string): Evaluator => {
  const output = makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS, separator: "\n" })
  let listing: ReadonlyArray<Listing> = []
  let withheld: ReadonlyArray<Withheld> = []
  let running = false
  let strays: string[] = []
  let attached: string[] = []
  let maps: Ledger[] = []
  let sleeps = 0
  let lastCut = Option.none<Json>()
  let calls = 0
  const node = makeTools(
    () => listing,
    () => withheld,
    (id, input, mark: Mark) => {
      if (!running) return Promise.reject(new Error("A tool call from a cell that has ended"))
      try {
        return host.call(id, jsonInput(input), mark)
      } catch (cause) {
        return Promise.reject(cause)
      }
    },
    (ledger) => void maps.push(ledger),
  ) as unknown as Record<string, any> & ((id: string) => (input: unknown) => Promise<unknown>)
  const revive = (id: string): Promise<object> => {
    if (id.startsWith("sh_")) return node.shell.handle(id)
    if (id.startsWith("ses_")) return node.subagent.handle(id)
    return node.handles.handle(id)
  }
  const { lift, codec } = makeLifting(revive)
  // Each call the cell began, by token: its promise, as program.ts made it (held calls and handles included).
  const begun = new Map<string, Promise<unknown> & { readonly handle?: Promise<unknown> }>()
  let tokens = 0
  /** A call's end as the program reads it: never a rejection, so a StillRunning keeps its handle across. */
  const outcome = async (promise: () => Promise<unknown>) => {
    try {
      return { ok: true, value: lift(await promise()) }
    } catch (cause) {
      const handle = typeof cause === "object" && cause !== null ? Reflect.get(cause, "handle") : undefined
      const name = cause instanceof Error ? cause.name : "Error"
      const message = cause instanceof Error ? cause.message : errorText(cause)
      return { ok: false, name, message, ...(handle === undefined ? {} : { handle: lift(handle) }) }
    }
  }
  /** Why a cell has no tool `id`, in Bun's words (program.ts `makeTools`). */
  const unknownWords = (id: string) => `${notHere(toolPath(id), reasonFor(withheld, id))}. Tools: ${listing.map((tool) => toolPath(tool.id)).sort().join(", ") || "none"}`
  const ledgers = new Map<number, Ledger & { items: unknown[] }>()
  /** A timer the cell awaits (`setTimeout`, `Bun.sleep`): counted, as Bun's worker counts `Bun.sleep`, and stopped with its call. */
  // Durable: its deadline is saved with the session, so a timer a restore brings back still rings.
  const durableSleep = Psycho.durableFn({
    start: ([ms]) => {
      if (running) sleeps++
      return { until: Date.now() + Math.max(0, Number(ms) || 0) }
    },
    wait: (data, call) =>
      new Promise<void>((done) => {
        const timer = setTimeout(done, Math.max(0, data.until - Date.now()))
        call.signal.addEventListener("abort", () => clearTimeout(timer))
      }),
    cancel: () => {},
  })
  const attach = makeAttach(workingDirectory, () => running, (path) => {
    if (attached.includes(path)) return true
    if (attached.length >= MAX_ATTACHMENTS_PER_CELL) return false
    attached.push(path)
    return true
  })
  const kernelHost = {
    begin: Psycho.fn(([id, input, explicit]) => {
      if (calls >= MAX_CALLS_PER_CELL) throw new Error(`More than ${MAX_CALLS_PER_CELL} tool calls in one cell`)
      calls++
      const token = String(++tokens)
      const path = String(id)
      let made: Promise<unknown>
      try {
        made = explicit === true ? (path.split(".").reduce((at: any, key) => at[key], node.start) as (input: unknown) => Promise<unknown>)(input) : node(path)(input)
      } catch (cause) {
        made = Promise.reject(cause)
      }
      made.catch(() => {})
      begun.set(token, made)
      return token
    }),
    await: Psycho.fn(([token]) => outcome(() => begun.get(String(token)) ?? Promise.reject(new Error("no such call"))), { type: "async", snapshot: codec }),
    handle: Psycho.fn(([token]) => outcome(() => {
      const made = begun.get(String(token))
      if (made === undefined) return Promise.reject(new Error("no such call"))
      return made.handle ?? made
    }), { type: "async", snapshot: codec }),
    ns: Psycho.fn(([path, key, args]) => outcome(async () => (node[String(path)][String(key)] as (...args: ReadonlyArray<unknown>) => unknown)(...(args as ReadonlyArray<unknown>))), { type: "async", snapshot: codec }),
    listing: Psycho.fn(() => ({ ids: listing.map((tool) => tool.id), withheld: withheld.map((tool) => tool.id).filter((id) => !listing.some((tool) => tool.id === id)), namespaces: NAMESPACES })),
    unknown: Psycho.fn(([id]) => unknownWords(String(id))),
    list: Psycho.fn(() => node.list()),
    docs: Psycho.fn(([id]) => node.docs(id)),
    search: Psycho.fn(([query, limit]) => node.docs.search(query, limit)),
    now: Psycho.fn(() => Date.now()),
    print: Psycho.fn(([values]) => void output.append((values as unknown[]).map(display).join(" "))),
    sleep: durableSleep,
    mapBegin: Psycho.fn(([count]) => {
      const id = ledgers.size + maps.length + 1
      const ledger: Ledger & { items: unknown[] } = { items: Array.from({ length: Number(count) }, () => null), states: Array.from({ length: Number(count) }, () => ({ kind: "notStarted" as const })), done: false }
      ledgers.set(id, ledger)
      maps.push(ledger)
      return id
    }),
    mapItem: Psycho.fn(([id, index, kind, value]) => {
      const ledger = ledgers.get(Number(id))
      if (ledger === undefined) return
      if (kind === "items") return void ledger.items.splice(0, ledger.items.length, ...(value as unknown[]))
      ledger.states[Number(index)] = kind === "running" ? { kind: "running" } : { kind: "finished", value }
    }),
    mapDone: Psycho.fn(([id]) => {
      const ledger = ledgers.get(Number(id))
      if (ledger !== undefined) ledger.done = true
    }),
  }
  const runtime = Runtime.make({
    globalObject: { name: "globalThis", undeclaredAssignment: "create" },
    modules: { fs: "__fs", "node:fs": "__fs", "fs/promises": "__fsPromises", "node:fs/promises": "__fsPromises", path: "__path", "node:path": "__path" },
    translate: { functions: "mark", promises: "await" },
    globals: (): Record<string, unknown> => {
      const files = fsOf(workingDirectory)
      return {
        __kernel: kernelHost,
        __fs: files.sync,
        __fsPromises: files.promises,
        __path: pathOf(workingDirectory),
        attach: Psycho.fn((paths) => attach(...paths)),
        kernel: {
          bindings: Psycho.fn(([filter]) => bindingsList(typeof filter === "string" ? filter : "")),
          cut: Psycho.getter(() => Option.getOrUndefined(lastCut)),
        },
        Bun: {
          sleep: durableSleep,
          file: Psycho.fn(([path]) => {
            const file = Bun.file(resolve(workingDirectory, String(path)))
            return {
              text: Psycho.fn(() => file.text(), { type: "async" }),
              json: Psycho.fn(() => file.json(), { type: "async" }),
              exists: Psycho.fn(() => file.exists(), { type: "async" }),
              bytes: Psycho.fn(async () => bytesOf(await file.bytes()), { type: "async" }),
              size: Psycho.getter(() => file.size),
            }
          }),
          write: Psycho.fn(([path, data]) => Bun.write(resolve(workingDirectory, String(path)), data as string | Uint8Array), { type: "async" }),
        },
        // Writes outside the console reach the host on the output pipe, as a Bun cell's do (W4).
        performance: { now: Psycho.fn(() => performance.now()) },
        fetch: Psycho.fn(async ([url, init]) => new StreamingResponse(await fetch(String(url), init as RequestInit)), { type: "async" }),
        process: {
          cwd: Psycho.fn(() => workingDirectory),
          env: Psycho.getter(() => ({ ...process.env })),
          platform: process.platform,
          exit: Psycho.fn(([code]) => process.exit(Number(code ?? 0))),
          stdout: { write: Psycho.fn(([text]) => process.stdout.write(typeof text === "string" ? text : bytesOf(text as Uint8Array))) },
          stderr: { write: Psycho.fn(([text]) => process.stderr.write(typeof text === "string" ? text : bytesOf(text as Uint8Array))) },
        },
      }
    },
  })
  let session: PsychoSession = runtime.experimental.session()
  /** The names the prelude bound: never a cell's binding. */
  let preludeNames = new Set<string>()
  const settle = async (code: string, signal?: AbortSignal): Promise<Ran> => {
    try {
      const result = await session.eval(code, signal === undefined ? {} : { signal })
      return result.ok ? { ok: true } : { ok: false, message: shownError(result.error.message, unknownWords) }
    } catch (cause) {
      return { ok: false, message: errorText(cause) }
    }
  }
  const ready = settle(PRELUDE).then((ran) => {
    if (!ran.ok) throw new Error(`the kernel prelude failed: ${ran.message}`)
    preludeNames = new Set([...session.bindings().map((each) => each.name), "globalThis"])
  })
  /** Each session binding a cell made, with the last cell that wrote it. */
  const written = () => new Map(session.bindings().filter((each) => !preludeNames.has(each.name)).map((each) => [each.name, each.lastCell] as const))
  /** The names a bare assignment put on the session's globalThis. */
  const globalNames = async (): Promise<ReadonlyArray<string>> => {
    const keys: string[] = []
    const probe = session.eval("Object.keys(globalThis)")
    const result = await probe.catch(() => undefined)
    if (result?.ok === true && Array.isArray(result.value)) for (const key of result.value) keys.push(String(key))
    return keys
  }
  const bindingsList = (filter: string): ReadonlyArray<{ readonly name: string; readonly kind: string; readonly bytes: number }> =>
    session
      .bindings()
      .filter((each) => !preludeNames.has(each.name) && each.name.includes(filter))
      .map((each) => ({ name: each.name, kind: "value", bytes: each.sizeHint }))
  let current: { readonly abort: AbortController; readonly done: Promise<unknown>; before: Map<string, number>; globals: ReadonlyArray<string>; cutting?: boolean } | undefined
  const changedSince = (before: Map<string, number>) => [...written()].filter(([name, cell]) => before.get(name) !== cell).map(([name]) => name)
  // The stand-in for a heap limit: the VM yields to this loop while it computes, so a cell past the size is stopped.
  // The session still holds what the cell allocated, so a tripped worker retires: its snapshot is the last one taken
  // before the cell (what the cell bound since is lost, as a Bun kill loses it), and it exits once that is sent.
  let tripped = false
  let lastSaved: Snapshot = { bindings: [], omitted: [] }
  const retire = () => setTimeout(() => process.exit(0), 200)
  const watchdog = setInterval(() => {
    if (current !== undefined && process.memoryUsage.rss() > MAX_WORKER_RSS_BYTES) {
      tripped = true
      current.abort.abort(new RangeError(`The kernel worker grew past ${MAX_WORKER_RSS_BYTES / 1024 / 1024} MB; the cell was stopped and the worker retires`))
    }
  }, 100)
  watchdog.unref()
  const evaluation = (ok: boolean, bindings: ReadonlyArray<string>): Evaluation => ({ ok, display: output.read(), truncated: output.truncated(), bindings, attached })
  return {
    cut: () => {
      running = false
      const before = current?.before ?? new Map()
      current = undefined
      return { evaluation: evaluation(true, changedSince(before)), ledgers: maps.filter((ledger) => !ledger.done), sleeps }
    },
    // The cut's moment: the running cell is stopped, and its stop has settled, so the session is idle for its snapshot.
    moment: async () => {
      const running = current
      if (running === undefined) return
      running.cutting = true
      running.abort.abort(new Error("cut"))
      await Promise.race([running.done, Bun.sleep(1000)])
    },
    evaluate: async (source: string, tools: ReadonlyArray<Listing>, withholding: ReadonlyArray<Withheld>, cut?: Json): Promise<Evaluation> => {
      await ready
      output.reset()
      for (const text of strays) output.append(text)
      strays = []
      attached = []
      maps = []
      sleeps = 0
      calls = 0
      lastCut = Option.fromUndefinedOr(cut)
      listing = tools
      withheld = withholding
      if (source.length > MAX_SOURCE_CHARS) {
        output.append(`RangeError: The code is over ${MAX_SOURCE_CHARS} characters`)
        return evaluation(false, [])
      }
      let code: string
      try {
        code = compileCell(source)
      } catch (cause) {
        output.append(errorText(cause))
        return evaluation(false, [])
      }
      await settle("__kernelSync()")
      const globalsBefore = await globalNames()
      const abort = new AbortController()
      const before = written()
      running = true
      // Timers and calls an earlier cell left are armed again inside this one: a cell's host calls end with it.
      const done = settle(`__kernelResume();${code}`, abort.signal)
      current = { abort, done, before, globals: globalsBefore }
      const ran = await done
      // A cut stopped it: the cut answers with the cell as it stood, without the stop's own words.
      if (current?.abort !== abort || current.cutting === true) return evaluation(true, [])
      current = undefined
      running = false
      if (!ran.ok) output.append(abort.signal.aborted && abort.signal.reason instanceof RangeError ? String(abort.signal.reason) : ran.message)
      // No snapshot may come (a host without one): the tripped worker still retires.
      if (tripped) setTimeout(() => process.exit(0), 5_000)
      const globalsAfter = await globalNames()
      const added = globalsAfter.filter((name) => !globalsBefore.includes(name))
      return evaluation(ran.ok, [...new Set([...changedSince(before), ...added])])
    },
    uncaught: (cause: unknown) => {
      if (running) output.append(`Uncaught: ${errorText(cause)}`)
      else if (strays.length < 20) strays.push(`Uncaught (after an earlier cell ended): ${errorText(cause)}`)
    },
    snapshot: (): Snapshot => {
      if (tripped) {
        retire()
        return lastSaved
      }
      const names = [...written().keys()].sort()
      if (names.length === 0) return { bindings: [], omitted: [] }
      let bytes: Uint8Array
      try {
        bytes = toBytes(session.save({ maxBytes: Math.floor((MAX_BINDING_BYTES * 3) / 4) }))
      } catch {
        return { bindings: [], omitted: names.map((name) => ({ name, reason: "too-large" as const })) }
      }
      const carrier = names[0]!
      const carried: Json = { psychoscript: PSYCHOSCRIPT_VERSION, session: Buffer.from(bytes).toString("base64") }
      const bindings: SnapshotBinding[] = names.map((name): SnapshotBinding => ({ name, value: name === carrier ? carried : { in: carrier } }))
      lastSaved = { bindings, omitted: [] }
      return lastSaved
    },
    restore: async (bindings: ReadonlyArray<SnapshotBinding>): Promise<ReadonlyArray<string>> => {
      await ready
      const carrier = bindings.find((each) => typeof each.value === "object" && each.value !== null && !Array.isArray(each.value) && typeof Reflect.get(each.value, "session") === "string")
      if (carrier === undefined) return []
      try {
        session = runtime.experimental.restore(Buffer.from(String(Reflect.get(carrier.value as object, "session")), "base64"))
      } catch {
        return []
      }
      await settle("__kernelRestored()")
      const have = new Set([...written().keys(), ...(await globalNames())])
      return bindings.map((each) => each.name).filter((name) => have.has(name))
    },
  }
}
