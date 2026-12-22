/**
 * The psychoscript engine behind today's worker boundary (frame.ts on fd 3 and 4): the same frame loop as the Bun
 * worker (program.ts `runWorker`), with cells run by a psychoscript `experimental.session()` instead of Bun's realm.
 * Chosen by the kernel's `engine` option (every agent's, as each host installs it) or per agent by `engines`.
 *
 * - A cell is TypeScript: Bun's transpiler strips its types, and the last expression statement is shown
 *   (`__kernelShow`), its promise and the promises one level inside it awaited, as Bun's worker does.
 * - Top-level `let`, `const`, `var`, `function` and `class` live in the session; a bare `x = 1` lands on its
 *   `globalThis` (`undeclaredAssignment: "create"`).
 * - `tools` is a program object rebuilt from each cell's listing (the prelude, psycho-prelude.psycho.txt); every call
 *   goes through Bun's own `makeTools` in this process (its `ToolCore`), so held calls (StillRunning with `.handle`),
 *   shell, subagent and call handles, `tools.start`, `tools.docs` and `docs.search` are the Bun worker's. A live
 *   handle crosses as an object of getters over the live one and host methods, and survives a restart (psycho-lift.ts).
 * - A snapshot is the whole session (`session.save()`), carried by one binding; functions, closures, classes and
 *   promises come back with it.
 * - The compute limit is the host's (it pauses while calls run); the VM yields to this process's loop, so a cut is
 *   heard while a cell computes, and `MAX_WORKER_RSS_BYTES` stops a cell whose process grows past it.
 *
 * @module
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { Cause, Clock, Context, Data, Deferred, Effect, Exit, Fiber, Option, Path, FileSystem, Predicate, Result, Schedule, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { parseSync, type Directive, type ExpressionStatement, type ImportDeclarationSpecifier, type Statement } from "oxc-parser"
import { Host as Psycho, Runtime, toBytes, type Runtime as Psychoscript } from "psychoscript/effect"
import { CALL_LOST, Omission, type ContinuationOutcome, type Evaluation, type Json, type Listing, type Snapshot, type SnapshotBinding, type Withheld } from "../frame.ts"
import { MAX_ATTACHMENTS_PER_CELL, MAX_BINDING_BYTES, MAX_CALLS_PER_CELL, MAX_CONTINUATIONS, MAX_DISPLAY_CHARS, MAX_DISPLAY_HEAD_CHARS, MAX_SOURCE_CHARS } from "../limits.ts"
import { makeBoundedOutput } from "../output.ts"
import { notHere, reasonFor } from "../tools.ts"
import { reaching } from "./declarations.ts"
import { errorText, IDLE_TIMER_MS, idleTimerText, makeAttach, makeTools, toolPath, type Evaluator, type Host, type Ledger, type ToolCore } from "./program.ts"
import { jsonInputOf, notJsonAt, pathOfKeys } from "./json-input.ts"
import { bunFilesOf, fetchOf, fsOf, pathOf, performanceOf, processOf, type MachineServices } from "./psycho-host.ts"
import { crossing, Crossing, isHostObject, isHostValue, makeLifting, notAMethod, settled, Thrown, type HostObject, type HostValue, type Revived } from "./psycho-lift.ts"
import { restoredShells } from "./shell-handle.ts"

/** The psychoscript build the snapshots are written in: a restore into another build fails, and its bindings are lost. */
export const PSYCHOSCRIPT_VERSION = "0.17.0"

/** The process size past which the running cell is stopped: the stand-in for a heap limit the engine does not have. */
export const MAX_WORKER_RSS_BYTES = 1024 * 1024 * 1024

/** What the cell is told when its process grew past `MAX_WORKER_RSS_BYTES`. */
const TRIPPED = `RangeError: The kernel worker grew past ${MAX_WORKER_RSS_BYTES / 1024 / 1024} MB; the cell was stopped and the worker retires`

/**
 * The program side of the kernel: guest code, in psychoscript's own subset, that runs inside each session before any
 * cell (timers, console, the shown value, the call promise, `tools`, all and map). It is text this module reads and
 * hands the engine; no host module imports it (psycho-prelude.test.ts).
 */
export const PRELUDE_URL = new URL("./psycho-prelude.psycho.txt", import.meta.url)

/** The prelude's text. */
export const readPrelude = Effect.gen(function* () {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(yield* path.fromFileUrl(PRELUDE_URL))
})

/** The services a psychoscript worker runs on: the machine's (psycho-host.ts). */
export type PsychoServices = MachineServices

/** The namespaces a tool path holds beside its tool, as program.ts `makeTools` gives them. */
const NAMESPACES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["shell", ["handle", "list"]],
  ["subagent", ["handle", "list"]],
  ["handles", ["handle", "list"]],
]

/** The modules a cell can import, each the host global the session reaches it by. */
const MODULES = new Map([
  ["fs", "__fs"],
  ["node:fs", "__fs"],
  ["fs/promises", "__fsPromises"],
  ["node:fs/promises", "__fsPromises"],
  ["path", "__path"],
  ["node:path", "__path"],
])

// ── display ─────────────────────────────────────────────────────────────────

/** What the program hands `console` or shows: data as it crossed, a marker where a function was, bytes, dates, collections. */
type Shown = Schema.Json | typeof Psycho.functionMarker | Uint8Array | Date | ReadonlyMap<Shown, Shown> | ReadonlySet<Shown> | ReadonlyArray<Shown> | { readonly [key: string]: Shown }
/** What `Bun.inspect` is given for a shown value: the value, a function's marker as `[Function]`. */
type Inspected = Shown | FunctionShown | ReadonlyMap<Inspected, Inspected> | ReadonlySet<Inspected> | ReadonlyArray<Inspected> | { readonly [key: string]: Inspected }

const FUNCTION_SHOWN = { [Bun.inspect.custom]: () => "[Function]" }
type FunctionShown = typeof FUNCTION_SHOWN

/** The program's own words for a value that cannot cross (an error, a BigInt): `__kernelText`. */
const toldOf = Schema.decodeUnknownOption(Schema.Struct({ __kernelText: Schema.String }))

const markers = (value: Shown, depth: number): Inspected => {
  if (value === Psycho.functionMarker) return FUNCTION_SHOWN
  if (depth > 5) return value
  if (Array.isArray(value)) return value.map((each: Shown) => markers(each, depth + 1))
  if (!Predicate.isObject(value) || value instanceof Uint8Array || value instanceof Date) return value
  if (value instanceof Map) return new Map([...value].map(([key, each]) => [markers(key, depth + 1), markers(each, depth + 1)]))
  if (value instanceof Set) return new Set([...value].map((each) => markers(each, depth + 1)))
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, markers(each, depth + 1)]))
}

/** A logged or shown value as text: a string as itself, the program's own words for what cannot cross, else Bun.inspect. */
const display = (value: Shown): string => {
  if (Predicate.isString(value)) return value
  return Option.getOrElse(Option.map(toldOf(value), (told) => told.__kernelText), () =>
    Result.getOrElse(Result.try(() => Bun.inspect(markers(value, 0), { depth: 4 })), (cause) => `[a value that cannot be shown: ${errorText(cause)}]`),
  )
}

// ── cells ───────────────────────────────────────────────────────────────────

const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser", deadCodeElimination: false, trimUnusedImports: false })
const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** The name an import specifier takes from its module. */
const importedName = (specifier: ImportDeclarationSpecifier & { readonly type: "ImportSpecifier" }): string => {
  if (specifier.imported.type === "Identifier") return specifier.imported.name
  return String(specifier.imported.value)
}

/** One import specifier as a declaration over the module's host global. */
const declarationOf = (specifier: ImportDeclarationSpecifier, global: string): string => {
  if (specifier.type !== "ImportSpecifier") return `const ${specifier.local.name} = ${global};`
  return `const { ${quoted(importedName(specifier))}: ${specifier.local.name} } = ${global};`
}

/**
 * A cell's top-level imports of the modules it can reach, as declarations: an import binds for its own cell alone in
 * a session, a declaration for every cell after it and across a restart. Any other import stays for the engine to refuse.
 */
const importsAsDeclarations = (code: string): string => {
  const parsed = parseSync("cell.js", code, { lang: "js", sourceType: "module" })
  if (parsed.errors.length > 0) return code
  let out = code
  for (const statement of [...parsed.program.body].reverse()) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue
    for (const global of Option.toArray(Option.fromUndefinedOr(MODULES.get(String(statement.source.value)))))
      out = `${out.slice(0, statement.start)}${statement.specifiers.map((specifier) => declarationOf(specifier, global)).join(" ")}${out.slice(statement.end)}`
  }
  return out
}

/**
 * A statement whose value the cell shows: an expression statement. A cell that is only a string (`'done'`) parses as a
 * directive and is shown, as on Bun; only `"use strict"` is the mode it names.
 */
const isShownStatement = (statement: Directive | Statement): statement is ExpressionStatement =>
  statement.type === "ExpressionStatement" && !("directive" in statement && statement.directive === "use strict")

/**
 * A cell as the session runs it: types stripped, imports of the reachable modules as declarations, and its last
 * expression statement shown. A cell that does not parse as JavaScript after the strip goes as it is, so the
 * engine's own syntax error reaches the model.
 */
export const compileCell = (source: string): string => {
  const stripped = importsAsDeclarations(transpiler.transformSync(source))
  const parsed = parseSync("cell.js", stripped, { lang: "js", sourceType: "module" })
  if (parsed.errors.length > 0) return stripped
  return Option.match(Option.filter(Option.fromUndefinedOr(parsed.program.body.at(-1)), isShownStatement), {
    onNone: () => stripped,
    onSome: (last) => `${stripped.slice(0, last.start)}await __kernelShow(await (${stripped.slice(last.expression.start, last.expression.end)}));${stripped.slice(last.end)}`,
  })
}

/** A cell that tries to rebind the kernel's own namespace, in the engine's words. */
const OWN_NAMESPACE = /^TypeError: Cannot assign to constant '(kernel|tools)'\.$/
/** A call of a tool path the program's `tools` lacks, in the engine's words. */
const MISSING_TOOL = /^TypeError: (tools(?:\.[A-Za-z_$][\w$]*)+) is not a function\.?$/

/**
 * A cell's error as the display shows it: Bun's head without the engine's stack lines (their line numbers are the
 * stripped code's), the kernel's namespace and a call of a tool the listing lacks in Bun's words.
 */
const shownError = (message: string, unknownWords: (path: string) => string): string => {
  const head = message.split("\n").filter((line) => !/^\s+at /.test(line)).join("\n")
  const own = Option.map(Option.fromNullishOr(OWN_NAMESPACE.exec(head)), (match) => `TypeError: ${match[1]} is the kernel's own namespace; choose another name`)
  const missing = Option.map(Option.fromNullishOr(MISSING_TOOL.exec(head)), (match) => `Error: ${unknownWords(String(match[1]).slice("tools.".length))}`)
  return Option.getOrElse(Option.orElse(own, () => missing), () => head)
}

// ── evaluator ───────────────────────────────────────────────────────────────

/** The prelude did not load: the worker cannot run a cell. */
class PreludeFailed extends Data.TaggedError("PreludeFailed")<{ readonly message: string }> {}
/** A tool call made by a cell that has ended. */
class CellEnded extends Data.TaggedError("CellEnded")<{ readonly message: string }> {}

/** How a call ended, as the program reads it: never a rejection, so a StillRunning keeps its handle across. */
const HandleHeld = Schema.Struct({ handle: Schema.declare(isHostValue) })
const handleHeldOf = Schema.decodeUnknownOption(HandleHeld)
const errorNameOf = (cause: unknown): string => {
  if (cause instanceof Error) return cause.name
  return "Error"
}
const errorMessageOf = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  return errorText(cause)
}
/** What a call answered, as a host value; anything else (undefined) as none. */
const answerOf = Schema.decodeUnknownOption(Schema.declare(isHostValue))
/** A failure as the program catches it, with the error's own message. */
const caught = crossing

/** The session's names a probe gives back, and the rows of `__kernelDead`. */
const decodeNames = Schema.decodeUnknownOption(Schema.Array(Schema.String))
const decodeDead = Schema.decodeUnknownOption(Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Omission.fields.reason), Schema.Array(Schema.String)])))
/** Why a cell's leftover work is not kept running: the session runs its most continuations already. */
export const refusedWords = `This cell left work running, but ${MAX_CONTINUATIONS} continuations already run in this session, the most: it is not kept running. Its timers are cleared, and nothing that awaits its calls in flight runs`
/** Why a dropped continuation's waits fail: its end was told already, or it ran under an earlier kernel. */
export const continuationLostWords = (id: string) =>
  `The work cell ${id} left running was lost at the kernel's restart: it is not run again (its end was told already, or it ran in an earlier kernel)`
const lostAnswer = (cell: Option.Option<{ readonly id: string }>) => ({ ok: false, name: "ContinuationLost", message: continuationLostWords(Option.match(cell, { onNone: () => "", onSome: (each) => each.id })) })
/** The most a restore waits for a dropped continuation's program to end. */
const DROP_MS = 2_000
/** Cell ids as a program's JSON. */
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
/** The binding that carries a saved session. */
const decodeCarried = Schema.decodeUnknownOption(Schema.Struct({ psychoscript: Schema.String, session: Schema.String }))

/**
 * One cell's program: its id (the host's), what it writes, its host calls in flight and how many it made, and how
 * it answered. A cell answers when its top level ends; work it did not await runs on in the same program (the
 * prelude's `__kernelDrain`) as its continuation, whose end the host is told with what it wrote after the answer.
 */
interface CellRun {
  readonly id: string
  output: ReturnType<typeof makeBoundedOutput>
  readonly inflight: Set<Promise<unknown>>
  calls: number
  /** Whether the cell answered with a continuation running (`true`) or once its program ended (`false`). */
  readonly answered: Deferred.Deferred<boolean>
  fiber: Option.Option<Fiber.Fiber<Option.Option<string>>>
  /** Its program ended: a call it makes now is refused, as one from a cell that has ended. */
  over: boolean
  /** Its continuation was stopped at its compute bound. */
  stopped: boolean
  /** A call it awaited across a restart was lost: it ends `lost`, whatever it did after. */
  lost: boolean
  /** It answered with work left running, which runs on as its continuation. */
  continuing: boolean
  /** Its program's runs: a save while it runs suspends the run and resumes it as the next, whose end alone is told. */
  runs: number
}
/** The cell whose program makes a host call: the run's own, as psychoscript runs each program on its own context. */
class CellOf extends Context.Service<CellOf, CellRun>()("dotfiles-opencode/kernel/psycho/CellOf") {}
const newOutput = () => makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS, separator: "\n" })

/** The cell that runs: its fiber, the bindings as they stood before it, and whether a cut is stopping it. */
interface Running {
  readonly fiber: Fiber.Fiber<Option.Option<string>>
  readonly program: CellRun
  readonly before: ReadonlyMap<string, number>
  cutting: boolean
}

/**
 * The psychoscript evaluator: program.ts `makeEvaluator`'s shape, so `runWorker` serves it unchanged. Its Effects run
 * on `services`; `exit` ends the worker's process, with its code: a cell's `process.exit`, and a worker past its
 * memory cap, which retires once its snapshot is sent.
 */
export const makePsychoEvaluator =
  (services: Context.Context<PsychoServices>, exit: (code: number) => Effect.Effect<void>) =>
  (host: Host, workingDirectory: string): Evaluator => {
    const run = Effect.runPromiseWith(services)
    const runFork = Effect.runForkWith(services)
    /** The running cell's output; a continuation writes to its own. */
    let output = newOutput()
    /** The cells whose programs still run, by id: the running cell and each continuation. */
    const programs = new Map<string, CellRun>()
    /** The cell a host call is made for, across the tool's own awaits (a shell handle's later checks). */
    const making = new AsyncLocalStorage<CellRun>()
    /** The lasting key of the call being made now (`begin`), told to the host with it. */
    let keying = Option.none<string>()
    let cellCount = 0
    let listing: ReadonlyArray<Listing> = []
    let withheld: ReadonlyArray<Withheld> = []
    let running = false
    let strays: Array<string> = []
    let attached: Array<string> = []
    let maps: Array<Ledger> = []
    let sleeps = 0
    let lastCut = Option.none<Json>()
    let calls = 0
    /** The fetches in flight: a long timer beside one guards it, not a sleep (as Bun's worker counts them). */
    let fetching = 0
    // A wait on a timer is not compute (spec "How a cell ends"): once the open cell's code is idle with a timer of it
    // armed (the prelude's `__kernelRestLater`), the host is told it rests, until a timer rings or a call answers.
    /** Whether the host was last told the open cell rests. */
    let rested = false
    /** Tells the host whether the open cell, `id`, rests; a program that is not the open cell's tells nothing. */
    const rest = (id: string, resting: boolean) => {
      if (rested === resting || !Option.exists(current, (each) => each.program.id === id)) return
      rested = resting
      for (const tell of Option.toArray(Option.fromUndefinedOr(host.resting))) tell(id, resting)
    }
    /**
     * A sleep of IDLE_TIMER_MS or more that the open cell awaits with no call or fetch in flight sleeps the turn away:
     * refused at once, in Bun's words (program.ts `refuseIdle`). A continuation's sleep is its own.
     */
    const refuseIdle = (ms: number) =>
      Effect.flatMap(Effect.serviceOption(CellOf), (cell) => {
        const open = Option.filter(cell, (each) => Option.exists(current, (now) => now.program === each))
        if (Option.isNone(open) || !(ms >= IDLE_TIMER_MS) || open.value.inflight.size > 0 || fetching > 0) return Effect.void
        return Effect.fail(new Crossing({ name: "IdleTimer", message: idleTimerText(ms) }))
      })
    const exposed: Array<ToolCore> = []
    makeTools(
      () => listing,
      () => withheld,
      (id, input, mark) => {
        const cell = Option.fromUndefinedOr(making.getStore())
        const key = Option.getOrUndefined(keying)
        const reply = run(
          Effect.suspend(() => {
            if (Option.match(cell, { onNone: () => !running, onSome: (each) => each.over }))
              return Effect.fail(new CellEnded({ message: "A tool call from a cell that has ended" }))
            const made = Option.getOrUndefined(Option.map(cell, (each) => each.id))
            return Effect.flatMap(Effect.fromResult(jsonInputOf(id, input)), (json) => Effect.tryPromise({ try: () => host.call(id, json, mark, made, key), catch: (cause) => cause }))
          }),
        )
        // In flight for its cell's program, which waits for it before it ends (`drain`).
        for (const each of Option.toArray(cell)) {
          each.inflight.add(reply)
          const forget = () => void each.inflight.delete(reply)
          reply.then(forget, forget)
        }
        return reply
      },
      (ledger) => void maps.push(ledger),
      (core) => void exposed.push(core),
    )
    const core = exposed[0]!
    /** Runs `work` as cell `cell`'s, when a cell's program asks: the host calls it makes are that cell's. */
    const within = <A>(cell: Option.Option<CellRun>, work: () => A): A =>
      Option.match(cell, { onNone: work, onSome: (each) => making.run(each, work) })
    /** A namespace function of a tool path (`tools.shell.handle`), called with `args`, and what it answered. */
    const namespaceCall = (path: string, key: string, args: ReadonlyArray<Json>): Effect.Effect<Option.Option<HostValue>, Thrown> =>
      Option.match(Option.flatMap(core.namespace(path), (functions) => Option.fromUndefinedOr(functions.get(key))), {
        onNone: () => Effect.fail(new Thrown({ cause: notAMethod(`${toolPath(path)}.${key} is not a function`) })),
        onSome: (method) =>
          Effect.flatMap(Effect.serviceOption(CellOf), (cell) =>
            Effect.try({ try: () => within(cell, () => method(...args)), catch: (cause) => new Thrown({ cause }) }),
          ).pipe(Effect.flatMap(settled), Effect.map(answerOf)),
      })
    /** The live handle of `id`, built again by its namespace: a shell's, a subagent's, or a call's. */
    const revive = (id: string): Effect.Effect<HostObject, Thrown> => {
      let path = "handles"
      if (id.startsWith("sh_")) path = "shell"
      else if (id.startsWith("ses_")) path = "subagent"
      return Effect.flatMap(namespaceCall(path, "handle", [id]), (value) =>
        Option.match(Option.filter(value, isHostObject), {
          onNone: () => Effect.fail(new Thrown({ cause: new Crossing({ name: "Error", message: `no handle ${id}` }) })),
          onSome: Effect.succeed,
        }),
      )
    }
    /** The shells a restore kept, all from one `tools.shell.list()`: a kernel restart makes no call per shell. */
    const reviveShells = (ids: ReadonlyArray<string>) =>
      Effect.flatMap(namespaceCall("shell", "list", []), (value) =>
        Option.match(Option.filter(value, Array.isArray), {
          // Not a list: no shell is taken for gone; each builds itself at its first use.
          onNone: () => Effect.fail(new Thrown({ cause: new Crossing({ name: "Error", message: "tools.shell.list() did not answer a list" }) })),
          onSome: (listed: ReadonlyArray<HostValue>) => Effect.succeed<ReadonlyMap<string, Revived>>(restoredShells(ids, listed.filter(isHostObject))),
        }),
      )
    const { lift, codec, checkRestored, isLost } = makeLifting({ one: revive, many: { takes: (id) => id.startsWith("sh_"), revive: reviveShells } })
    const liftAnswer = (value: Option.Option<HostValue>) => Option.getOrUndefined(Option.map(value, lift))
    /** How a call ended, as the program reads it: never a rejection, so a StillRunning keeps its handle across. */
    const outcome = (answer: Effect.Effect<Option.Option<HostValue>, Thrown>) =>
      answer.pipe(
        Effect.map((value) => ({ ok: true, value: liftAnswer(value) })),
        Effect.catch((thrown) => {
          const failed = { ok: false, name: errorNameOf(thrown.cause), message: errorMessageOf(thrown.cause) }
          return Effect.succeed(Option.match(handleHeldOf(thrown.cause), { onNone: () => failed, onSome: (held) => ({ ...failed, handle: lift(held.handle) }) }))
        }),
      )
    // Each call the cell began, by token: its promise, as program.ts made it (held calls and handles included).
    const begun = new Map<string, { readonly answer: Effect.Effect<Option.Option<HostValue>, Thrown>; readonly handle: Effect.Effect<Option.Option<HostValue>, Thrown> }>()
    let tokens = 0
    /** A promise of a call, awaited as an Effect: what it answered, or what it threw. */
    const awaited = <A>(promise: () => PromiseLike<A>) => Effect.map(Effect.tryPromise({ try: promise, catch: (cause) => new Thrown({ cause }) }), answerOf)
    /** The withheld tools the listing does not also offer. */
    const unlisted = () =>
      withheld.flatMap((tool) => {
        if (listing.some((each) => each.id === tool.id)) return []
        return [tool.id]
      })
    /** Why a cell has no tool `id`, in Bun's words (program.ts `makeTools`). */
    const unknownWords = (id: string) => `${notHere(toolPath(id), reasonFor(withheld, id))}. Tools: ${listing.map((tool) => toolPath(tool.id)).sort().join(", ") || "none"}`
    const ledgers = new Map<number, Ledger & { items: Array<Json> }>()
    /** A timer the cell awaits (`setTimeout`, `Bun.sleep`): counted, as Bun's worker counts `Bun.sleep`, and stopped with its call. */
    // Durable: its deadline is saved with the session, so a timer a restore brings back still rings.
    /** The continuations a restore drops (their end told, or run under an earlier host): each program ends without running its code. */
    const dropping = new Set<string>()
    const durableSleep = Psycho.durableFn({
      start: ([ms]) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (running) sleeps++
          return { until: now + Math.max(0, Number(ms) || 0) }
        }),
      // A dropped continuation's sleep answers at once: its program, its timers gone, ends.
      wait: (data) =>
        Effect.flatMap(Effect.serviceOption(CellOf), (cell) =>
          Option.match(Option.filter(cell, (each) => dropping.has(each.id)), {
            onSome: () => Effect.void,
            onNone: () => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Math.max(0, data.until - now))),
          }),
        ),
      cancel: () => Effect.void,
    })
    const attach = makeAttach(workingDirectory, () => running, (path) => {
      if (attached.includes(path)) return true
      if (attached.length >= MAX_ATTACHMENTS_PER_CELL) return false
      attached.push(path)
      return true
    })
    /** Starts a call of tool `path` (explicit: its handle is the answer) and gives the token the program awaits it by. */
    const begin = (path: string, input: Json, explicit: boolean) => {
      // Unique past this worker, as its cell's id is: a call's token is its lasting key, by which a restored
      // continuation rejoins it.
      const token = `${Option.getOrElse(Option.map(Option.fromUndefinedOr(making.getStore()), (cell) => cell.id), () => "")}.${++tokens}`
      keying = Option.some(token)
      const made = Result.try(() => core.call(path, input, explicit))
      keying = Option.none()
      // Heard at once, so a failure the program never awaits is not also an unhandled one.
      for (const each of Option.toArray(Result.getSuccess(made))) each.catch(() => {})
      // The whole call is in flight for its cell's program, not only its host requests: a tool's own work between them
      // (a shell's, building its handle) leaves the program waiting on it, and `drain` must not take that for quiet.
      for (const cell of Option.toArray(Option.fromUndefinedOr(making.getStore())))
        for (const promise of Option.toArray(Result.getSuccess(made))) {
          // Forgotten in the tick it settles, before anything awaiting it runs: a cell that awaited it leaves none open.
          const forget = () => void cell.inflight.delete(promise)
          cell.inflight.add(promise)
          promise.then(forget, forget)
        }
      begun.set(
        token,
        Result.match(made, {
          onFailure: (cause) => ({ answer: Effect.fail(new Thrown({ cause })), handle: Effect.fail(new Thrown({ cause })) }),
          onSuccess: (promise) => ({ answer: awaited(() => promise), handle: awaited(() => promise.handle) }),
        }),
      )
      return token
    }
    const tokenOf = (token: string) => Option.fromUndefinedOr(begun.get(token))
    /**
     * Cell `cell` runs on as its continuation, which answers it; refused by name at its top level's end when
     * MAX_CONTINUATIONS already run (the program then ends, its timers cleared).
     */
    const runsOn = (cell: CellRun): Effect.Effect<void, Crossing> => {
      if (cell.continuing) return Effect.void
      const live = [...programs.values()].filter((each) => each.continuing && !each.over && each !== cell).length
      if (live >= MAX_CONTINUATIONS) return Effect.fail(new Crossing({ name: "RangeError", message: refusedWords }))
      cell.continuing = true
      return Deferred.succeed(cell.answered, true)
    }
    /**
     * Waits again for call `token`, made by this session's worker before a restart, as its continuation's: the host
     * hands its answer over, never running it again; or it is lost (`CallLost`), and so is the continuation.
     */
    const rejoin = (token: string): Effect.Effect<Option.Option<HostValue>, Thrown> =>
      Effect.flatMap(Effect.serviceOption(CellOf), (cell) =>
        Option.match(Option.flatMap(cell, (each) => Option.map(Option.fromUndefinedOr(host.rejoin), (ask) => ({ each, ask }))), {
          onNone: () => noSuchCall,
          onSome: ({ each, ask }) => {
            const reply = ask(token, each.id)
            each.inflight.add(reply)
            const forget = () => void each.inflight.delete(reply)
            reply.then(forget, forget)
            // Lost: named so, and so is the continuation that waited on it.
            const answer = awaited(() => reply).pipe(
              Effect.tapError((thrown) =>
                Effect.sync(() => {
                  if (!(thrown.cause instanceof Error) || thrown.cause.message !== CALL_LOST) return
                  thrown.cause.name = "CallLost"
                  each.lost = true
                }),
              ),
            )
            begun.set(token, { answer, handle: answer })
            return answer
          },
        }),
      )
    const noSuchCall = Effect.fail(new Thrown({ cause: new Crossing({ name: "Error", message: "no such call" }) }))
    const kernelHost = {
      begin: Psycho.fn(([id, input, explicit]) =>
        Effect.flatMap(Effect.serviceOption(CellOf), (cell) => {
          const made = Option.match(cell, { onNone: () => calls, onSome: (each) => each.calls })
          // A dropped continuation makes no call: the error its code sees is its loss, by name.
          if (Option.exists(cell, (each) => dropping.has(each.id))) return Effect.fail(new Crossing(lostAnswer(cell)))
          if (made >= MAX_CALLS_PER_CELL) return Effect.fail(new Crossing({ name: "Error", message: `More than ${MAX_CALLS_PER_CELL} tool calls in one cell` }))
          Option.match(cell, { onNone: () => void calls++, onSome: (each) => void each.calls++ })
          return Effect.flatMap(Effect.fromResult(jsonInputOf(String(id), input)), (json) => Effect.try({ try: () => within(cell, () => begin(String(id), json, explicit === true)), catch: caught }))
        }),
      ),
      // Safe to run again (a suspend interrupts it, and the resumed run calls it again): it waits, the call ran once, at
      // `begin`. A restored worker has no such token: it rejoins the call its key names (`rejoin`).
      // A dropped continuation's wait answers ContinuationLost: its outermost promise rejects, named, and no call is made.
      await: Psycho.fn(([token]) => Effect.flatMap(Effect.serviceOption(CellOf), (cell) => Option.match(Option.filter(cell, (each) => dropping.has(each.id)), {
        onSome: () => Effect.succeed(lostAnswer(cell)),
        onNone: () => outcome(Option.match(tokenOf(String(token)), { onNone: () => rejoin(String(token)), onSome: (call) => call.answer })),
      })), {
        type: "async",
        snapshot: codec,
        idempotent: true,
      }),
      handle: Psycho.fn(([token]) => outcome(Option.match(tokenOf(String(token)), { onNone: () => noSuchCall, onSome: (call) => call.handle })), {
        type: "async",
        snapshot: codec,
        idempotent: true,
      }),
      ns: Psycho.fn(([path, key, args]) => outcome(namespaceCall(String(path), String(key), args)), { type: "async", snapshot: codec }),
      listing: Psycho.fn(() => ({ ids: listing.map((tool) => tool.id), withheld: unlisted(), namespaces: NAMESPACES })),
      unknown: Psycho.fn(([id]) => unknownWords(String(id))),
      notJson: Psycho.fn(([id, keys, what]) => notJsonAt(String(id), pathOfKeys(keys), `a ${String(what)}`)),
      list: Psycho.fn(() => core.list()),
      docs: Psycho.fn(([id]) => Effect.try({ try: () => core.docs(String(id)), catch: caught })),
      search: Psycho.fn(([query, limit]) => Effect.try({ try: () => core.search(query, limit), catch: caught })),
      now: Psycho.fn(() => Clock.currentTimeMillis),
      // A cell's program writes to its cell: a continuation to its own output, never the open cell's.
      print: Psycho.fn(([values]) =>
        Effect.map(Effect.serviceOption(CellOf), (cell) => {
          const text = values.map(display).join(" ")
          Option.match(cell, { onNone: () => void output.append(text), onSome: (each) => void each.output.append(text) })
        }),
      ),
      /**
       * The cell's program after its top level (`__kernelDrain`): waits for the cell's host calls in flight and answers
       * how many it waited on, or after a moment none. The first that waits answers the cell: it runs on as its continuation.
       */
      // Safe to run again: it only waits.
      drain: Psycho.fn(
        () =>
          Effect.flatMap(Effect.serviceOption(CellOf), (cell) =>
            Option.match(cell, {
              onNone: () => Effect.succeed(0),
              onSome: (each) =>
                Effect.gen(function* () {
                  const open = [...each.inflight]
                  // None: answered at once, so a look lets the program's own reactions run and no timer fall due.
                  if (open.length === 0) return 0
                  yield* runsOn(each)
                  yield* Effect.forEach(open, (reply) => Effect.ignore(Effect.tryPromise(() => reply)), { discard: true })
                  return open.length
                }),
            }),
          ),
        { type: "async", idempotent: true },
      ),
      /**
       * The cell's program after its top level waits on its own timers alone (`true`), or one rang (`false`): the first
       * answers the cell, which runs on as its continuation, and its compute stands still while it waits.
       */
      rests: Psycho.fn(([waiting]) =>
        Effect.flatMap(Effect.serviceOption(CellOf), (cell) =>
          Effect.forEach(
            Option.toArray(cell),
            (each) =>
              Effect.map(Effect.when(runsOn(each), Effect.succeed(waiting === true)), () => {
                for (const tell of Option.toArray(Option.fromUndefinedOr(host.resting))) tell(each.id, waiting === true)
              }),
            { discard: true },
          ),
        ),
      ),
      /** The cell whose program runs this: a call it awaits is its own, never another cell's to wait on again. */
      cell: Psycho.fn(() => Effect.map(Effect.serviceOption(CellOf), (cell) => Option.getOrNull(Option.map(cell, (each) => each.id)))),
      /** Whether cell `id`'s program still runs. */
      running: Psycho.fn(([id]) => programs.has(String(id))),
      sleep: durableSleep,
      /** A timer the program arms with `ms`: refused when it is a sleep of the open cell's that sleeps the turn away. */
      refuseIdle: Psycho.fn(([ms]) => refuseIdle(Number(ms))),
      /** Cell `id`'s code is idle with a timer of it armed (`true`), or runs again. */
      idles: Psycho.fn(([resting, id]) => rest(String(id), resting === true)),
      /** Answers once the code running now, and the reactions it settled, ran: the program's next turn. */
      later: Psycho.fn(() => Effect.yieldNow, { type: "async", idempotent: true }),
      lost: Psycho.fn(([id]) => isLost(String(id))),
      lostText: Psycho.fn(([id]) => continuationLostWords(String(id))),
      mapBegin: Psycho.fn(([count]) => {
        const id = ledgers.size + maps.length + 1
        const ledger: Ledger & { items: Array<Json> } = { items: [], states: Array.from({ length: Number(count) }, () => ({ kind: "notStarted" as const })), done: false }
        ledgers.set(id, ledger)
        maps.push(ledger)
        return id
      }),
      mapItem: Psycho.fn(([id, index, kind, value]) => {
        for (const ledger of Option.toArray(Option.fromUndefinedOr(ledgers.get(Number(id))))) {
          if (kind === "items") ledger.items.splice(0, ledger.items.length, ...value)
          else if (kind === "running") ledger.states[Number(index)] = { kind: "running" }
          else ledger.states[Number(index)] = { kind: "finished", value }
        }
      }),
      mapDone: Psycho.fn(([id]) => {
        for (const ledger of Option.toArray(Option.fromUndefinedOr(ledgers.get(Number(id))))) ledger.done = true
      }),
    }
    const origin = Effect.runSync(Clock.currentTimeNanos)
    const runtime = Runtime.make({
      globalObject: { name: "globalThis", undeclaredAssignment: "create" },
      modules: Object.fromEntries(MODULES),
      translate: { functions: "mark", promises: "await" },
      globals: () => {
        const files = fsOf(workingDirectory)
        return {
          __kernel: kernelHost,
          __fs: files.sync,
          __fsPromises: files.promises,
          __path: pathOf(workingDirectory),
          attach: Psycho.fn((paths) => Effect.try({ try: () => attach(...paths), catch: caught })),
          kernel: {
            bindings: Psycho.fn(([filter]) => bindingsList(String(filter ?? ""))),
            cut: Psycho.getter(() => Option.getOrUndefined(lastCut)),
          },
          Bun: { sleep: durableSleep, ...bunFilesOf(workingDirectory) },
          performance: performanceOf(origin),
          fetch: fetchOf((work) =>
            Effect.acquireUseRelease(
              Effect.sync(() => void fetching++),
              () => work,
              () => Effect.sync(() => void fetching--),
            ),
          ),
          // Writes outside the console reach the host on the output pipe, as a Bun cell's do (W4).
          process: processOf(workingDirectory, exit),
        }
      },
    })
    let session = runtime.experimental.session()
    /** The names the prelude bound: never a cell's binding. */
    let preludeNames = new Set<string>()
    /** Runs `code` in the session to its end: none, or the failure the cell shows. */
    const settle = (code: string): Effect.Effect<Option.Option<string>, never, PsychoServices> =>
      Effect.suspend(() => session.eval(code)).pipe(
        Effect.map((result) => {
          if (result.ok) return Option.none()
          return Option.some(shownError(result.error.message, unknownWords))
        }),
        Effect.catchCause((cause) => Effect.succeed(Option.some(errorText(Cause.squash(cause))))),
      )
    /** Runs a cell's program in the session to its end, as the cell's: none, or the failure the cell shows. */
    const runProgram = (code: string, cell: CellRun): Effect.Effect<Option.Option<string>, never, PsychoServices> =>
      runOf(Effect.suspend(() => session.program(code, { runId: cell.id }).run()), cell)
    /** Runs a cell's program (`run`) as cell `cell`'s: what it failed with to show, if it did. */
    const runOf = (run: Effect.Effect<Psychoscript.Outcome, unknown, PsychoServices>, cell: CellRun): Effect.Effect<Option.Option<string>, never, PsychoServices> =>
      run.pipe(
        Effect.provideService(CellOf, cell),
        Effect.map((result) => {
          if (result.ok) return Option.none()
          return Option.some(shownError(result.error.message, unknownWords))
        }),
        Effect.catchCause((cause) => Effect.succeed(Option.some(errorText(Cause.squash(cause))))),
      )
    const ready = run(
      Effect.gen(function* () {
        const failed = yield* settle(yield* Effect.orDie(readPrelude))
        for (const message of Option.toArray(failed)) return yield* Effect.die(new PreludeFailed({ message: `the kernel prelude failed: ${message}` }))
        preludeNames = new Set([...session.bindings().map((each) => each.name), "globalThis"])
      }),
    )
    /** Each session binding a cell made, with the last cell that wrote it. */
    const written = () =>
      new Map(
        session.bindings().flatMap((each) => {
          if (preludeNames.has(each.name)) return []
          return [[each.name, each.lastCell] as const]
        }),
      )
    /** The names a bare assignment put on the session's globalThis. */
    const globalNames = Effect.suspend(() => session.eval("Object.keys(globalThis)")).pipe(
      Effect.map((result): ReadonlyArray<string> => {
        if (!result.ok) return []
        return Option.getOrElse(decodeNames(result.value), () => [])
      }),
      Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])),
    )
    const bindingsList = (filter: string): ReadonlyArray<{ readonly name: string; readonly kind: string; readonly bytes: number }> =>
      session.bindings().flatMap((each) => {
        if (preludeNames.has(each.name) || !each.name.includes(filter)) return []
        return [{ name: each.name, kind: "value", bytes: each.sizeHint }]
      })
    let current = Option.none<Running>()
    /**
     * The bindings a restore would give back dead, named for the snapshot: each one that reaches a host stream (a fetch
     * Response, its body or a reader) or a call still in flight, and each whose functions read one of those. Read after
     * every cell, a cut and a restore (the snapshot itself is synchronous); the program side is `__kernelDead`.
     */
    let dead: ReadonlyArray<Omission> = []
    const readDead = Effect.gen(function* () {
      const names = [...written().keys(), ...(yield* globalNames)].filter((name) => /^[A-Za-z_$][\w$]*$/.test(name))
      if (names.length === 0) return void (dead = [])
      const probe = `__kernelDead([${names.map((name) => `[${quoted(name)}, () => ${name}]`).join(", ")}])`
      const result = yield* Effect.catchCause(Effect.suspend(() => session.eval(probe)), () => Effect.succeed({ ok: false } as const))
      if (!result.ok) return
      for (const rows of Option.toArray(decodeDead(result.value))) {
        const streams = rows.flatMap(([name, why]): ReadonlyArray<Omission> => Option.toArray(Option.map(Option.fromNullishOr(why), (reason) => ({ name, reason }))))
        const known = new Set(streams.map((each) => each.name))
        const functions = rows.flatMap(([name, why, sources]) => {
          if (known.has(name) || Predicate.isNotNull(why) || sources.length === 0) return []
          return [{ name, sources }]
        })
        dead = [...streams, ...reaching(functions, [...known]).map((each): Omission => ({ name: each.name, reason: `uses ${each.uses}` }))]
      }
    })
    const changedSince = (before: ReadonlyMap<string, number>) =>
      [...written()].flatMap(([name, cell]) => {
        if (before.get(name) === cell) return []
        return [name]
      })
    // The stand-in for a heap limit: the VM yields to this loop while it computes, so a cell past the size is stopped.
    // The session still holds what the cell allocated, so a tripped worker retires: its snapshot is the last one taken
    // before the cell (what the cell bound since is lost, as a Bun kill loses it), and it exits once that is sent.
    let tripped = false
    let lastSaved: Snapshot = { bindings: [], omitted: [] }
    /** The bindings as they stood at the last save, each with the cell that last wrote it. */
    let savedCells: ReadonlyMap<string, number> = new Map()
    const retireIn = (millis: number) => void runFork(Effect.andThen(Effect.sleep(millis), exit(0)))
    runFork(
      Effect.repeat(
        Effect.suspend(() => {
          if (process.memoryUsage.rss() <= MAX_WORKER_RSS_BYTES) return Effect.void
          return Option.match(current, {
            onNone: () => Effect.void,
            onSome: (cell) => {
              tripped = true
              return Effect.asVoid(Fiber.interrupt(cell.fiber))
            },
          })
        }),
        Schedule.spaced("100 millis"),
      ),
    )
    const evaluation = (ok: boolean, bindings: ReadonlyArray<string>): Evaluation => ({ ok, display: output.read(), truncated: output.truncated(), bindings, attached })
    const isCurrent = (cell: Running) => Option.exists(current, (each) => each === cell)
    /** Runs one cell to its end, or to the cut that stops it. */
    const evaluateCell = (source: string, tools: ReadonlyArray<Listing>, withholding: ReadonlyArray<Withheld>, cut: Option.Option<Json>) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => ready)
        const cellRun: CellRun = {
          id: Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(host.current), (current) => current()), () => `cell-${++cellCount}`),
          output: newOutput(),
          inflight: new Set(),
          calls: 0,
          answered: Deferred.makeUnsafe<boolean>(),
          fiber: Option.none(),
          over: false,
          stopped: false,
          lost: false,
          continuing: false,
          runs: 0,
        }
        output = cellRun.output
        for (const text of strays) output.append(text)
        strays = []
        attached = []
        maps = []
        sleeps = 0
        calls = 0
        lastCut = cut
        listing = tools
        withheld = withholding
        if (source.length > MAX_SOURCE_CHARS) {
          output.append(`RangeError: The code is over ${MAX_SOURCE_CHARS} characters`)
          return evaluation(false, [])
        }
        const compiled = Result.try(() => compileCell(source))
        if (Result.isFailure(compiled)) {
          output.append(errorText(compiled.failure))
          return evaluation(false, [])
        }
        yield* settle("__kernelSync()")
        const globalsBefore = yield* globalNames
        const before = written()
        running = true
        // The handles a restore brought back are checked first, while this cell's calls are served (no call is served
        // during a restore): one the registry lost is named by this cell's answer.
        yield* checkRestored
        const deadBefore = new Set(dead.map((each) => each.name))
        // Timers and calls an earlier cell left are armed again inside this one: a cell's host calls end with it. After
        // its top level the program waits for the calls it left (`__kernelDrain`): what follows them is its continuation.
        programs.set(cellRun.id, cellRun)
        const fiber = yield* Effect.forkDetach(runProgram(`__kernelResume();${compiled.success}\n;await __kernelDrain();`, cellRun))
        cellRun.fiber = Option.some(fiber)
        const cell: Running = { fiber, before, cutting: false, program: cellRun }
        current = Option.some(cell)
        rested = false
        // The cell answers once its top level ended with calls in flight, or once its program ended.
        const ending = Effect.flatMap(Fiber.await(fiber), (exit) => Effect.as(Deferred.succeed(cellRun.answered, false), exit))
        const ended = yield* Effect.forkDetach(ending)
        const continues = yield* Deferred.await(cellRun.answered)
        // A cut stopped it: the cut answers with the cell as it stood, without the stop's own words.
        if (!isCurrent(cell) || cell.cutting) return evaluation(true, [])
        current = Option.none()
        rested = false
        running = false
        // A continuation's top level ended without a failure: only an ended program has one to show.
        let failure = Option.none<string>()
        if (!continues) failure = failureOf(yield* Fiber.join(ended))
        if (continues) runFork(continued(cellRun, ended, cellRun.runs))
        else {
          cellRun.over = true
          programs.delete(cellRun.id)
        }
        if (tripped) {
          output.append(TRIPPED)
          // No snapshot may come (a host without one): the tripped worker still retires.
          retireIn(5_000)
        } else for (const message of Option.toArray(failure)) output.append(message)
        // What the cell bound, read before the dead-binding probe, which reads every binding.
        const changed = changedSince(before)
        const added = (yield* globalNames).filter((name) => !globalsBefore.includes(name))
        yield* readDead
        // A binding this cell made dead (a handle it found lost) is named in its answer, as one the cell made.
        const deadened = dead.flatMap((each) => {
          if (deadBefore.has(each.name)) return []
          return [each.name]
        })
        const answer = evaluation(Option.isNone(failure) && !tripped, [...new Set([...changed, ...added, ...deadened])])
        // What the continuation writes from now is its own, told with its end.
        if (!continues) return answer
        cellRun.output = newOutput()
        return { ...answer, continues }
      })
    /** What a cell's program ended with to show: none, its failure, or the cause that stopped it. */
    const failureOf = (exit: Exit.Exit<Option.Option<string>>) =>
      Exit.match(exit, { onSuccess: (failed) => failed, onFailure: (cause) => Option.some(errorText(Cause.squash(cause))) })
    /** Tells the end of cell `cell`'s continuation, once its program ended: how, and what it wrote after its answer. */
    const continued = (cell: CellRun, ended: Fiber.Fiber<Exit.Exit<Option.Option<string>>>, run: number) =>
      Effect.gen(function* () {
        const exit = yield* Fiber.join(ended)
        // Suspended by a save and resumed: the resumed run tells the end.
        if (cell.runs !== run) return
        cell.over = true
        programs.delete(cell.id)
        const failure = failureOf(exit)
        let outcome: ContinuationOutcome = "succeeded"
        if (cell.stopped) outcome = "cut"
        else if (cell.lost) outcome = "lost"
        if (outcome !== "cut" && Option.isSome(failure)) {
          if (outcome === "succeeded") outcome = "failed"
          cell.output.append(failure.value)
        }
        for (const tell of Option.toArray(Option.fromUndefinedOr(host.continued))) tell(cell.id, outcome, cell.output.read())
      })
    /** A save's options: the state stays under the binding size once encoded. */
    const saving = { maxBytes: Math.floor((MAX_BINDING_BYTES * 3) / 4) }
    /**
     * Saves the session whole, carried by its first binding by name; past the size, every binding is named too large.
     * A continuation runs: its programs are suspended into the save and resumed in place. One that cannot be suspended
     * now (a host call in flight) leaves the last save standing, and each binding written since is named `live`.
     */
    const save = (): Effect.Effect<Snapshot, never, PsychoServices> =>
      Effect.gen(function* () {
        const names = [...written().keys()].sort()
        if (programs.size > 0) {
          const suspended = yield* Effect.exit(suspendInPlace)
          if (Exit.isSuccess(suspended)) return { ...carry(names, suspended.value), continuations: [...programs.keys()] }
          const since = changedSince(savedCells)
          return { bindings: lastSaved.bindings, omitted: [...lastSaved.omitted.filter((each) => !since.includes(each.name)), ...since.map((name): Omission => ({ name, reason: "live" }))] }
        }
        if (names.length === 0) {
          savedCells = written()
          return { bindings: [], omitted: [] }
        }
        const saved = yield* Effect.exit(Effect.suspend(() => session.save(saving)))
        if (Exit.isSuccess(saved)) return carry(names, saved.value)
        savedCells = written()
        return { bindings: [], omitted: names.map((name) => ({ name, reason: "too-large" as const })) }
      })
    /** The saved session `state`, carried by binding `names`' first; the others point at it. */
    const carry = (names: ReadonlyArray<string>, state: Parameters<typeof toBytes>[0]): Snapshot => {
      savedCells = written()
      const [carrier = "", ...rest] = names
      const carried: Json = { psychoscript: PSYCHOSCRIPT_VERSION, session: Base64.encode(toBytes(state)) }
      const bindings: Array<SnapshotBinding> = [{ name: carrier, value: carried }, ...rest.map((name) => ({ name, value: { in: carrier } }))]
      const live = new Set(names)
      lastSaved = { bindings, omitted: dead.filter((each) => live.has(each.name)) }
      return lastSaved
    }
    /** Suspends every program running (the continuations) into one saved state, then runs each on from it. */
    const suspendInPlace = Effect.gen(function* () {
      const suspended = yield* Effect.suspend(() => session.suspend(saving))
      const back = yield* Effect.orDie(runtime.experimental.resume(suspended.state))
      session = back.session
      yield* resumeRuns(back.programs)
      return suspended.state
    })
    /**
     * Runs resumed programs on, each as its cell's next run, whose end alone is told. One whose cell this worker never
     * ran (a restore) runs as its own continuation, with no cell to answer.
     */
    const resumeRuns = (resumed: ReadonlyArray<{ readonly runId: string; readonly program: { readonly run: () => Effect.Effect<Psychoscript.Outcome, unknown, PsychoServices> } }>) =>
      Effect.forEach(
        resumed,
        ({ runId, program }) =>
          Effect.gen(function* () {
            const cell = Option.getOrElse(Option.fromUndefinedOr(programs.get(runId)), () => orphanOf(runId))
            programs.set(runId, cell)
            cell.runs++
            const fiber = yield* Effect.forkDetach(runOf(program.run(), cell))
            cell.fiber = Option.some(fiber)
            runFork(continued(cell, yield* Effect.forkDetach(Fiber.await(fiber)), cell.runs))
          }),
        { discard: true },
      )
    /** A cell an earlier worker ran, whose program a restore resumed: already answered, and its output its own. */
    const orphanOf = (id: string): CellRun => ({
      id,
      output: newOutput(),
      inflight: new Set(),
      calls: 0,
      answered: Deferred.makeUnsafe<boolean>(),
      fiber: Option.none(),
      over: false,
      stopped: false,
      lost: false,
      continuing: true,
      runs: 0,
    })
    /** Restores a saved session, if `bindings` carries one this build can read: the names it gave back. */
    const restoreSession = (bindings: ReadonlyArray<SnapshotBinding>) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => ready)
        const carried = Option.flatMap(Option.fromUndefinedOr(bindings.find((each) => Option.isSome(decodeCarried(each.value)))), (each) => decodeCarried(each.value))
        if (Option.isNone(carried)) return []
        const bytes = Base64.decode(carried.value.session)
        if (Result.isFailure(bytes)) return []
        // A save taken while continuations ran holds them suspended: the session resumes, and they run on.
        const reopened = yield* Effect.exit(
          Effect.catch(
            Effect.map(runtime.experimental.restore(bytes.success), (idle) => ({ session: idle, programs: [] })),
            () => runtime.experimental.resume(bytes.success),
          ),
        )
        if (Exit.isFailure(reopened)) return []
        session = reopened.value.session
        // A continuation whose end the host already told is not run again: it would do its work twice.
        const told = new Set(Option.getOrElse(Option.map(Option.fromUndefinedOr(host.ended), (ended) => ended()), (): ReadonlyArray<string> => []))
        // One an earlier host ran, which this host did not park, has no tools here and was told lost with that host:
        // it is not run, and is named lost (never run on, so its calls are never made twice and it never ends twice).
        const keeps = Option.map(Option.flatMap(Option.fromUndefinedOr(host.keeps), (keeps) => keeps()), (ids) => new Set(ids))
        const served = (id: string) => Option.match(keeps, { onNone: () => true, onSome: (ids) => ids.has(id) })
        const again = reopened.value.programs.filter((each) => !told.has(each.runId) && served(each.runId))
        const ended = reopened.value.programs.filter((each) => told.has(each.runId) || !served(each.runId))
        for (const each of ended.filter((one) => !told.has(one.runId)))
          for (const tell of Option.toArray(Option.fromUndefinedOr(host.continued))) tell(each.runId, "lost", "")
        yield* settle(`__kernelRestored(${encodeIds(again.map((each) => each.runId))}, ${encodeIds(ended.map((each) => each.runId))})`)
        // Each dropped program runs to its end, its sleeps and waits answered so that none of its code runs: an ended
        // program leaves the session, so no later save carries it.
        for (const each of ended) dropping.add(each.runId)
        yield* Effect.forEach(ended, (each) => Effect.timeout(Effect.ignore(runOf(each.program.run(), orphanOf(each.runId))), DROP_MS).pipe(Effect.ignore), { concurrency: MAX_CONTINUATIONS, discard: true })
        for (const each of ended) dropping.delete(each.runId)
        for (const each of again) for (const tell of Option.toArray(Option.fromUndefinedOr(host.resumed))) tell(each.runId)
        yield* resumeRuns(again)
        yield* readDead
        const have = new Set([...written().keys(), ...(yield* globalNames)])
        return bindings.flatMap((each) => {
          if (have.has(each.name)) return [each.name]
          return []
        })
      })
    return {
      cut: () => {
        running = false
        const before = Option.match(current, { onNone: () => new Map<string, number>(), onSome: (cell) => cell.before })
        current = Option.none()
        rested = false
        return { evaluation: evaluation(true, changedSince(before)), ledgers: maps.filter((ledger) => !ledger.done), sleeps }
      },
      // The cut's moment: the running cell is stopped, and its stop has settled, so the session is idle for its snapshot.
      moment: () =>
        run(
          Option.match(current, {
            onNone: () => Effect.void,
            onSome: (cell) => {
              cell.cutting = true
              // The worker retires after the cut: every program in it stops, so the session is idle for its snapshot.
              const stopping = [cell.fiber, ...[...programs.values()].flatMap((each) => Option.toArray(each.fiber))]
              return Effect.andThen(
                Effect.ignore(Effect.timeout(Fiber.interruptAll(stopping), "1 second")),
                Effect.andThen(
                  Effect.sync(() => {
                    for (const each of programs.values()) each.over = true
                    programs.clear()
                  }),
                  readDead,
                ),
              )
            },
          }),
        ),
      evaluate: (source: string, tools: ReadonlyArray<Listing>, withholding: ReadonlyArray<Withheld>, cut?: Json): Promise<Evaluation> =>
        run(evaluateCell(source, tools, withholding, Option.fromUndefinedOr(cut))),
      uncaught: (cause: unknown) => {
        if (running) output.append(`Uncaught: ${errorText(cause)}`)
        else if (strays.length < 20) strays.push(`Uncaught (after an earlier cell ended): ${errorText(cause)}`)
      },
      /** Stops cell `id`'s continuation (its compute used, or its handle cancelled): it ends `cut`, its timers cleared. */
      stop: (id: string) => {
        for (const cell of Option.toArray(Option.fromUndefinedOr(programs.get(id)))) {
          cell.stopped = true
          for (const fiber of Option.toArray(cell.fiber)) runFork(Fiber.interrupt(fiber))
          runFork(Effect.ignore(settle(`__kernelForget(${encodeIds([id])}[0])`)))
        }
      },
      snapshot: (): Snapshot | Promise<Snapshot> => {
        if (!tripped) return run(save())
        retireIn(200)
        return lastSaved
      },
      restore: (bindings: ReadonlyArray<SnapshotBinding>): Promise<ReadonlyArray<string>> => run(restoreSession(bindings)),
    }
  }
