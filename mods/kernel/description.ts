// What the model reads about the kernel tool, and the input it calls it with.
// The words are the model's contract: they change only on purpose.
import { Boolean as Bool, Option, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { HOLD_MS, ROOT_WAIT_MS } from "./hold.ts"
import { MAX_BINDING_BYTES, MAX_CONTINUATIONS, MAX_DISPLAY_CHARS, MAX_PENDING_CALLS } from "./limits.ts"
import type { Engine } from "./engine.ts"
import { routineNames } from "./routine.ts"
import { catalog, IMAGE_NOTE, type Reached } from "./tools.ts"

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

/** What a wait past a root's hold does on Bun: the turn ends and the cell does not (CELL-OUTLIVES-TURN.md). */
const RUNS_ON = `A cell whose wait outlasts its turn (a call past ${HOLD_MS / 1000} s, or ${ROOT_WAIT_MS / 1000} s in all) answers so far and runs on beside later cells to its last line; its end wakes this session with the rest. \`tools.<id>(input).handle\` is a call's live handle at once.`

/** What an await of a call still running at its hold gives where a cell cannot outlive its turn (psychoscript). `routine` is what it says of a routine call. */
const heldWith = (routine: string) => `A call still running after ${HOLD_MS / 1000} s throws StillRunning and runs on as its \`.handle\` (refresh, stop), whose end wakes this session${routine}; \`tools.<id>(input).handle\` is that handle at once.`

/** A routine call's success starts no turn. No role is offered such a tool, so only a root is told. */
const HELD = heldWith(` (but the success of a ${routineNames} call no cell waits on comes with the next request)`)

const directTools = (held: string) => `Calling tools: \`await tools.<id>(input)\` runs any other tool this session offers, with the same input it takes as a direct call, and resolves to its result (its output, or its text). Permissions apply as for a direct call. \`tools.list()\` returns the ids and descriptions. ${DOCS} A failed tool call throws; catch it to continue. ${held}

${PARALLEL}`

/** The opening of the runtime's words: the kernel alone, or the kernel beside the tools offered directly. */
const runtimeOpening = (direct: boolean) =>
  direct
    ? "Calling tools: the kernel is your main tool. The few tools offered beside it you call directly; a cell reaches them on `tools` too, and they are not listed below. Every other tool"
    : "Calling tools: the kernel is your only tool. Every other tool"

const runtimeTools = (direct: boolean, held: string) => `${runtimeOpening(direct)} is a function on \`tools\`, listed below with its input and the first sentence of its description: \`await tools.<name>(input)\` runs it and resolves to its result (its output, or its text). ${DOCS} Read files, edit, run commands and start subagents from here. Permissions apply and a refused or failed call throws; catch it to continue. ${held} A tool that joins or leaves later is announced in a message; this list stays as it is until a compaction. Print only what you need to read.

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
  /** Who reads the words; a root when absent. */
  readonly audience?: Audience
}

/** Who reads the runtime's description: a root (any session that is no role's), or a role, which reads the short form. */
export const Audience = Schema.Literals(["root", "role"])
export type Audience = typeof Audience.Type

const ROLES: ReadonlySet<string> = new Set(["implementor", "verifier", "worker"])

/** The audience a session of `agent` is. */
export const audienceOf = (agent: string): Audience => Bool.match(ROLES.has(agent), { onTrue: () => "role", onFalse: () => "root" })

/** What the model reads about the kernel; `tools` when it is the runtime, which reaches them. */
export const description = (limits: Words, tools?: ReadonlyArray<Reached>) => {
  const direct = new Set(limits.direct ?? [])
  const words = Bool.match(limits.engine === "psychoscript", { onTrue: () => PSYCHOSCRIPT, onFalse: () => BUN })
  const listed = tools?.filter((tool) => !direct.has(tool.name))
  return Option.match(Option.filter(Option.fromUndefinedOr(listed), () => limits.audience === "role"), {
    onSome: (reached) => describeRole(limits, words, reached),
    onNone: () => describeWith(limits, words, direct.size > 0, listed),
  })
}

/** What differs between the JavaScript engines' words: the opening, what persists, and what the compute limit does. */
interface EngineWords {
  readonly opening: string
  readonly persists: string
  /** Between what persists and the result; empty for Bun. */
  readonly missing: string
  readonly limit: string
  /** What persists and what is missing, in a role's short form: the result names what a restart dropped, so this does not. */
  readonly short: string
  /** What a cut keeps, in the same form. */
  readonly shortLimit: string
  /** What a wait past its bound does, and in a role's short form. */
  readonly held: string
  readonly heldShort: string
}

const BUN: EngineWords = {
  opening: "Run TypeScript in a persistent kernel: one Bun process for this session.",
  persists:
    "What persists: top-level bindings (let, const, var, function, class) stay defined for the next kernel call in this session. They also survive a kernel restart: top-level imports and function and class declarations (const f = () => … included) run again from their source, each name at its latest version; then data comes back, cycles included: primitives and BigInt, plain objects, arrays, Map, Set, Date, RegExp, Buffer, typed arrays, errors (type, name, message) and instances of those classes, up to 16 MiB per binding and 256 MiB in all. Closures made inside a function, instances of classes with #private members, promises and other live objects do not. The result names each binding it dropped and why. reset: true starts an empty kernel.",
  missing: "",
  limit: "past it the kernel is killed and bindings since the last call are lost.",
  short: "Top-level bindings stay defined for the next kernel call; after a kernel restart the result names each one it dropped and why. reset: true starts an empty kernel.",
  shortLimit: "past it the kernel is killed and bindings since the last call are lost.",
  held: RUNS_ON,
  heldShort: "A cell that outwaits its turn answers so far and runs on, its end waking this session with the rest; `tools.<id>(input).handle` is a call's handle at once.",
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
  short: `Top-level bindings stay defined for the next kernel call and over a kernel restart; the result names each one that would come back dead. reset: true starts an empty kernel.\n\n${PSYCHOSCRIPT_SENTENCES.imports} ${PSYCHOSCRIPT_SENTENCES.language} A timer, or work a cell started and did not await, runs on after the cell answers, and its end wakes the session.`,
  shortLimit: PSYCHOSCRIPT_SENTENCES.limit,
  held: HELD,
  heldShort: heldWith(""),
}

/** A role's short form of the runtime's words: what it needs to write a cell, and the tools it can call. */
const describeRole = (limits: Limits, words: EngineWords, tools: ReadonlyArray<Reached>) => `${words.opening} ${words.short}

The result is what the code printed, then the value of its last expression; promises in a returned array or object are awaited. Top-level await works. Give \`description\`, a few words in the present tense, whenever the cell calls tools or changes anything: the user sees it as the call's header.

\`attach(...paths: string[])\` shows you image files after this call. An image a tool returns reaches your code as a marker with its path ("${IMAGE_NOTE}").

Every other tool is a function on \`tools\`, listed below: \`await tools.<name>(input)\` runs it and resolves to its result (its output, or its text). Read a tool's docs before its first call: \`tools.docs(name)\`. A refused or failed call throws; catch it to continue. ${words.heldShort} A tool that joins or leaves later is announced in a message.

Calls you start without awaiting run at the same time, so start every call that doesn't need another's result, then await them together: \`const [a, b] = await Promise.all([tools.shell({ command: "git status --short" }), tools.read({ path: "a.ts" })])\`. \`tools.all([...])\` and \`tools.map(items, fn, { concurrency? })\` settle each as \`{ ok, value | error }\`.

Limits: ${limits.timeoutMs / 1000} s of compute per call, paused while tool calls run; ${words.shortLimit} You see at most ${limits.viewChars.toLocaleString("en-US")} characters of output, its head and tail: keep large data in variables and print what you need. Kernel calls run one at a time, so put independent work in one cell.

## Tools

${catalog(tools)}`

const describeWith = (limits: Limits, words: EngineWords, direct: boolean, tools?: ReadonlyArray<Reached>) => `${words.opening}

${words.persists}${words.missing}

The result is what the code printed (console.log and friends), then the value of its last expression; promises in a returned array or object are awaited, so \`({ a: tools.x(…), b: tools.y(…) })\` shows both results. Top-level await works.

Describing a call: description is a few words in the present tense saying what the cell does ("Merge the skill-dollar worker", "Run the failing tests"); the user sees it as the call's header, over the tool calls the cell made. Give one whenever the cell calls tools or changes anything; leave it out for a quick computation.

${ATTACH}

${tools === undefined ? directTools(words.held) : runtimeTools(direct, words.held)}

Limits: ${limits.timeoutMs / 1000} s of compute per call, paused while tool calls run; ${words.limit} You see at most ${limits.viewChars.toLocaleString("en-US")} characters of output, its head and tail; ${MAX_DISPLAY_CHARS / 1024} KiB at most are kept. Keep large data in variables and print what you need. Kernel calls in one session run one at a time, so put independent work in one cell rather than in several kernel calls.${tools === undefined ? `

Use the kernel to compute, to run several tool calls in one step, in parallel where they don't depend on each other, to transform or filter tool results, and to keep data between steps. Call a tool directly for a single call whose full result you want to read.` : `

## Tools

${catalog(tools)}`}`
