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
 * - A cell can outlive its turn (../CELL-OUTLIVES-TURN.md): the host ends the turn (`outlive`) and the cell runs on. What a
 *   cell prints, attaches, calls and waits on is its own (`CellRun`), whichever cell is open; the session gives a name
 *   declared again to the newer cell, and the older one keeps its own. Before each top-level line a mark says where the
 *   cell stands, and in a cell that runs on waits for the host to store that line.
 * - A snapshot is the whole session (`session.save()`), carried by one binding; functions, closures, classes and
 *   promises come back with it. A running cell is suspended into it, so a next worker resumes the cell where it stood.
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
import { reaching, topLevelOf } from "./declarations.ts"
import { errorText, IDLE_TIMER_MS, idleTimerText, makeAttach, makeTools, toolPath, type Evaluator, type Host, type Ledger, type ToolCore } from "./program.ts"
import { jsonInputOf, notJsonAt, pathOfKeys } from "./json-input.ts"
import { bunFilesOf, fetchOf, fsOf, pathOf, performanceOf, processOf, type MachineServices, type Reach } from "./psycho-host.ts"
import { crossing, Crossing, isHostObject, isHostValue, makeLifting, notAMethod, settled, Thrown, type AsCell, type HostObject, type HostValue, type Revived } from "./psycho-lift.ts"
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
 * `source` with a mark before each top-level statement that runs, as Bun's cells have (cell-scope.ts): the cell says it
 * starts the line, and waits for its word when it runs on. The marks are calls of host functions the worker had before
 * cells ran on: a save with a running cell in it resumes only on the same set of them, and a session keeps the prelude it
 * was saved with, so a mark needs nothing new of either. It awaits its word only once the types are stripped (`waiting`):
 * the transpiler reads a top-level await as a module's, where a top-level `this` is something else.
 */
const markedOf = (source: string): string =>
  Option.match(topLevelOf(source), {
    onNone: () => source,
    onSome: ({ marks, lines }) => {
      const parts: Array<string> = []
      let from = 0
      for (const { at, line } of marks) {
        parts.push(source.slice(from, at), `;__kernel.running(null, ${line}, ${lines}) && __kernel.later(${line}, ${lines});`)
        from = at
      }
      return [...parts, source.slice(from)].join("")
    },
  })

/** `code`, a marked cell stripped of its types, each mark awaiting its word. */
const waiting = (code: string) => code.replace(/(__kernel\.running\(null, \d+, \d+\) && )(__kernel\.later\()/g, "$1await $2")

/**
 * A cell as the session runs it: its lines marked, types stripped, imports of the reachable modules as declarations, and
 * its last expression statement shown. A cell that does not parse as JavaScript after the strip goes as it is, so the
 * engine's own syntax error reaches the model.
 */
export const compileCell = (source: string): string => {
  const stripped = importsAsDeclarations(waiting(transpiler.transformSync(markedOf(source))))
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
 * One cell's program and all that is its own. A cell answers when its top level ends, or when the host ends its turn
 * first (`outlived`): it then runs on to its last line. Work its top level did not await runs on in the same program
 * (the prelude's `__kernelDrain`), as its continuation when the cell answered first. The end of a cell that runs on is
 * told with what it wrote after its answer.
 */
interface CellRun {
  readonly id: string
  readonly listing: ReadonlyArray<Listing>
  readonly withheld: ReadonlyArray<Withheld>
  readonly cut: Option.Option<Json>
  output: ReturnType<typeof makeBoundedOutput>
  readonly attached: Array<string>
  readonly maps: Array<Ledger>
  sleeps: number
  /** The bindings, the globals and the dead bindings as they stood before it: what differs is what it bound. */
  before: ReadonlyMap<string, number>
  globals: ReadonlyArray<string>
  dead: ReadonlySet<string>
  /** Its host calls in flight, and how many it made. */
  readonly inflight: Set<Promise<unknown>>
  /** The waits its program has on its calls: a call may have answered, as a save suspended the program, that its code has not heard. */
  readonly hearing: Set<Deferred.Deferred<void>>
  calls: number
  /** Its fetches and file operations in flight. */
  working: number
  /** A timer of it is armed. */
  timed: boolean
  /** The host was last told that it rests. */
  rested: boolean
  /** Its turn is over as far as this evaluator says: its work past the top level runs on (`true`), or its program ended. */
  readonly answered: Deferred.Deferred<boolean>
  /** How its last run ended. */
  readonly ended: Deferred.Deferred<Exit.Exit<Option.Option<string>>>
  fiber: Option.Option<Fiber.Fiber<Option.Option<string>>>
  /** Its program's run, whose end alone counts: a save suspends it (0) and resumes it as another. */
  run: number
  /** Its program ended: a call it makes now is refused, as one from a cell that has ended. */
  over: boolean
  /** It was stopped, at its compute bound or by its handle. */
  stopped: boolean
  /** A cut is stopping it. */
  cutting: boolean
  /** A call it awaited across a restart was lost: it ends `lost`, whatever it did after. */
  lost: boolean
  /** Its top level ended with work left running, which runs on as its continuation; or an earlier worker answered it. */
  continuing: boolean
  /** The host ended its turn first: it runs on, and asks before each line. */
  outlived: boolean
  line: number
  lines: number
  /** The line it waits to start, and the host's word that it may. */
  starting: Option.Option<{ readonly line: number; readonly word: Promise<void> }>
  /** The host was told that it reached the machine (a file, a fetch) since the last save. */
  moved: boolean
}
/** The cell whose program makes a host call: the run's own, as psychoscript runs each program on its own context. */
class CellOf extends Context.Service<CellOf, CellRun>()("dotfiles-opencode/kernel/psycho/CellOf") {}
const cellHere = Effect.serviceOption(CellOf)
const newOutput = () => makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS, separator: "\n" })

/** Whether `cell` runs past its answer. */
const runsPast = (cell: CellRun) => (cell.continuing || cell.outlived) && !cell.over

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
    let cellCount = 0
    const newCell = (id: string, own: Partial<CellRun> = {}): CellRun => ({
      id,
      listing: [],
      withheld: [],
      cut: Option.none(),
      output: newOutput(),
      attached: [],
      maps: [],
      sleeps: 0,
      before: new Map(),
      globals: [],
      dead: new Set(),
      inflight: new Set(),
      hearing: new Set(),
      calls: 0,
      working: 0,
      timed: false,
      rested: false,
      answered: Deferred.makeUnsafe<boolean>(),
      ended: Deferred.makeUnsafe<Exit.Exit<Option.Option<string>>>(),
      fiber: Option.none(),
      run: 0,
      over: false,
      stopped: false,
      cutting: false,
      lost: false,
      continuing: false,
      outlived: false,
      line: 1,
      lines: 1,
      starting: Option.none(),
      moved: false,
      ...own,
    })
    /** The cell the host asked for last, whether it is open or not. */
    let latest = newCell("")
    /** The open cell. */
    let current = Option.none<CellRun>()
    const isOpen = (cell: CellRun) => Option.contains(current, cell)
    /** The cells whose programs run, by id: the open cell and each that runs on. */
    const programs = new Map<string, CellRun>()
    /** The cell a host call is made for, across the tool's own awaits (a shell handle's later checks). */
    const making = new AsyncLocalStorage<CellRun>()
    /** The lasting key of the call being made now (`begin`), told to the host with it. */
    let keying = Option.none<string>()
    let strays: Array<string> = []

    // A wait is not compute (spec "How a cell ends"): once every program's code is idle, a cell with a timer of it armed
    // rests, and so does one with nothing of its own in flight while another's work is (it may wait on that cell's
    // promise): as on Bun (program.ts `waits`). The host is told, and its compute stands still until something settles.
    const busy = (cell: CellRun) => cell.inflight.size > 0 || cell.working > 0 || Option.isSome(cell.starting)
    const waits = (cell: CellRun) => Option.isNone(cell.starting) && (cell.timed || (!busy(cell) && [...programs.values()].some((other) => other !== cell && (busy(other) || other.timed))))
    const rest = (cell: CellRun, resting: boolean) => {
      if (cell.rested === resting) return
      cell.rested = resting
      for (const tell of Option.toArray(Option.fromUndefinedOr(host.resting))) tell(cell.id, resting)
    }
    /** The code of cell `id` runs again, and so may that of a cell which waits on no timer of its own. */
    const woke = (id: string) => {
      for (const each of programs.values()) if (each.id === id || !each.timed) rest(each, false)
      probe()
    }
    /** Every program's code is idle, with timers of `owners` armed: each cell that waits rests. */
    const idled = (owners: ReadonlySet<string>) => {
      for (const each of programs.values()) each.timed = owners.has(each.id)
      for (const each of programs.values()) if (waits(each)) rest(each, true)
    }
    /** The look for idle cells: one at a time, none during a save, which suspends every program. */
    let probing = Option.none<Fiber.Fiber<unknown>>()
    let probes = { held: false, again: false }
    const probe = () => {
      if (probes.held || Option.isSome(probing)) {
        probes.again = true
        return
      }
      if (programs.size === 0) return
      const look = settle("await __kernel.later(); __kernel.idles(true, null, [...__kernelTimers.values()].map((timer) => timer.cell))")
      probing = Option.some(runFork(Effect.andThen(look, Effect.sync(() => {
        probing = Option.none()
        probeAgain()
      }))))
    }
    const probeAgain = () => {
      if (!probes.again) return
      probes.again = false
      probe()
    }
    /** Runs `save` with no look for idle cells beside it. */
    const withoutProbes = <A, E, R>(save: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        probes.held = true
        return Effect.forEach(Option.toArray(probing), Fiber.await, { discard: true })
      }).pipe(
        Effect.andThen(save),
        Effect.ensuring(Effect.sync(() => {
          probes.held = false
          probeAgain()
        })),
      )

    /** The cell is to reach the machine: from the last save it moved, which the host hears first, and once. */
    const touches = (cell: CellRun) => {
      if (cell.moved || isOpen(cell)) return Effect.void
      cell.moved = true
      return Effect.forEach(Option.toArray(Option.fromUndefinedOr(host.moved)), (tell) => Effect.promise(() => tell(cell.id)), { discard: true })
    }
    /** A file operation or a fetch, as the cell's that makes it: it moved, and it waits on one that is `async`. */
    const onMachine: Reach = <A, E, R>(work: Effect.Effect<A, E, R>, type: "sync" | "async") =>
      Effect.flatMap(cellHere, (cell) =>
        Option.match(cell, {
          onNone: (): Effect.Effect<A, E | Crossing, R> => work,
          onSome: (each) => {
            if (isDropped(each)) return refused(cell)
            if (type === "sync") return Effect.andThen(touches(each), work)
            return Effect.acquireUseRelease(
              Effect.sync(() => void each.working++),
              () => Effect.andThen(touches(each), work),
              () => Effect.sync(() => {
                each.working--
                woke(each.id)
              }),
            )
          },
        }),
      )
    /**
     * A sleep of IDLE_TIMER_MS or more that a cell awaits at its top level with no call or fetch in flight sleeps the turn
     * away: refused at once, in Bun's words (program.ts `refuseIdle`). A continuation's sleep is its own.
     */
    const refuseIdle = (ms: number) =>
      Effect.flatMap(cellHere, (cell) => {
        const own = Option.filter(cell, (each) => !each.continuing)
        if (Option.isNone(own) || !(ms >= IDLE_TIMER_MS) || busy(own.value)) return Effect.void
        return Effect.fail(new Crossing({ name: "IdleTimer", message: idleTimerText(ms) }))
      })
    const exposed: Array<ToolCore> = []
    /** The cell whose code asks: the one the call is made for, else the newest. */
    const asking = () => Option.getOrElse(Option.fromUndefinedOr(making.getStore()), () => latest)
    makeTools(
      () => asking().listing,
      () => asking().withheld,
      (id, input, mark) => {
        const cell = Option.fromUndefinedOr(making.getStore())
        const key = Option.getOrUndefined(keying)
        const reply = run(
          Effect.suspend(() => {
            if (Option.match(cell, { onNone: () => Option.isNone(current), onSome: (each) => each.over }))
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
      (ledger) => void asking().maps.push(ledger),
      (core) => void exposed.push(core),
    )
    const core = exposed[0]!
    /** Runs `work` as cell `cell`'s, when a cell's program asks: the host calls it makes are that cell's. */
    const within = <A>(cell: Option.Option<CellRun>, work: () => A): A =>
      Option.match(cell, { onNone: work, onSome: (each) => making.run(each, work) })
    /**
     * Runs `work` as the cell's whose program asks (a handle's method, a namespace's function), open or run on past its
     * turn: the host refuses a call of no cell once none is open. A dropped continuation makes none.
     */
    const asCell: AsCell = (work) =>
      Effect.flatMap(cellHere, (cell) => {
        if (Option.exists(cell, isDropped)) return Effect.mapError(refused(cell), (cause) => new Thrown({ cause }))
        return Effect.try({ try: () => within(cell, work), catch: (cause) => new Thrown({ cause }) })
      })
    /** A namespace function of a tool path (`tools.shell.handle`), called with `args`, and what it answered. */
    const namespaceCall = (path: string, key: string, args: ReadonlyArray<Json>): Effect.Effect<Option.Option<HostValue>, Thrown> =>
      Option.match(Option.flatMap(core.namespace(path), (functions) => Option.fromUndefinedOr(functions.get(key))), {
        onNone: () => Effect.fail(new Thrown({ cause: notAMethod(`${toolPath(path)}.${key} is not a function`) })),
        onSome: (method) => asCell(() => method(...args)).pipe(Effect.flatMap(settled), Effect.map(answerOf)),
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
    const { lift, codec, checkRestored, isLost } = makeLifting({ one: revive, many: { takes: (id) => id.startsWith("sh_"), revive: reviveShells } }, asCell)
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
    /** The withheld tools `cell`'s listing does not also offer. */
    const unlisted = ({ listing, withheld }: CellRun) =>
      withheld.flatMap((tool) => {
        if (listing.some((each) => each.id === tool.id)) return []
        return [tool.id]
      })
    /** Why `cell` has no tool `id`, in Bun's words (program.ts `makeTools`). */
    const unknownWords = ({ listing, withheld }: CellRun, id: string) => `${notHere(toolPath(id), reasonFor(withheld, id))}. Tools: ${listing.map((tool) => toolPath(tool.id)).sort().join(", ") || "none"}`
    const ledgers = new Map<number, Ledger & { items: Array<Json> }>()
    /** A timer the cell awaits (`setTimeout`, `Bun.sleep`): counted, as Bun's worker counts `Bun.sleep`, and stopped with its call. */
    // Durable: its deadline is saved with the session, so a timer a restore brings back still rings.
    /**
     * The cells a restore drops (their end told, or run under an earlier host): each program is run to its end with its
     * waits answered lost, so what a later cell awaits of it rejects by name. It makes no call, reaches no file or fetch,
     * and starts no line.
     */
    const dropping = new Set<string>()
    const isDropped = (cell: CellRun) => dropping.has(cell.id)
    const refused = (cell: Option.Option<CellRun>) => Effect.fail(new Crossing(lostAnswer(cell)))
    const durableSleep = Psycho.durableFn({
      start: ([ms]) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          return { until: now + Math.max(0, Number(ms) || 0) }
        }).pipe(Effect.tap(() => Effect.map(cellHere, (cell) => { for (const each of Option.toArray(cell)) each.sleeps++ }))),
      // A dropped continuation's sleep answers at once: its program, its timers gone, ends.
      wait: (data) =>
        Effect.flatMap(cellHere, (cell) =>
          Option.match(Option.filter(cell, isDropped), {
            onSome: () => Effect.void,
            onNone: () => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Math.max(0, data.until - now))),
          }),
        ),
      cancel: () => Effect.void,
    })
    /** `attach` of a cell. Only an answer carries images: past it, the cell's end names what the next cell is to attach. */
    const attach = (cell: Option.Option<CellRun>) =>
      makeAttach(workingDirectory, () => Option.exists(cell, (each) => !each.over), (path) => {
        for (const each of Option.toArray(cell)) {
          if (runsPast(each)) each.output.append(`[${path} was attached after this cell's answer, so it is not shown; attach it in a next cell]`)
          else if (each.attached.length >= MAX_ATTACHMENTS_PER_CELL && !each.attached.includes(path)) return false
          else if (!each.attached.includes(path)) each.attached.push(path)
        }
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
     * Cell `cell`'s top level ended with work left running, which answers it; refused by name when MAX_CONTINUATIONS
     * already run on (the program then ends, its timers cleared). One whose turn ended first answered then.
     */
    const runsOn = (cell: CellRun): Effect.Effect<void, Crossing> => {
      if (runsPast(cell)) return Effect.void
      const live = [...programs.values()].filter((each) => runsPast(each) && each !== cell).length
      if (live >= MAX_CONTINUATIONS) return Effect.fail(new Crossing({ name: "RangeError", message: refusedWords }))
      cell.continuing = true
      if (isOpen(cell)) current = Option.none()
      // A cell that runs on is told of its rest as one: the host of an automation's cell heard none.
      cell.rested = false
      return Deferred.succeed(cell.answered, true)
    }
    /** The host's word that `cell` may start line `line`: asked once, however often a save interrupts the wait. */
    const wordFor = (cell: CellRun, line: number, lines: number) =>
      Option.getOrElse(Option.map(Option.filter(cell.starting, (each) => each.line === line), (each) => each.word), () => {
        const word = Option.match(Option.fromUndefinedOr(host.ahead), { onNone: () => Effect.runPromise(Effect.void), onSome: (ahead) => ahead(cell.id, line, lines) })
        cell.starting = Option.some({ line, word })
        return word
      })
    /** `cell` stands at line `line` of `lines`. */
    const stands = (cell: CellRun, line: number, lines: number) => {
      cell.line = line
      cell.lines = lines
    }
    /** A cell that runs on waits for the host to store line `line`, then starts it. */
    const heard = (line: number, lines: number) =>
      Effect.flatMap(cellHere, (cell) => {
        if (Option.exists(cell, isDropped)) return refused(cell)
        return Effect.forEach(
          Option.toArray(cell),
          (each) =>
            Effect.map(Effect.promise(() => wordFor(each, line, lines)), () => {
              each.starting = Option.none()
              stands(each, line, lines)
              woke(each.id)
            }),
          { discard: true },
        )
      })
    /**
     * Waits again for call `token`, made by this session's worker before a restart, as its continuation's: the host
     * hands its answer over, never running it again; or it is lost (`CallLost`), and so is the continuation.
     */
    const rejoin = (token: string): Effect.Effect<Option.Option<HostValue>, Thrown> =>
      Effect.flatMap(cellHere, (cell) =>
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
    /** What `ask` answers for the cell whose program asks, else for the newest one. */
    const ofCell = <A>(ask: (cell: CellRun) => A) => Effect.map(cellHere, (cell) => within(cell, () => ask(Option.getOrElse(cell, () => latest))))
    const triedOf = <A>(ask: () => A) => Effect.flatMap(cellHere, (cell) => Effect.try({ try: () => within(cell, ask), catch: caught }))
    /** `wait`, counted among what `cell` has yet to hear of its calls. */
    const heardBy = <A, E, R>(cell: Option.Option<CellRun>, wait: Effect.Effect<A, E, R>) =>
      Option.match(cell, {
        onNone: () => wait,
        onSome: (each) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const heard = Deferred.makeUnsafe<void>()
              each.hearing.add(heard)
              return heard
            }),
            () => wait,
            (heard) => {
              each.hearing.delete(heard)
              return Deferred.succeed(heard, void 0)
            },
          ),
      })
    const kernelHost = {
      begin: Psycho.fn(([id, input, explicit]) =>
        Effect.flatMap(cellHere, (cell) => {
          const made = Option.match(cell, { onNone: () => 0, onSome: (each) => each.calls })
          if (made >= MAX_CALLS_PER_CELL) return Effect.fail(new Crossing({ name: "Error", message: `More than ${MAX_CALLS_PER_CELL} tool calls in one cell` }))
          if (Option.exists(cell, isDropped)) return refused(cell)
          for (const each of Option.toArray(cell)) each.calls++
          return Effect.flatMap(Effect.fromResult(jsonInputOf(String(id), input)), (json) => Effect.try({ try: () => within(cell, () => begin(String(id), json, explicit === true)), catch: caught }))
        }),
      ),
      // Safe to run again (a suspend interrupts it, and the resumed run calls it again): it waits, the call ran once, at
      // `begin`. A restored worker has no such token: it rejoins the call its key names (`rejoin`).
      // A dropped continuation's wait answers ContinuationLost: its outermost promise rejects, named, and no call is made.
      await: Psycho.fn(([token]) => Effect.flatMap(cellHere, (cell) => Option.match(Option.filter(cell, isDropped), {
        onSome: () => Effect.succeed(lostAnswer(cell)),
        onNone: () => heardBy(cell, outcome(Option.match(tokenOf(String(token)), { onNone: () => rejoin(String(token)), onSome: (call) => call.answer }))),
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
      listing: Psycho.fn(() => ofCell((cell) => ({ ids: cell.listing.map((tool) => tool.id), withheld: unlisted(cell), namespaces: NAMESPACES }))),
      unknown: Psycho.fn(([id]) => ofCell((cell) => unknownWords(cell, String(id)))),
      notJson: Psycho.fn(([id, keys, what]) => notJsonAt(String(id), pathOfKeys(keys), `a ${String(what)}`)),
      list: Psycho.fn(() => ofCell(() => core.list())),
      docs: Psycho.fn(([id]) => triedOf(() => core.docs(String(id)))),
      search: Psycho.fn(([query, limit]) => triedOf(() => core.search(query, limit))),
      now: Psycho.fn(() => Clock.currentTimeMillis),
      // A cell's program writes to its cell: a continuation to its own output, never the open cell's.
      print: Psycho.fn(([values]) =>
        Effect.map(cellHere, (cell) => {
          const text = values.map(display).join(" ")
          Option.getOrElse(cell, () => latest).output.append(text)
        }),
      ),
      /**
       * The cell's program after its top level (`__kernelDrain`): waits for the cell's host calls in flight and answers
       * how many it waited on, or after a moment none. The first that waits answers the cell: it runs on as its continuation.
       */
      // Safe to run again: it only waits.
      drain: Psycho.fn(
        () =>
          Effect.flatMap(cellHere, (cell) =>
            Option.match(cell, {
              onNone: () => Effect.succeed(0),
              onSome: (each) =>
                Effect.gen(function* () {
                  // A resumed program's waits start again beside this one.
                  yield* Effect.yieldNow
                  const open = [...each.inflight]
                  const hearing = [...each.hearing]
                  // None: answered at once, so a look lets the program's own reactions run and no timer fall due.
                  if (open.length + hearing.length === 0) return 0
                  yield* runsOn(each)
                  yield* Effect.forEach(open, (reply) => Effect.ignore(Effect.tryPromise(() => reply)), { discard: true })
                  yield* Effect.forEach(hearing, Deferred.await, { discard: true })
                  return open.length + hearing.length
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
        Effect.flatMap(cellHere, (cell) =>
          Effect.forEach(
            Option.toArray(cell),
            (each) =>
              Effect.map(Effect.when(runsOn(each), Effect.succeed(waiting === true)), () => {
                each.timed = waiting === true
                rest(each, waiting === true)
              }),
            { discard: true },
          ),
        ),
      ),
      /** The cell whose program runs this: a call it awaits is its own, never another cell's to wait on again. */
      cell: Psycho.fn(() => Effect.map(cellHere, (cell) => Option.getOrNull(Option.map(cell, (each) => each.id)))),
      /**
       * Whether cell `id`'s program still runs. Asked with a line (`markedOf`), the cell starts line `line`: whether it is
       * to wait for its word first (`later`), as one that runs on does.
       */
      running: Psycho.fn(([id, line, lines]) => {
        if (!Predicate.isNumber(line)) return programs.has(String(id))
        return Effect.map(cellHere, (cell) =>
          Option.exists(cell, (each) => {
            if (each.outlived) return true
            stands(each, line, Number(lines))
            return false
          }),
        )
      }),
      sleep: durableSleep,
      /** A timer the program arms with `ms`: refused when it is a sleep of the open cell's that sleeps the turn away. */
      refuseIdle: Psycho.fn(([ms]) => refuseIdle(Number(ms))),
      /**
       * Cell `id`'s code is idle with a timer of it armed (`true`), or runs again. Asked with `owners` (`probe`), every
       * program's code is idle, and those cells have a timer armed.
       */
      idles: Psycho.fn(([resting, id, owners]) => {
        if (Array.isArray(owners)) return idled(new Set(owners.map(String)))
        if (resting !== true) return woke(String(id))
        for (const each of Option.toArray(Option.fromUndefinedOr(programs.get(String(id))))) {
          each.timed = true
          if (waits(each)) rest(each, true)
        }
      }),
      /**
       * Answers once the code running now, and the reactions it settled, ran: the program's next turn. Asked with a line
       * (`markedOf`), once the host stored it: the line may start.
       */
      later: Psycho.fn(([line, lines]) => {
        if (Predicate.isNumber(line)) return heard(line, Number(lines))
        return Effect.yieldNow
      }, { type: "async", idempotent: true }),
      lost: Psycho.fn(([id]) => isLost(String(id))),
      lostText: Psycho.fn(([id]) => continuationLostWords(String(id))),
      mapBegin: Psycho.fn(([count]) => ofCell((cell) => {
        const id = ledgers.size + 1
        const ledger: Ledger & { items: Array<Json> } = { items: [], states: Array.from({ length: Number(count) }, () => ({ kind: "notStarted" as const })), done: false }
        ledgers.set(id, ledger)
        cell.maps.push(ledger)
        return id
      })),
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
        const files = fsOf(workingDirectory, onMachine)
        return {
          __kernel: kernelHost,
          __fs: files.sync,
          __fsPromises: files.promises,
          __path: pathOf(workingDirectory),
          attach: Psycho.fn((paths) => Effect.flatMap(cellHere, (cell) => Effect.try({ try: () => attach(cell)(...paths), catch: caught }))),
          kernel: {
            bindings: Psycho.fn(([filter]) => bindingsList(String(filter ?? ""))),
            cut: Psycho.getter(() => ofCell((cell) => Option.getOrUndefined(cell.cut))),
          },
          Bun: { sleep: durableSleep, ...bunFilesOf(workingDirectory, onMachine) },
          performance: performanceOf(origin),
          fetch: fetchOf((work) => onMachine(work, "async")),
          // Writes outside the console reach the host on the output pipe, as a Bun cell's do (W4); those of a cell that runs
          // on are its own.
          process: processOf(workingDirectory, exit, (text) =>
            Effect.map(cellHere, (cell) =>
              Option.match(Option.filter(cell, runsPast), {
                onNone: () => false,
                onSome: (each) => {
                  each.output.append(text)
                  return true
                },
              }),
            ),
          ),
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
          return Option.some(shownError(result.error.message, (path) => unknownWords(latest, path)))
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
          return Option.some(shownError(result.error.message, (path) => unknownWords(cell, path)))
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
    /**
     * The bindings a restore would give back dead, named for the snapshot: each one that reaches a host stream (a fetch
     * Response, its body or a reader) or a call still in flight, and each whose functions read one of those. Read after
     * every cell, a cut and a restore (the snapshot itself is synchronous); the program side is `__kernelDead`.
     */
    let dead: ReadonlyArray<Omission> = []
    /** A cell that ran on ended since `dead` was read: the next save reads it again. */
    let deadStale = false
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
            // No cell is open: the worker ends, and the host resumes in the next one each cell that stands where the last save has it.
            onNone: () => Effect.when(exit(0), Effect.succeed(programs.size > 0)),
            onSome: (cell) => {
              tripped = true
              return Effect.forEach(Option.toArray(cell.fiber), Fiber.interrupt, { discard: true })
            },
          })
        }),
        Schedule.spaced("100 millis"),
      ),
    )
    const evaluationOf = (cell: CellRun, ok: boolean, bindings: ReadonlyArray<string>): Evaluation => ({ ok, display: cell.output.read(), truncated: cell.output.truncated(), bindings, attached: [...cell.attached] })
    /** The names `cell` bound so far, those it made dead (a handle it found lost) among them. */
    const boundBy = (cell: CellRun) =>
      Effect.gen(function* () {
        // Read before the dead-binding probe, which reads every binding.
        const changed = changedSince(cell.before)
        const added = (yield* globalNames).filter((name) => !cell.globals.includes(name))
        yield* readDead
        const deadened = dead.flatMap((each) => {
          if (cell.dead.has(each.name)) return []
          return [each.name]
        })
        return [...new Set([...changed, ...added, ...deadened])]
      })
    /** `cell`'s program ended, how `exit` says. */
    const finished = (cell: CellRun, exit: Exit.Exit<Option.Option<string>>) =>
      Effect.suspend(() => {
        cell.over = true
        programs.delete(cell.id)
        // A cell that waited on this one's work waits on nothing now: its compute counts again.
        for (const each of programs.values()) if (!waits(each)) rest(each, false)
        probe()
        return Effect.andThen(Deferred.succeed(cell.ended, exit), Deferred.succeed(cell.answered, false))
      })
    /** `fiber` is `cell`'s run from now: its end is the cell's, unless a save suspends it first. */
    const watch = (cell: CellRun, fiber: Fiber.Fiber<Option.Option<string>>) => {
      const own = ++runs
      cell.run = own
      cell.fiber = Option.some(fiber)
      runFork(Effect.flatMap(Fiber.await(fiber), (exit) => Effect.when(finished(cell, exit), Effect.sync(() => cell.run === own))))
    }
    let runs = 0
    /** Runs one cell to its end, or to the cut that stops it. */
    const evaluateCell = (source: string, listing: ReadonlyArray<Listing>, withheld: ReadonlyArray<Withheld>, cut: Option.Option<Json>) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => ready)
        const cell = newCell(Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(host.current), (current) => current()), () => `cell-${++cellCount}`), { listing, withheld, cut })
        latest = cell
        for (const text of strays) cell.output.append(text)
        strays = []
        if (source.length > MAX_SOURCE_CHARS) {
          cell.output.append(`RangeError: The code is over ${MAX_SOURCE_CHARS} characters`)
          return evaluationOf(cell, false, [])
        }
        const compiled = Result.try(() => compileCell(source))
        if (Result.isFailure(compiled)) {
          cell.output.append(errorText(compiled.failure))
          return evaluationOf(cell, false, [])
        }
        yield* settle("__kernelSync()")
        cell.globals = yield* globalNames
        cell.before = written()
        current = Option.some(cell)
        // The handles a restore brought back are checked first, while this cell's calls are served (no call is served
        // during a restore): one the registry lost is named by this cell's answer.
        yield* checkRestored
        cell.dead = new Set(dead.map((each) => each.name))
        // Timers and calls an ended cell left are armed again inside this one: a cell's host calls end with it. After
        // its top level the program waits for the calls it left (`__kernelDrain`): what follows them is its continuation.
        programs.set(cell.id, cell)
        watch(cell, yield* Effect.forkDetach(runProgram(`__kernelResume();${compiled.success}\n;await __kernelDrain();`, cell)))
        woke(cell.id)
        const continues = yield* Deferred.await(cell.answered)
        // A cut stopped it, and answers with the cell as it stood.
        if (cell.cutting) return yield* Effect.never
        // What the continuation writes from now is its own, told with its end. Its turn may have ended as its bindings
        // were read: `outlive` answered it then.
        if (continues) {
          const bound = yield* boundBy(cell)
          const answer = evaluationOf(cell, true, bound)
          if (!cell.outlived) cell.output = newOutput()
          runFork(continued(cell))
          return { ...answer, continues }
        }
        const failure = failureOf(yield* Deferred.await(cell.ended))
        if (cell.outlived) {
          deadStale = true
          for (const message of Option.toArray(failure)) cell.output.append(message)
          return evaluationOf(cell, Option.isNone(failure), [])
        }
        const bound = yield* boundBy(cell)
        current = Option.none()
        if (tripped) {
          cell.output.append(TRIPPED)
          // No snapshot may come (a host without one): the tripped worker still retires.
          retireIn(5_000)
        } else for (const message of Option.toArray(failure)) cell.output.append(message)
        return evaluationOf(cell, Option.isNone(failure) && !tripped, bound)
      })
    /** What a cell's program ended with to show: none, its failure, or the cause that stopped it. */
    const failureOf = (exit: Exit.Exit<Option.Option<string>>) =>
      Exit.match(exit, { onSuccess: (failed) => failed, onFailure: (cause) => Option.some(errorText(Cause.squash(cause))) })
    /** Tells the end of cell `cell`, once its program ended: how, and what it wrote after its answer. */
    const continued = (cell: CellRun) =>
      Effect.gen(function* () {
        const failure = failureOf(yield* Deferred.await(cell.ended))
        let outcome: ContinuationOutcome = "succeeded"
        if (cell.stopped) outcome = "cut"
        else if (cell.lost) outcome = "lost"
        deadStale = true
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
     * Cells run on: their programs are suspended into the save and resumed in place, and what each wrote since its answer
     * goes with it (`said`). One that cannot be suspended now (a fetch in flight) leaves the last save standing, and each
     * binding written since is named `live`.
     */
    const save = (final: boolean): Effect.Effect<Snapshot, never, PsychoServices> =>
      withoutProbes(Effect.gen(function* () {
        if (deadStale) {
          deadStale = false
          yield* readDead
        }
        const names = [...written().keys()].sort()
        if (programs.size > 0) {
          const suspended = yield* Effect.exit(suspendInPlace(final))
          if (Exit.isSuccess(suspended)) return { ...carry(names, suspended.value.state), continuations: suspended.value.cells, said: suspended.value.said }
          const since = changedSince(savedCells)
          return { stale: true, bindings: lastSaved.bindings, omitted: [...lastSaved.omitted.filter((each) => !since.includes(each.name)), ...since.map((name): Omission => ({ name, reason: "live" }))] }
        }
        if (names.length === 0) {
          savedCells = written()
          return { bindings: [], omitted: [] }
        }
        const saved = yield* Effect.exit(Effect.suspend(() => session.save(saving)))
        if (Exit.isSuccess(saved)) return carry(names, saved.value)
        savedCells = written()
        return { bindings: [], omitted: names.map((name) => ({ name, reason: "too-large" as const })) }
      }))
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
    /**
     * Suspends every program running into one saved state, then runs each on from it, unless the save is `final` (this
     * worker is to be stopped, and a next one runs them on): the state, its cells and what they wrote.
     */
    const suspendInPlace = (final: boolean) => Effect.gen(function* () {
      const held = [...programs.values()]
      // The end of a run the save suspends is not its cell's.
      for (const each of held) each.run = 0
      const watched = (cells: ReadonlyArray<CellRun>) => {
        for (const each of cells) for (const fiber of Option.toArray(each.fiber)) watch(each, fiber)
      }
      const suspended = yield* Effect.onError(Effect.suspend(() => session.suspend(saving)), () => Effect.sync(() => watched(held)))
      const back = yield* Effect.orDie(runtime.experimental.resume(suspended.state))
      session = back.session
      const cells = back.programs.map((each) => each.runId)
      for (const each of held) each.moved = false
      const said = Object.fromEntries(held.flatMap((each) => {
        const text = each.output.read()
        if (text === "" || !cells.includes(each.id)) return []
        return [[each.id, text] as const]
      }))
      if (final) return { state: suspended.state, cells, said }
      yield* resumeRuns(back.programs)
      // One that ended before the save reached it.
      watched(held.filter((each) => !cells.includes(each.id)))
      return { state: suspended.state, cells, said }
    })
    /**
     * Runs resumed programs on, each as its cell's next run, whose end alone is told. One whose cell this worker never
     * ran (a restore) was answered by an earlier worker: it runs on with no cell to answer.
     */
    const resumeRuns = (resumed: ReadonlyArray<{ readonly runId: string; readonly program: { readonly run: () => Effect.Effect<Psychoscript.Outcome, unknown, PsychoServices> } }>) =>
      Effect.forEach(
        resumed,
        ({ runId, program }) =>
          Effect.gen(function* () {
            const known = Option.fromUndefinedOr(programs.get(runId))
            const cell = Option.getOrElse(known, () => orphanOf(runId))
            programs.set(runId, cell)
            const fiber = yield* Effect.forkDetach(runOf(program.run(), cell))
            watch(cell, fiber)
            if (Option.isNone(known)) runFork(continued(cell))
            // Stopped while the save held it: it runs no further.
            if (cell.stopped) runFork(Fiber.interrupt(fiber))
          }),
        { discard: true },
      )
    /** A cell an earlier worker answered, whose program a restore resumed: it runs on, asking before each line it has left. */
    const orphanOf = (id: string): CellRun => newCell(id, { listing: latest.listing, withheld: latest.withheld, outlived: true })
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
        // Each dropped program runs to its end (`dropping`): an ended program leaves the session, so no later save carries it.
        for (const each of ended) dropping.add(each.runId)
        yield* Effect.forEach(ended, (each) => Effect.timeout(Effect.ignore(runOf(each.program.run(), orphanOf(each.runId))), DROP_MS).pipe(Effect.ignore), { concurrency: MAX_CONTINUATIONS, discard: true })
        for (const each of ended) dropping.delete(each.runId)
        for (const each of again) for (const tell of Option.toArray(Option.fromUndefinedOr(host.resumed))) tell(each.runId)
        yield* resumeRuns(again)
        probe()
        yield* readDead
        const have = new Set([...written().keys(), ...(yield* globalNames)])
        return bindings.flatMap((each) => {
          if (have.has(each.name)) return [each.name]
          return []
        })
      })
    /** Stops `cell`: its program, its timers and its waits. */
    const stopRun = (cell: CellRun) => {
      cell.stopped = true
      runFork(Effect.andThen(Effect.forEach(Option.toArray(cell.fiber), Fiber.interrupt, { discard: true }), Effect.ignore(settle(`__kernelForget(${encodeIds([cell.id])}[0])`))))
    }
    return {
      cut: () => {
        const cell = latest
        // Cut because as many run on as may: the host names the line it stood at.
        for (const tell of Option.toArray(Option.fromUndefinedOr(host.line))) tell(cell.id, cell.line, cell.lines)
        current = Option.none()
        return { evaluation: evaluationOf(cell, true, changedSince(cell.before)), ledgers: cell.maps.filter((ledger) => !ledger.done), sleeps: cell.sleeps }
      },
      /**
       * The cut's moment: the open cell is stopped, and its stop has settled. With `spare` the others run on; else the
       * worker retires after the cut, so every program in it stops, and the session is idle for its snapshot.
       */
      moment: (spare: boolean) =>
        run(
          Effect.forEach(
            Option.toArray(current),
            (open) => {
              open.cutting = true
              const stopping = [...programs.values()].filter((each) => !spare || each === open)
              return Effect.ignore(Effect.timeout(Fiber.interruptAll(stopping.flatMap((each) => Option.toArray(each.fiber))), "1 second")).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    for (const each of stopping) {
                      each.over = true
                      programs.delete(each.id)
                    }
                  }),
                ),
                Effect.andThen(Effect.when(settle(`__kernelForget(${encodeIds([open.id])}[0])`), Effect.succeed(spare))),
                Effect.andThen(readDead),
              )
            },
            { discard: true },
          ),
        ),
      evaluate: (source: string, tools: ReadonlyArray<Listing>, withholding: ReadonlyArray<Withheld>, cut?: Json): Promise<Evaluation> =>
        run(evaluateCell(source, tools, withholding, Option.fromUndefinedOr(cut))),
      uncaught: (cause: unknown) => {
        if (Option.isSome(current)) current.value.output.append(`Uncaught: ${errorText(cause)}`)
        else if (strays.length < 20) strays.push(`Uncaught (after an earlier cell ended): ${errorText(cause)}`)
      },
      runsOn: {
        parks: true,
        /** The open cell's turn is over: the cell so far, and what it bound. What it shows from now is told with its end. */
        outlive: (): Evaluation | Promise<Evaluation> => {
          const cell = latest
          cell.outlived = true
          current = Option.none()
          for (const tell of Option.toArray(Option.fromUndefinedOr(host.line))) tell(cell.id, cell.line, cell.lines)
          const soFar = evaluationOf(cell, true, [])
          cell.output = newOutput()
          return run(Effect.map(boundBy(cell), (bindings) => ({ ...soFar, bindings })))
        },
        /** Stops cell `id`, which runs on: what it showed since its answer. */
        stop: (id: string): string =>
          Option.match(Option.fromUndefinedOr(programs.get(id)), {
            onNone: () => "",
            onSome: (cell) => {
              const since = cell.output.read()
              stopRun(cell)
              return since
            },
          }),
      },
      /** Stops cell `id`, whose end this evaluator tells: work past a top level, or a cell a restore resumed. It ends `cut`. */
      stop: (id: string) => {
        for (const cell of Option.toArray(Option.fromUndefinedOr(programs.get(id)))) stopRun(cell)
      },
      /** Each binding a cell made, by the cell that set it last; what is inside one the session does not say. */
      globals: () => new Map([...written()].map(([name, stamp]) => [name, { stamp, fixed: false }] as const)),
      snapshot: (final?: boolean): Snapshot | Promise<Snapshot> => {
        if (!tripped) return run(save(final === true))
        retireIn(200)
        return { ...lastSaved, stale: true }
      },
      restore: (bindings: ReadonlyArray<SnapshotBinding>): Promise<ReadonlyArray<string>> => run(restoreSession(bindings)),
    }
  }
