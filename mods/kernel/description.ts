// What the model reads about the kernel tool, and the input it calls it with.
// The words are the model's contract: they change only on purpose.
import { type JsonSchema, Option, Predicate, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { HOLD_MS } from "./hold.ts"
import { MAX_BINDING_BYTES, MAX_CONTINUATIONS, MAX_DISPLAY_CHARS, MAX_PENDING_CALLS } from "./limits.ts"
import type { Engine } from "./engine.ts"
import { catalog, IMAGE_NOTE, luauCatalog, type Reached } from "./tools.ts"

/**
 * The kernel tool's input. `description` is the model's own label for the
 * cell, which the transcript shows as the call's header; it is optional, so
 * a call made before it existed still decodes.
 */
export const KernelInput = toolInput(Schema.Struct({
  code: Schema.String.annotate({ description: "TypeScript to run at the kernel's top level" }),
  description: Schema.optional(Schema.String).annotate({
    description:
      'A few words in the present tense saying what this cell does, shown to the user as its header, e.g. "Merge the skill-dollar worker". Give one whenever the cell calls tools or changes anything; leave it out for a quick computation.',
  }),
  reset: Schema.optional(Schema.Boolean).annotate({ description: "Drop every binding and start an empty kernel first" }),
}))
export interface KernelInput extends Schema.Schema.Type<typeof KernelInput> {}

/** The kernel tool's input on the Luau engine: the same fields, its code Luau. */
export const LuauKernelInput = toolInput(Schema.Struct({
  code: Schema.String.annotate({ description: "Luau to run at the kernel's top level" }),
  description: Schema.optional(Schema.String).annotate({
    description:
      'A few words in the present tense saying what this cell does, shown to the user as its header, e.g. "Merge the skill-dollar worker". Give one whenever the cell calls tools or changes anything; leave it out for a quick computation.',
  }),
  reset: Schema.optional(Schema.Boolean).annotate({ description: "Drop every binding and start an empty kernel first" }),
}))

/** The kernel tool's input on `engine`. */
export const kernelInputOf = (engine: Engine = "bun") => {
  if (engine === "luau") return LuauKernelInput
  return KernelInput
}

const CodeField = Schema.Struct({ properties: Schema.Struct({ code: Schema.Json }) })

/** The `code` field of the kernel's input on `engine`, as its JSON schema writes it. */
const codeFieldOf = (engine: Engine): Option.Option<Schema.Json> =>
  Option.map(Schema.decodeUnknownOption(CodeField)(Schema.toJsonSchemaDocument(kernelInputOf(engine)).schema), (input) => input.properties.code)

/**
 * Gives a request's copy of the kernel's input JSON schema (`input`, the host's per request) the `code` field of
 * `engine`: the one field whose words differ between engines. An input without that field is left as it is.
 */
export const useCodeOf = (engine: Engine, input: JsonSchema.JsonSchema): void => {
  if (!Predicate.hasProperty(input, "properties") || !Predicate.isObject(input.properties) || !Predicate.hasProperty(input.properties, "code")) return
  for (const code of Option.toArray(codeFieldOf(engine))) Object.assign(input.properties, { code })
}

/** The limits the description names. */
export interface Limits {
  /** A call's compute limit, in ms. */
  readonly timeoutMs: number
  /** The characters of output the model sees per call. */
  readonly viewChars: number
}

const DOCS = "Read a tool's docs before its first call: `tools.docs(name)` returns its full description and input schema, and `tools.docs.search(query)` ranks the tools by a query, each with its first sentence."

/** How to run calls at once: what the model copies, so it comes with an example. */
const PARALLEL = `Calls you start without awaiting run at the same time: start every call that doesn't need another's result, then await them together. \`tools.all([...])\` (an array or record of calls) and \`tools.map(items, fn, { concurrency? })\` settle each as \`{ ok, value | error }\` and never throw for one failure. Past ${MAX_PENDING_CALLS} in flight a call waits its turn. Example, one cell:
const [status, log] = await Promise.all([tools.shell({ command: "git status --short" }), tools.shell({ command: "git log -5 --oneline" })])
const files = await tools.map(["a.ts", "b.ts"], (path) => tools.read({ path }))`

/** What an await of a call still running at its hold gives: the one sentence on the call handle. */
const HELD = `A call still running after ${HOLD_MS / 1000} s throws StillRunning and runs on as its \`.handle\` (wait, refresh, stop), whose end wakes this session; \`tools.<id>(input).handle\` is that handle at once.`

const DIRECT_TOOLS = `Calling tools: \`await tools.<id>(input)\` runs any other tool this session offers, with the same input it takes as a direct call, and resolves to its result (its output, or its text). Permissions apply as for a direct call. \`tools.list()\` returns the ids and descriptions. ${DOCS} A failed tool call throws; catch it to continue. ${HELD}

${PARALLEL}`

/** The opening of the runtime's words: the kernel alone, or the kernel beside the tools offered directly. */
const runtimeOpening = (direct: boolean) =>
  direct
    ? "Calling tools: the kernel is your main tool. The few tools offered beside it you call directly; a cell reaches them on `tools` too, and they are not listed below. Every other tool"
    : "Calling tools: the kernel is your only tool. Every other tool"

const runtimeTools = (direct: boolean) => `${runtimeOpening(direct)} is a function on \`tools\`, listed below with its input and the first sentence of its description: \`await tools.<name>(input)\` runs it and resolves to its result (its output, or its text). ${DOCS} Read files, edit, run commands and start subagents from here. Permissions apply and a refused or failed call throws; catch it to continue. ${HELD} A tool that joins or leaves later is announced in a message; this list stays as it is. Print only what you need to read.

${PARALLEL}`

const ATTACH = `Seeing images: \`attach(...paths: string[])\` shows image files (PNG, JPEG, GIF, WebP; a relative path is under the working directory) to you after this call, the way a pasted image is. An image a tool returns reaches your code as \`${JSON.stringify({ type: "image", mime: "image/png", name: "<path>", note: IMAGE_NOTE })}\`, not as its data.`

/** The kernel's words: its limits, and the tools the host offers beside it while it is the runtime. */
export interface Words extends Limits {
  /**
   * Tool names offered to the model directly beside the runtime kernel. They
   * stay off the list: their own definitions carry their words, and a second
   * copy would cost tokens on every request.
   */
  readonly direct?: ReadonlyArray<string>
  /** The engine the cells run on; Bun when absent. */
  readonly engine?: Engine
}

/** What the model reads about the kernel; `tools` when it is the runtime, which reaches them. */
export const description = (limits: Words, tools?: ReadonlyArray<Reached>) => {
  const direct = new Set(limits.direct ?? [])
  if (limits.engine === "luau") return describeLuau(limits, direct.size > 0, tools?.filter((tool) => !direct.has(tool.name)))
  if (limits.engine === "psychoscript") return describeWith(limits, PSYCHOSCRIPT, direct.size > 0, tools?.filter((tool) => !direct.has(tool.name)))
  return describeWith(limits, BUN, direct.size > 0, tools?.filter((tool) => !direct.has(tool.name)))
}

/** What differs between the JavaScript engines' words: the opening, what persists, and what the compute limit does. */
interface EngineWords {
  readonly opening: string
  readonly persists: string
  /** Between what persists and the result; empty for Bun. */
  readonly missing: string
  readonly limit: string
}

const BUN: EngineWords = {
  opening: "Run TypeScript in a persistent kernel: one Bun process for this session.",
  persists:
    "What persists: top-level bindings (let, const, var, function, class) stay defined for the next kernel call in this session. They also survive a kernel restart: top-level imports and function and class declarations (const f = () => … included) run again from their source, each name at its latest version; then data comes back, cycles included: primitives and BigInt, plain objects, arrays, Map, Set, Date, RegExp, Buffer, typed arrays, errors (type, name, message) and instances of those classes, up to 16 MiB per binding and 256 MiB in all. Closures made inside a function, instances of classes with #private members, promises and other live objects do not. The result names each binding it dropped and why. reset: true starts an empty kernel.",
  missing: "",
  limit: "past it the kernel is killed and bindings since the last call are lost.",
}

/**
 * The psychoscript engine's words (worker/psycho.ts). Each sentence is a behaviour the engine has, pinned by
 * description.test.ts to a cell that shows it; a change to one fails that test until the words follow.
 */
export const PSYCHOSCRIPT_SENTENCES = {
  opening: "Run JavaScript in a persistent kernel: one psychoscript worker process for this session; TypeScript types are stripped before the code runs.",
  persists: "What persists: top-level bindings (let, const, var, function, class) and names assigned without a declaration stay defined for the next kernel call in this session.",
  restart: "They also survive a kernel restart as they were, alive: closures, class instances, generators, promises, timers and tool handles come back.",
  dead: "A fetch Response, a stream read from one, and a call still in flight do not; the result names each binding that would come back dead, and why.",
  lost: "A tool handle whose work went with its server (a shell's or a call's, at a server restart) is named in the next cell's answer, and its methods then say it was lost, with its id; a subagent's handle still answers.",
  whole: `The session is stored whole, up to ${Math.floor((MAX_BINDING_BYTES * 3) / 4 / 1024 / 1024)} MiB; past that the result names every binding lost. reset: true starts an empty kernel.`,
  imports: "Imports: node:fs, node:fs/promises and node:path only; a package or a file cannot be imported.",
  language: "Not in this language: circular values (an object that holds itself, or an array that holds itself, throws), Proxy, Reflect, #private class members, Symbol(), Intl, and typed arrays other than Uint8Array.",
  timers: "Timers fire whether a cell runs or not: a timer a cell leaves runs on after the cell answers, and its end wakes the session.",
  continuation: `A cell answers when its top level ends: work it started and did not await (a promise, an async function and its tool calls) runs on as its continuation, a handle its answer names, and its end wakes the session with what it printed. At most ${MAX_CONTINUATIONS} run at once; a cell that would leave one more is refused, its work stopped.`,
  limit: "past it the cell is cut and its bindings are kept, and the kernel restarts.",
  regex: "One regular expression runs to its end without yielding (one that backtracks without end gives up after about a second and answers false), so a cut waits for it; a cut it holds too long kills the kernel, and bindings since the last call are lost.",
} as const

const PSYCHOSCRIPT: EngineWords = {
  opening: PSYCHOSCRIPT_SENTENCES.opening,
  persists: [PSYCHOSCRIPT_SENTENCES.persists, PSYCHOSCRIPT_SENTENCES.restart, PSYCHOSCRIPT_SENTENCES.dead, PSYCHOSCRIPT_SENTENCES.lost, PSYCHOSCRIPT_SENTENCES.whole].join(" "),
  missing: `\n\n${[PSYCHOSCRIPT_SENTENCES.imports, PSYCHOSCRIPT_SENTENCES.language, PSYCHOSCRIPT_SENTENCES.timers, PSYCHOSCRIPT_SENTENCES.continuation].join(" ")}`,
  limit: `${PSYCHOSCRIPT_SENTENCES.limit} ${PSYCHOSCRIPT_SENTENCES.regex}`,
}

const describeWith = (limits: Limits, words: EngineWords, direct: boolean, tools?: ReadonlyArray<Reached>) => `${words.opening}

${words.persists}${words.missing}

The result is what the code printed (console.log and friends), then the value of its last expression; promises in a returned array or object are awaited, so \`({ a: tools.x(…), b: tools.y(…) })\` shows both results. Top-level await works.

Describing a call: description is a few words in the present tense saying what the cell does ("Merge the skill-dollar worker", "Run the failing tests"); the user sees it as the call's header, over the tool calls the cell made. Give one whenever the cell calls tools or changes anything; leave it out for a quick computation.

${ATTACH}

${tools === undefined ? DIRECT_TOOLS : runtimeTools(direct)}

Limits: ${limits.timeoutMs / 1000} s of compute per call, paused while tool calls run; ${words.limit} You see at most ${limits.viewChars.toLocaleString("en-US")} characters of output, its head and tail; ${MAX_DISPLAY_CHARS / 1024} KiB at most are kept. Keep large data in variables and print what you need. Kernel calls in one session run one at a time, so put independent work in one cell rather than in several kernel calls.${tools === undefined ? `

Use the kernel to compute, to run several tool calls in one step, in parallel where they don't depend on each other, to transform or filter tool results, and to keep data between steps. Call a tool directly for a single call whose full result you want to read.` : `

## Tools

${catalog(tools)}`}`

/** How a cell calls tools on the Luau engine. */
const LUAU_CALLS = `\`tools.<id>(input)\` calls a tool and waits for its result: the input is a table (\`tools.read({ path = "a.ts" })\`), the result a Luau value made from its JSON. A failed call raises an error; catch it with pcall: \`local ok, result = pcall(tools.read, { path = "a.ts" })\`. Calls run at the same time when started together: \`tools.start.<id>(input)\` starts one and gives its handle at once, and \`tools.all({ a, b })\` waits for every handle and returns their results in order (it raises the first failure); handles left in the returned value are awaited, so \`return { a = tools.start.x(…), b = tools.start.y(…) }\` shows both results. A call still running after ${HOLD_MS / 1000} s raises an error naming the handle its work goes on as; its end wakes this session, and \`tools["handles.get"]("<handle>")\` reads it. Luau, not JavaScript: a \`local\` from an earlier call is nil here, so keep what the next call needs in a global; \`s:gsub(…)\` returns the string and a count, so wrap it where one value is meant: \`(s:gsub("\\r$", ""))\`; JSON text is \`json.decode(text)\` (null becomes nil) and \`json.encode(value)\` (keys in byte order), no shell needed; \`~=\` is not-equal; \`..\` joins strings and raises on nil; \`table.concat(list, sep)\` joins a list and \`string.split(s, sep)\` splits; \`#t\` counts the array part (indexes from 1), not a table's keys. Permissions apply as for a direct call.`

const LUAU_MISSING = "Not on this engine: attach (images: it raises an error saying so), tools.list, tools.docs, tools.map, shell and subagent handles (tools.shell and tools.subagent give their result as data), kernel.cut, kernel.bindings, and functions across a restart."

const luauRuntime = (direct: boolean) =>
  `${runtimeOpening(direct)} is a function on \`tools\`, listed below with its input and the first sentence of its description. ${LUAU_CALLS} Read files, edit, run commands and start subagents from here. A tool that joins or leaves later is announced in a message; this list stays as it is.`

/** The part of the Luau words that depends on whether the kernel is the runtime: how to call, and the catalog. */
const luauTools = (direct: boolean, tools: Option.Option<ReadonlyArray<Reached>>) =>
  Option.match(tools, {
    onNone: () => ({ calling: `Calling tools: ${LUAU_CALLS}`, catalog: "" }),
    onSome: (reached) => ({ calling: luauRuntime(direct), catalog: `\n\n## Tools\n\n${luauCatalog(reached)}` }),
  })

const describeLuau = (limits: Limits, direct: boolean, tools?: ReadonlyArray<Reached>) => {
  const words = luauTools(direct, Option.fromUndefinedOr(tools))
  return `Run Luau in a persistent kernel: one Luau worker process for this session.

What persists: globals (names assigned without \`local\`) stay defined for the next kernel call in this session; a \`local\` lasts one call. After a kernel restart (idle, a cut, a crash), data globals come back when this engine's worker keeps them, cycles included: strings, numbers, booleans, buffers, vectors and tables of them, up to 16 MiB per global and 256 MiB in all. Functions, threads and tables with a metatable do not; the result names each global it dropped and why, and the first result after a restart names each one lost: rebuild those from their files. reset: true starts an empty kernel.

The result is what the code printed (print), then the value the cell returns (\`return x\`; a table shows as JSON, nil as \`nil\`, an empty string as \`""\`; \`return a, b\` shows both, separated by a tab). A cell that raises an error shows it; the globals it set before the error stay.

Describing a call: description is a few words in the present tense saying what the cell does ("Merge the skill-dollar worker", "Run the failing tests"); the user sees it as the call's header, over the tool calls the cell made. Give one whenever the cell calls tools or changes anything; leave it out for a quick computation.

${words.calling}

${LUAU_MISSING}

Limits: ${limits.timeoutMs / 1000} s of compute per call, paused while tool calls run; past it the kernel is stopped and every global is lost. You see at most ${limits.viewChars.toLocaleString("en-US")} characters of output, its head and tail; ${MAX_DISPLAY_CHARS / 1024} KiB at most are kept. Kernel calls in one session run one at a time, so put independent work in one cell rather than in several kernel calls.${words.catalog}`
}
