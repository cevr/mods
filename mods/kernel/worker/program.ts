/**
 * The kernel's worker: one Bun process per session that runs model-written
 * TypeScript at global scope, so top-level bindings persist between calls.
 * Plain TypeScript, without Effect.
 *
 * - Each cell compiles with `Bun.Transpiler` in replMode and runs through
 *   indirect eval: its declarations become globals, its last expression is
 *   the result, and top-level await works.
 * - `console` writes to the cell's display while it runs; other stdout and
 *   stderr writes reach the host on the output pipe, closed by a marker.
 * - `tools.<id>(input)` asks the host to run tool `<id>` and resolves to its
 *   result. `tools.list()` lists the tools the host offered for this cell,
 *   `tools.docs(id)` gives one's full words and input schema, and
 *   `tools.docs.search(query)` finds them.
 * - `attach(...paths)` records image files for the host to show the model
 *   after the cell: only their paths, resolved against the session's working
 *   directory, travel in the result frame (`attached`); the host reads them.
 * - `kernel.bindings(filter?)` lists the bindings the worker holds, each
 *   with how a restart keeps it and its stored bytes (`BindingInfo`): what
 *   a new kernel's notice points to when a restore lost something.
 * - A cell can outlive its turn (../CELL-OUTLIVES-TURN.md): the host ends the
 *   turn, the cell runs on beside the next ones, and its end is told with the
 *   rest. What a cell shows, attaches, calls and waits on is its own
 *   (`CellRun`), found across its awaits by AsyncLocalStorage; names it
 *   declares follow cell-scope.ts.
 * - A binding is any global a cell added or changed. The host takes a
 *   snapshot of them after each cell and restores it into a fresh worker:
 *   top-level functions, classes and imports as their source
 *   (declarations.ts), run again first, then every other value as a clone
 *   (codec.ts).
 *
 * The host launches it as `bun --config=/dev/null --no-env-file program.ts`
 * under a shell that points stderr at stdout, with frames on fd 3 and 4.
 *
 * @module
 */
import { Array as Arr, Data, Effect, Option, Predicate, Result, Schema } from "effect"
import { AsyncLocalStorage } from "node:async_hooks"
import { createRequire } from "node:module"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { resolve } from "node:path"
import { types } from "node:util"
import type { ContinuationOutcome, Evaluation, Json, Listing, MapRecord, Omission, Request, Response, Snapshot, SnapshotBinding, Withheld } from "../frame.ts"
import {
  MAX_ATTACHMENTS_PER_CELL,
  MAX_CALLS_PER_CELL,
  MAX_DISPLAY_CHARS,
  MAX_DISPLAY_HEAD_CHARS,
  MAX_PENDING_CALLS,
  MAX_SNAPSHOT_BYTES,
  MAX_SOURCE_CHARS,
} from "../limits.ts"
import { makeBoundedOutput } from "../output.ts"
import { notHere, reasonFor } from "../tools.ts"
import { encodeFrame, makeFrameReader, outputMarker, oversized, REQUEST_FD, RESPONSE_FD } from "../wire.ts"
import { decodeBinding, encodeSnapshot } from "./codec.ts"
import { compileCell, type CellScope } from "./cell-scope.ts"
import * as Fanout from "./fanout.ts"
import { append, declarationsOf, decodeDeclaration, makeDeclarations, reaching, type Declared } from "./declarations.ts"
import { makeCellSets, type Global } from "./cell-sets.ts"
import { searcher, type Searcher } from "../summary.ts"
import { handleOf, listShells, runShell } from "./shell-handle.ts"
import { handlesOf } from "./handles.ts"
import { HeldReply, liveCall, runtimeOf, settledCall, valueOf, type CallHandle, type CallHandles } from "./call-handle.ts"
import { listSubagents, runSubagent, subagentHandleOf } from "./subagent-handle.ts"
import { type Kept, openKept } from "./kept.ts"

/** Uncaught errors kept for the next cell; later ones between two cells are dropped. */
const MAX_STRAY_ERRORS = 20

/** The least timer, in ms, a cell may not await with no tool call in flight: the second look's POLL_MIN_SECONDS. */
export const IDLE_TIMER_MS = 5_000

/** What a cell's refused idle timer throws. */
class IdleTimer extends Data.TaggedError("IdleTimer")<{ readonly message: string }> {}

/** The words a refused idle timer throws: what to use instead of sleeping. */
export const idleTimerText = (ms: number) =>
  `A ${Math.round(ms / 100) / 10} s sleep with no tool call, subprocess or fetch in flight sleeps the turn away; it is refused. Run the work with background: true and end the turn (its end wakes you), wait on a handle (h.wait(ms)) or a job's wait, or start a monitor that wakes you when what you wait for shows.`

/** What the evaluator asks of the host. */
export interface Host {
  /** Runs tool `name` for the call `mark` describes, made by cell `cell` when its engine says which; rejects with the host's message. */
  readonly call: (name: string, input: Json, mark: Mark, cell?: string, key?: string) => Promise<Json>
  /** The id of the cell the host asked to run now. */
  readonly current?: () => Option.Option<string>
  /** Tells the end of cell `id`'s continuation (an engine whose cells run on past their top level): how, and what it wrote. */
  readonly continued?: (id: string, outcome: ContinuationOutcome, output: string) => void
  /** Tells that cell `id`'s continuation waits on its timers alone (`true`), or runs again (`false`). */
  readonly resting?: (id: string, resting: boolean) => void
  /** Tells the top-level line cell `id` stands at, of `lines`. */
  readonly line?: (id: string, line: number, lines: number) => void
  /** Cell `id`, which runs on, is to start line `line`: resolves once the host stored that, and never when the line may not run. */
  readonly ahead?: (id: string, line: number, lines: number) => Promise<void>
  /** Cell `id`, which runs on, is to reach the machine for the first time since the last save: resolves once the host was sent it (psychoscript). */
  readonly moved?: (id: string) => Promise<void>
  /** Asks again for the call a restored continuation awaited, by its lasting `key`: its answer, or a CALL_LOST rejection. */
  readonly rejoin?: (key: string, cell: string) => Promise<Json>
  /** Tells that a restore resumed cell `id`'s continuation. */
  readonly resumed?: (id: string) => void
  /** The continuations whose end the host already told, as the restore in progress names them. */
  readonly ended?: () => ReadonlyArray<string>
  /** The continuations the host parked and serves, as the restore in progress names them; none: it names none. */
  readonly keeps?: () => Option.Option<ReadonlyArray<string>>
}

// ── calls and their marks ───────────────────────────────────────────────────

/**
 * One call as the cell made it: `explicit` when the cell wrote `tools.start.<tool>`, `awaited` once the cell
 * awaited its promise (or handed it to `tools.all` or `tools.map`), and the `tools.map` item it was made for. The
 * host is told a call is explicit when its handle was asked for; on an engine whose cells cannot outlive their turn, also
 * when it was not awaited in the tick it was made (spec W2b).
 */
export interface Mark {
  explicit: boolean
  awaited: boolean
  /** What the host was told: the call is explicit (its handle asked for), so a later await of it waits on its handle. */
  told: boolean
  readonly item: Option.Option<Item>
}

/** A `tools.map` item a call is made for. */
export interface Item {
  readonly ledger: Ledger
  readonly index: number
}

/** Where each item of one `tools.map` stands, for the record a cut makes of a map in flight. */
export interface Ledger {
  readonly items: ReadonlyArray<unknown>
  readonly states: Array<{ readonly kind: "notStarted" } | { readonly kind: "running" } | { readonly kind: "finished"; readonly value: unknown }>
  done: boolean
}

/** How a call kept past its hold settles: through an await (`outcome`), and its live handle at once (`handle`). */
interface Held<T> {
  readonly outcome: () => Promise<T>
  readonly handle: () => Promise<CallHandle>
}

/**
 * A call's promise, as the cell gets it: awaiting it, or reading it with `then`, marks the call awaited. A call the
 * host may keep running past its hold (`Held`) settles through an await: awaited where it was made, it gives the value
 * however long it takes, or, in a cell that cannot outlive its turn, throws `StillRunning` with its live handle; sent explicit, a later await waits on the handle. `.handle` is its live
 * handle at once, and asks the host for no hold; a shell's or a subagent's call is its handle already.
 */
class CallPromise<T> extends Promise<T> {
  static override get [Symbol.species]() {
    return Promise
  }
  mark: Mark = { explicit: false, awaited: true, told: false, item: Option.none() }
  held: Option.Option<Held<T>> = Option.none()
  #heard = false
  get handle(): Promise<T | CallHandle> {
    this.mark.explicit = true
    return Option.match(this.held, { onNone: () => this, onSome: (held) => held.handle() })
  }
  override then<A = T, B = never>(onFulfilled?: ((value: T) => A | PromiseLike<A>) | null, onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<A | B> {
    this.mark.awaited = true
    return Option.match(this.held, {
      onNone: () => super.then(onFulfilled, onRejected),
      onSome: (held) => {
        // Its own settling is heard here, so a failure the cell awaits is never also an unhandled one.
        if (!this.#heard) super.then((value) => value, () => (this.#heard = true))
        this.#heard = true
        return held.outcome().then(onFulfilled, onRejected)
      },
    })
  }
}

/** The cell's promise of a call: it settles as `inner` does, except a running reply (`HeldReply`), which settles it only through an await. */
const markedOf = <T>(mark: Mark, inner: Promise<T>): CallPromise<T> => {
  const promise = new CallPromise<T>((resolve, reject) => {
    inner.then(resolve, (error: unknown) => {
      if (!(error instanceof HeldReply)) reject(error)
    })
  })
  promise.mark = mark
  return promise
}

/** Memoizes `make`: its promise is made once, at the first ask. */
const once = <A>(make: () => Promise<A>) => {
  let made = Option.none<Promise<A>>()
  return () =>
    Option.getOrElse(made, () => {
      const promise = make()
      made = Option.some(promise)
      return promise
    })
}

/**
 * A call of a tool the host holds to its hold: its promise, whose `.handle` is the live call handle (born settled
 * when it ended inside the hold), and whose await gives the value, or, in a cell that cannot outlive its turn, `StillRunning` past the hold.
 */
const heldOf = (mark: Mark, tool: string, inner: Promise<Json>, handles: CallHandles): CallPromise<Json> => {
  const promise = markedOf(mark, inner)
  const handle = once(() =>
    inner.then(
      (value) => settledCall(tool, { value }, handles),
      (error: unknown) => {
        if (error instanceof HeldReply) return liveCall({ id: error.id, tool, state: "running", runtimeMs: runtimeOf(error.value) }, handles)
        return settledCall(tool, { error: errorText(error) }, handles)
      },
    ),
  )
  const outcome = once(() =>
    inner.then((value) => value, (error: unknown) => {
      if (!(error instanceof HeldReply)) return inner
      if (!mark.told) return handle().then(valueOf)
      return handle()
        .then((live) => live.wait())
        .then(valueOf)
    }),
  )
  promise.held = Option.some({ outcome, handle })
  return promise
}

/** Marks a call's promise awaited: `tools.all` and `tools.map` await what they are given. */
const markAwaited = <A>(value: A): A => {
  if (value instanceof CallPromise) value.mark.awaited = true
  return value
}

// ── tool namespace ──────────────────────────────────────────────────────────

/**
 * Keys JavaScript reads on its own or a function already has: `await` reads
 * `then`, `JSON.stringify` reads `toJSON`. On a `tools` node they keep their
 * JavaScript meaning, so `await tools.read` never calls a tool.
 */
const RESERVED = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  ...Object.getOwnPropertyNames(Function.prototype),
  "prototype",
  "then",
  "toJSON",
  "inspect",
  "asymmetricMatch",
  "$$typeof",
  "nodeType",
])
/**
 * Root keys that are functions of the namespace, not tool ids: `tools.list()`,
 * `tools.docs(id)` (a tool's full description and input schema),
 * `tools.docs.search(query, limit?)` (the tools that match, best first, each
 * with its first sentence; ../summary.ts), and the fan-out helpers
 * `tools.all(calls)` and `tools.map(items, fn, { concurrency? })`, and
 * `tools.start.<tool>(input)`, a call whose handle the cell asked for.
 */
const ROOT = new Set(["list", "docs", "all", "map", "start"])

/** A string as a JSON string literal. */
const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String))
/** A value as JSON text, when it is one (a function, a symbol or a BigInt is not). */
const encodeJsonText = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const decodeJsonText = Schema.decodeSync(Schema.fromJsonString(Schema.Json))

/** The source that reaches `id`: `tools.read`, `tools["x-y"]`, or `tools("list")` for a reserved name. */
export const toolPath = (id: string): string => {
  const segments = id.split(".")
  if (ROOT.has(segments[0] ?? "") || segments.some((segment) => RESERVED.has(segment)))
    return `tools(${quoted(id)})`
  return segments.reduce(
    (path, segment) => (/^[A-Za-z_$][\w$]*$/.test(segment) ? `${path}.${segment}` : `${path}[${quoted(segment)}]`),
    "tools",
  )
}

/** A call with no argument sends `{}`; any other value must be JSON. */
export const jsonInput = (input: unknown): Json => {
  if (input === undefined) return {}
  const text = encodeJsonText(input)
  if (Option.isNone(text)) throw new TypeError("A tool input must be JSON")
  return decodeJsonText(text.value)
}

export type ToolNode = (...args: unknown[]) => unknown

/**
 * `tools` inside the cell. Every tool id is a callable path (`tools.read`,
 * `tools.github.issue`); each node is a Proxy that reads the current listing,
 * so a new listing changes the paths without a rebuild. `tools(id)` looks a
 * tool up by string. A name not in the listing throws, naming the tools.
 *
 * `tools.shell(input)` runs a command and resolves to a live handle
 * (shell-handle.ts) whose methods act on it; `tools.shell.handle(id)` builds
 * one for a shell the session started, and `tools.shell.list()` one for each.
 * `tools.subagent(input)` starts a subagent and resolves to a live handle
 * (subagent-handle.ts) whose methods read and stop it;
 * `tools.subagent.handle(sessionID)` and `tools.subagent.list()` build them
 * for the session's subagents.
 */
/** A tool's entry in the docs: its name, description and input schema. */
export interface ToolDoc {
  readonly name: string
  readonly description: string
  readonly input?: Json
}

/**
 * What `makeTools` builds behind the cell's `tools`, for an evaluator that gives its cells their own `tools`
 * (psycho.ts): the call, a tool path's namespace functions, the listing and the docs, each as `tools` reaches it.
 */
export interface ToolCore {
  /** A call of tool `id`: as `tools.<id>(input)` makes it, or as `tools.start.<id>(input)` does when explicit. */
  readonly call: (id: string, input: Json, explicit: boolean) => CallPromise<unknown>
  /** The functions tool path `path` holds beside its tool (`tools.shell.handle`, `tools.handles.list`). */
  readonly namespace: (path: string) => Option.Option<ReadonlyMap<string, Function>>
  readonly list: () => ReadonlyArray<{ readonly id: string; readonly description: string }>
  /** A tool's docs; throws, naming the tools, for an id the listing lacks. */
  readonly docs: (id: string) => ToolDoc
  readonly search: (query: string, limit: number) => ReadonlyArray<{ readonly name: string; readonly summary: string }>
}

export const makeTools = (
  listing: () => ReadonlyArray<Listing>,
  withheld: () => ReadonlyArray<Withheld>,
  callHost: (id: string, input: unknown, mark: Mark) => Promise<Json>,
  onMap: (ledger: Ledger) => void,
  expose: (core: ToolCore) => void = () => {},
): ToolNode => {
  /** The `tools.map` item whose function runs, across its awaits. */
  const mapping = new AsyncLocalStorage<Item>()
  /** A host call no call of the cell's own made (a handle's later `check`): the cell's, awaited where it reads it. */
  const later = (): Mark => ({ explicit: false, awaited: true, told: false, item: Option.fromUndefinedOr(mapping.getStore()) })
  const callShell = (input: unknown) => callHost("shell", input, later())
  const callTool = (id: string, input: Json) => callHost(id, input, later())
  /**
   * One call: marked, so the host knows whether the cell asked for its handle and which map item it is for. The
   * mark goes with the first host call the tool's own code makes (a shell handle's start); its later ones are the cell's.
   */
  const call = (id: string, input: unknown, explicit = false): CallPromise<unknown> => {
    const mark: Mark = { explicit, awaited: false, told: false, item: Option.fromUndefinedOr(mapping.getStore()) }
    let first = Option.some(mark)
    const own = () => {
      const used = Option.getOrElse(first, later)
      first = Option.none()
      return used
    }
    if (id === "shell") return markedOf(mark, runShell(input, (value) => callHost("shell", value, own())))
    if (id === "subagent") return markedOf(mark, runSubagent(jsonInput(input), (tool, value) => callHost(tool, value, own())))
    return heldOf(mark, id, callHost(id, input, own()), callHandles)
  }
  /** `tools.handles.<action>` for a call handle's methods: the cell's own calls, awaited where it reads them. */
  const callHandles: CallHandles = (action, input) => callHost(`handles.${action}`, input, later())
  const shellNamespace: Record<string, unknown> = {
    handle: (id: unknown) => handleOf(id, callShell),
    list: () => listShells(callShell),
  }
  const subagentNamespace = {
    handle: (sessionID: Json) => subagentHandleOf(jsonInput(sessionID), callTool),
    list: () => listSubagents(callTool),
  }
  // The functions a tool's path holds beside the tool itself, while the tool (or a tool under its path) is offered.
  const namespaces = new Map<string, typeof shellNamespace>([
    ["shell", shellNamespace],
    ["subagent", subagentNamespace],
    ["handles", handlesOf({ handles: callHandles, shell: callShell, tool: callTool, offered: (id) => ids().includes(id) })],
  ])
  const ids = () => listing().map((tool) => tool.id)
  const nodes = new Map<string, ToolNode>()
  const isPrefix = (path: string) => ids().some((id) => id === path || id.startsWith(`${path}.`))
  const join = (path: string, key: string) => (path === "" ? key : `${path}.${key}`)
  const isPathKey = (path: string, key: string | symbol): key is string =>
    typeof key === "string" && !RESERVED.has(key) && !(path === "" && ROOT.has(key))
  /** An error the cell reads, naming the tools it has. */
  const told = (words: string) => new Error(`${words}. Tools: ${ids().map(toolPath).sort().join(", ") || "none"}`)
  /** A path no tool has: the reason its tool states when the agent's rules withhold it, else only that it is none. */
  const unknown = (path: string) => told(notHere(toolPath(path), reasonFor(withheld(), path)))
  // The search index, built at the first search and kept while the tools stay the same: each cell
  // brings its listing anew, but a session's tools rarely change, so a search is a walk over postings.
  let indexed: { readonly listing: ReadonlyArray<Listing>; readonly key: string; readonly search: Searcher } | undefined
  const searchOf = (): Searcher => {
    const current = listing()
    if (indexed?.listing === current) return indexed.search
    const key = current.map((tool) => `${tool.id}\u0000${tool.description}`).join("\u0001")
    indexed = indexed?.key === key ? { ...indexed, listing: current } : { listing: current, key, search: searcher(current) }
    return indexed.search
  }
  const docs = Object.assign(
    (name: unknown) => {
      const id = String(name)
      const tool = listing().find((item) => item.id === id)
      if (tool === undefined) throw unknown(id)
      return { name: tool.id, description: tool.description, ...(tool.input === undefined ? {} : { input: tool.input }) }
    },
    {
      search: (query: unknown, limit?: unknown) =>
        searchOf()(String(query ?? ""), typeof limit === "number" ? limit : undefined).map(({ name, summary }) => ({ name, summary })),
    },
  )
  /**
   * `tools.start.<tool>(input)`: the call, marked explicit, so its handle is the cell's value and the cell goes on
   * whatever it answers.
   */
  /** Why `tools.start.<path>(…)` is no call: the path is no tool's, or names none (a namespace, or `tools.start` alone). */
  const startFailure = (path: string) => {
    if (path !== "" && !isPrefix(path)) return unknown(path)
    return told("tools.start takes a tool: tools.start.<tool>(input)")
  }
  const starts = new Map<string, ToolNode>()
  const startNode = (path: string): ToolNode => {
    const existing = starts.get(path)
    if (existing) return existing
    const target = Object.defineProperty(() => {}, "name", { value: ["tools", "start", path].filter((part) => part !== "").join(".") })
    const created = new Proxy(target, {
      get: (target, key, receiver) => {
        if (!Predicate.isString(key) || RESERVED.has(key)) return Reflect.get(target, key, receiver)
        // A path that leads to no tool fails where it is called, naming it.
        return startNode(join(path, key))
      },
      apply: (_target, _this, args: unknown[]) => {
        if (ids().includes(path)) return call(path, args[0], true).handle
        throw startFailure(path)
      },
    })
    starts.set(path, created)
    return created
  }
  /** A call `tools.all` takes, so the calls it is handed count as awaited in the tick they were made. */
  const awaitedCall = <A>(each: Fanout.Call<A>): Fanout.Call<A> => {
    if (!Predicate.isFunction(each)) return markAwaited(each)
    return () => markAwaited(each())
  }
  const awaitedCalls = <A>(calls: Fanout.Calls<A>): Fanout.Calls<A> => {
    if (Array.isArray(calls)) return calls.map(awaitedCall)
    if (!Predicate.isObject(calls)) return calls
    const prototype = Object.getPrototypeOf(calls)
    if (prototype !== Object.prototype && !Predicate.isNull(prototype)) return calls
    return Object.fromEntries(Object.entries(calls).map(([key, each]) => [key, awaitedCall(each)]))
  }
  /** `tools.map`, keeping where each item stands for the record a cut makes of it. */
  const mapped = <T, A>(items: Iterable<T>, fn: (item: T, index: number) => PromiseLike<A> | A, options: Fanout.MapOptions) => {
    if (!Predicate.isIterable(items) || Predicate.isString(items) || !Predicate.isFunction(fn)) return Fanout.map(items, fn, options, errorText)
    const list = Array.from(items)
    const ledger: Ledger = { items: list, states: list.map(() => ({ kind: "notStarted" })), done: false }
    onMap(ledger)
    const each = (item: T, index: number): PromiseLike<A> | A => {
      ledger.states[index] = { kind: "running" }
      // The item's calls are its own across the function's awaits.
      const result = markAwaited(mapping.run({ ledger, index }, () => fn(item, index)))
      const finished = (value: A) => void (ledger.states[index] = { kind: "finished", value })
      if (!Predicate.isPromiseLike(result)) finished(result)
      else result.then(finished, (cause: unknown) => void (ledger.states[index] = { kind: "finished", value: errorText(cause) }))
      return result
    }
    const done = () => void (ledger.done = true)
    const out = Fanout.map(list, each, options, errorText)
    out.then(done, done)
    return out
  }
  const root = {
    list: () => listing().map(({ id, description }) => ({ id, description })),
    docs,
    all: <A>(calls: Fanout.Calls<A>) => Fanout.all(awaitedCalls(calls), errorText),
    map: <T, A>(items: Iterable<T>, fn: (item: T, index: number) => PromiseLike<A> | A, options: Fanout.MapOptions = {}) => mapped(items, fn, options),
    start: startNode(""),
  }
  const node = (path: string): ToolNode => {
    const existing = nodes.get(path)
    if (existing) return existing
    const target = Object.defineProperty(() => {}, "name", { value: path || "tools" })
    const created = new Proxy(target, {
      get: (target, key, receiver) => {
        if (path === "" && typeof key === "string" && ROOT.has(key)) return root[key as keyof typeof root]
        const namespace = namespaces.get(path) || {}
        if (typeof key === "string" && Object.hasOwn(namespace, key) && isPrefix(path)) return namespace[key]
        if (!isPathKey(path, key)) return Reflect.get(target, key, receiver)
        if (isPrefix(join(path, key))) return node(join(path, key))
        throw unknown(join(path, key))
      },
      has: (target, key) => (isPathKey(path, key) ? isPrefix(join(path, key)) : Reflect.has(target, key)),
      ownKeys: () => [
        ...new Set(
          ids()
            .filter((id) => path === "" || id.startsWith(`${path}.`))
            .map((id) => id.slice(path === "" ? 0 : path.length + 1).split(".")[0] ?? "")
            .filter((key) => isPathKey(path, key)),
        ),
      ],
      getOwnPropertyDescriptor: (target, key) =>
        isPathKey(path, key) && isPrefix(join(path, key))
          ? { value: node(join(path, key)), enumerable: true, configurable: true, writable: false }
          : Reflect.getOwnPropertyDescriptor(target, key),
      apply: (_target, _this, args: unknown[]) => {
        if (path === "") {
          const id = String(args[0])
          if (!ids().includes(id)) throw unknown(id)
          return (input?: unknown) => call(id, input)
        }
        if (ids().includes(path)) return call(path, args[0])
        throw isPrefix(path)
          ? new Error(`${toolPath(path)} is a namespace. Its tools: ${ids().filter((id) => id.startsWith(`${path}.`)).join(", ")}`)
          : unknown(path)
      },
    })
    nodes.set(path, created)
    return created
  }
  expose({
    call: (id, input, explicit) => call(id, input, explicit),
    namespace: (path) =>
      Option.map(Option.fromUndefinedOr(namespaces.get(path)), (functions) => new Map(Object.entries(functions).filter((entry): entry is [string, Function] => Predicate.isFunction(entry[1])))),
    list: root.list,
    docs,
    search: docs.search,
  })
  return node("")
}

/**
 * Installs a host global (`tools`, `attach`, `kernel`) once per realm as an accessor
 * that is not configurable and whose setter throws, so no cell can rebind,
 * delete or shadow it.
 */
const installHostGlobal = <A>(name: string, value: A, what: string) => {
  if (Object.getOwnPropertyDescriptor(globalThis, name)?.configurable === false) return
  Object.defineProperty(globalThis, name, {
    get: () => value,
    set: () => {
      throw new TypeError(`${name} is ${what}; choose another name`)
    },
    enumerable: false,
    configurable: false,
  })
}

// ── kernel ──────────────────────────────────────────────────────────────────

/**
 * One binding as `kernel.bindings()` lists it: how a restart keeps it (an
 * import or a declaration as its source, any other value as a clone) and
 * what the store holds of it. `unkept` names why a restart loses a value.
 */
export interface BindingInfo {
  readonly name: string
  readonly kind: "import" | "declaration" | "value"
  readonly bytes: number
  readonly unkept?: string
}

// Taken at load: a cell may replace the globals before it lists its bindings.
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const byteLength = Buffer.byteLength

/** The bytes a stored value takes in the store. */
const storedBytes = (stored: Json): number => byteLength(jsonText(stored))

// ── attach ──────────────────────────────────────────────────────────────────

/** A path as `attach` names it: `~/` is the home directory, a relative path is under `directory`. */
const absolutePath = (directory: string, path: string) =>
  path === "~" || path.startsWith("~/") ? resolve(TuiDirs.dirs().home, `.${path.slice(1)}`) : resolve(directory, path)

/**
 * `attach(...paths)` inside the cell: records each path for the host and
 * answers the confirmation the cell reads. It checks only that each is a
 * non-empty string; whether the file is an image the host decides after the
 * cell, and the call's answer says so for each path it could not attach.
 */
export const makeAttach = (directory: string, running: () => boolean, record: (path: string) => boolean) =>
  function attach(...paths: unknown[]): string {
    if (!running()) throw new Error("attach from a cell that has ended")
    if (paths.length === 0) throw new TypeError("attach takes one or more image paths")
    const named: string[] = []
    for (const path of paths) {
      if (typeof path !== "string" || path === "") throw new TypeError("attach takes image paths as strings")
      named.push(path)
    }
    for (const path of named)
      if (!record(absolutePath(directory, path)))
        throw new RangeError(`More than ${MAX_ATTACHMENTS_PER_CELL} images attached in one cell`)
    return `attached ${named.length} image${named.length === 1 ? "" : "s"}: ${named.join(", ")}`
  }

// ── evaluator ───────────────────────────────────────────────────────────────

/** Indirect eval runs the compiled cell at global scope; replMode declares bindings as global vars. */
const evaluateInRealm: (compiled: string) => unknown = globalThis.eval

/** Taken at load: a cell may replace the globals later. */
const { stderr, stdout } = process
const inspect = Bun.inspect
const isNativeError = types.isNativeError

/** An error's name and message, with no stack: the stack lists the worker's frames, not the cell's. */
const errorHead = (error: object): string => {
  const name = String(Reflect.get(error, "name") ?? "Error")
  const message = String(Reflect.get(error, "message") ?? "")
  return message === "" ? name : `${name}: ${message}`
}

/** A thrown value as text: an error's head, the errors it aggregates, its cause one level deep. */
export const errorText = (cause: unknown): string => {
  try {
    if (typeof cause !== "object" || cause === null || !(isNativeError(cause) || cause instanceof Error))
      return typeof cause === "string" ? cause : inspect(cause)
    const lines = [errorHead(cause)]
    const inner: unknown = Reflect.get(cause, "errors")
    if (Array.isArray(inner))
      for (const item of inner.slice(0, 3))
        lines.push(`  ${typeof item === "object" && item !== null ? errorHead(item) : String(item)}`)
    const nested = cause.cause
    if (Predicate.isNotUndefined(nested)) lines.push(`caused by ${nested instanceof Error ? errorHead(nested) : inspect(nested)}`)
    return lines.join("\n")
  } catch {
    return "A thrown value that cannot be read"
  }
}

/** A logged or returned value as text: a string as itself, an error by `errorText`, else `Bun.inspect`. */
const display = (value: unknown): string => {
  if (typeof value === "string") return value
  if (isNativeError(value)) return errorText(value)
  try {
    return inspect(value, { depth: 4 })
  } catch (cause) {
    return `[a value that cannot be shown: ${errorText(cause)}]`
  }
}

/** One cell of the realm, from its first line to its end: what it shows and attaches, and what it waits on. */
interface CellRun {
  readonly id: string
  readonly listing: ReadonlyArray<Listing>
  readonly withheld: ReadonlyArray<Withheld>
  /** What `kernel.cut` gives it. */
  readonly cut: Option.Option<Json>
  output: ReturnType<typeof makeBoundedOutput>
  /** The files it attached, each once. */
  readonly attached: Array<string>
  /** Its maps, for the record a cut makes of those in flight. */
  readonly maps: Array<Ledger>
  /** The timers it awaited. */
  sleeps: number
  /** Its work in flight (tool calls, subprocesses, fetches): a long timer beside it guards it, not a sleep. */
  working: number
  /** Its sleeps that have not ended. */
  sleeping: number
  /**
   * Its timers that have not rung (an interval's, for the cell's life). A cleared one stays until its deadline: the
   * cell may rest on it meanwhile, which is never compute.
   */
  readonly armed: Set<ReturnType<typeof setTimeout>>
  /** Its intervals, for its stop. */
  readonly ticking: Set<ReturnType<typeof setInterval>>
  /** Whether the host was last told it rests. */
  rested: boolean
  /** Its turn ended and it runs on. */
  outlived: boolean
  /** It runs no further: no line of it starts, and nothing it waits on through the host comes back. */
  stopped: boolean
  line: number
  lines: number
  declared: ReadonlyArray<Declared>
  /** The names it declares. */
  names: ReadonlyArray<string>
  scope: Option.Option<CellScope>
}

/** What a stopped cell's next line throws; no one reads it. */
class CellStopped extends Data.TaggedError("CellStopped") {}

/** What was written to a stream, as text. */
const textOf = (chunk: string | Uint8Array): string => {
  if (Predicate.isString(chunk)) return chunk
  return Buffer.from(chunk).toString()
}

/** What a stopped cell waits on: nothing comes. */
const forever = <A>() => settledLater<A>().promise
/** A promise settled from outside it. */
const settledLater = <A>() => Promise.withResolvers<A>()

/**
 * The realm's evaluator. One cell is open at a time (the worker loop makes sure of that) and others run on beside it;
 * `call` is how `tools` reaches the host for each.
 */
export const makeEvaluator = (host: Host, workingDirectory: string) => {
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "node", replMode: true })
  const newOutput = () => makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS, separator: "\n" })
  let unnamed = 0
  const newCell = (listing: ReadonlyArray<Listing> = [], withheld: ReadonlyArray<Withheld> = [], cut = Option.none<Json>()): CellRun => ({
    id: Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(host.current), (current) => current()), () => `cell-${++unnamed}`),
    listing,
    withheld,
    cut,
    output: newOutput(),
    attached: [],
    maps: [],
    sleeps: 0,
    working: 0,
    sleeping: 0,
    armed: new Set(),
    ticking: new Set(),
    rested: false,
    outlived: false,
    stopped: false,
    line: 1,
    lines: 1,
    declared: [],
    names: [],
    scope: Option.none(),
  })
  /** The cells whose code runs or waits: the open one, and those that outlived their turn. */
  // A list, walked as one: a cell may replace a Set's iterator, and no code it wrote runs here.
  let live: ReadonlyArray<CellRun> = []
  /** The cell the host asked for last: the open one while it is live and its turn is not over. */
  let latest = newCell()
  const open = () => Option.liftPredicate(latest, (cell) => live.includes(cell) && !cell.outlived)
  /** Whose code this is, across its awaits, timers and callbacks. */
  const owner = new AsyncLocalStorage<CellRun>()
  /** The cell the code running now is of; code of a cell that ended (a callback it left) is the open cell's. */
  const here = () => Option.orElse(Option.filter(Option.fromUndefinedOr(owner.getStore()), (cell) => live.includes(cell)), open)
  /** Whether the code running now is of a cell that was stopped. */
  const isStopped = () => owner.getStore()?.stopped === true
  let strays: string[] = []

  // A wait is not compute (spec "How a cell ends"): once a cell's code is idle with a timer of it armed, or with nothing
  // of its own in flight while another cell's work is (it may wait on that cell's promise), the host is told it rests,
  // and its compute stands still until something of either settles.
  const onTimer = (cell: CellRun) => cell.armed.size + cell.sleeping > 0
  const waits = (cell: CellRun) => onTimer(cell) || (cell.working === 0 && live.some((other) => other !== cell && (other.working > 0 || onTimer(other))))
  const tell = (cell: CellRun, resting: boolean) => {
    cell.rested = resting
    for (const told of Option.toArray(Option.fromUndefinedOr(host.resting))) told(cell.id, resting)
  }
  /** After the code running now, and what it settled: each live cell that waits rests. */
  const restLater = () =>
    void sleep(0).then(() => {
      for (const cell of live) if (!cell.rested && waits(cell)) tell(cell, true)
    })
  /** Something `cell` waited on settled: its code runs again, and so may that of a cell which waits on no timer of its own. */
  const woke = (cell: CellRun) => {
    for (const each of live) if (each.rested && (each === cell || !onTimer(each))) tell(each, false)
  }
  /** `pending`, counted as the work of the cell that started it until it settles. */
  const track = <A>(pending: Promise<A>): Promise<A> => {
    for (const cell of Option.toArray(here())) {
      cell.working++
      const settle = () => {
        cell.working--
        woke(cell)
        restLater()
      }
      pending.then(settle, settle)
    }
    return pending
  }
  installHostGlobal(
    "tools",
    makeTools(
      () => Option.getOrElse(here(), () => latest).listing,
      () => Option.getOrElse(here(), () => latest).withheld,
      (id, input, mark) => {
        if (isStopped()) return forever<Json>()
        return Option.match(here(), {
          onNone: () => Effect.runPromise(Effect.fail(new Error("A tool call from a cell that has ended"))),
          onSome: (cell) => {
            try {
              return track(host.call(id, jsonInput(input), mark, cell.id))
            } catch (cause) {
              return Promise.reject(cause)
            }
          },
        })
      },
      (ledger) => Option.map(here(), (cell) => void cell.maps.push(ledger)),
    ),
    "the host tool namespace",
  )
  // `await Bun.sleep(ms)` in a cell is counted: the sign of a poll, which a cut names.
  // A sleep of IDLE_TIMER_MS or more with no work in flight is refused at once: it sleeps the turn away. A sleep is
  // `Bun.sleep`, or a `setTimeout` handed a promise's own resolver (`new Promise((r) => setTimeout(r, ms))`); a timer
  // whose callback does work (an abort, a retry), and any timer beside a tool call, subprocess or fetch, is left alone.
  // (A Date's sleep is left to the cut.)
  const refuseIdle = (ms: number) =>
    Option.getOrThrowWith(
      Option.liftPredicate(ms, (wait) => Option.match(here(), { onNone: () => true, onSome: (cell) => cell.working > 0 }) || !(wait >= IDLE_TIMER_MS)),
      () => new IdleTimer({ message: idleTimerText(ms) }),
    )
  const setTimer = globalThis.setTimeout
  /** Whether a timer's callback is a promise's own resolver: native code, so the timer only settles a wait. */
  const functionText = Function.prototype.toString
  const isResolver = (handler: Parameters<typeof setTimer>[0]) => Predicate.isFunction(handler) && functionText.call(handler).endsWith("[native code] }")
  const spawn = Bun.spawn
  Bun.spawn = Object.assign((...args: Parameters<typeof spawn>) => {
    Option.getOrThrowWith(Option.liftPredicate(args, () => !isStopped()), () => new CellStopped())
    const child = spawn(...args)
    track(child.exited)
    return child
  }, spawn)
  const fetchBefore = globalThis.fetch
  globalThis.fetch = Object.assign((...args: Parameters<typeof fetchBefore>) => {
    if (isStopped()) return forever<Response>()
    return track(fetchBefore(...args))
  }, fetchBefore)
  const sleep = Bun.sleep
  Bun.sleep = (ms: number | Date) => {
    Option.map(Option.liftPredicate(ms, Predicate.isNumber), refuseIdle)
    return Option.match(here(), {
      onNone: () => sleep(ms),
      onSome: (cell) => {
        cell.sleeps++
        cell.sleeping++
        restLater()
        return sleep(ms).then(() => {
          cell.sleeping--
          woke(cell)
          restLater()
          if (cell.stopped) return forever<void>()
        })
      },
    })
  }
  /**
   * Arms the timer `set` makes as its cell's, until it rang. A companion sleep of the same `ms` starts first,
   * so it ends just before the timer rings (equal deadlines ring in the order they were set): the cell wakes before
   * the timer's code runs, and rests again after it. (An interval is not armed: its ticks stay compute.)
   */
  const arming = (ms: number, set: () => ReturnType<typeof setTimer>) =>
    Option.match(here(), {
      onNone: set,
      onSome: (cell) => {
        let made = Option.none<ReturnType<typeof setTimer>>()
        void sleep(ms).then(() => {
          for (const timer of Option.toArray(made)) cell.armed.delete(timer)
          woke(cell)
          restLater()
        })
        const timer = set()
        made = Option.some(timer)
        cell.armed.add(timer)
        restLater()
        return timer
      },
    })
  globalThis.setTimeout = Object.assign((...args: Parameters<typeof setTimer>) => {
    Option.map(Option.liftPredicate(args[0], isResolver), () => refuseIdle(Number(args[1])))
    return arming(Number(args[1]) || 0, () => setTimer(...args))
  }, setTimer)
  const setTicker = globalThis.setInterval
  /** `make`, what it makes noted as the running cell's. */
  const noted = <Args extends ReadonlyArray<unknown>, Made>(make: (...args: Args) => Made, note: (cell: CellRun, made: Made) => void) => (...args: Args) => {
    const made = make(...args)
    for (const cell of Option.toArray(here())) note(cell, made)
    return made
  }
  globalThis.setInterval = Object.assign(noted(setTicker, (cell, timer) => void cell.ticking.add(timer)), setTicker)

  installHostGlobal(
    "attach",
    makeAttach(
      workingDirectory,
      () => Option.isSome(here()),
      (path) => {
        const cell = Option.getOrElse(here(), () => latest)
        // Only an answer carries images: past it, the cell's end names what the next cell is to attach.
        if (cell.outlived) cell.output.append(`[${path} was attached after this cell's answer, so it is not shown; attach it in a next cell]`)
        else if (cell.attached.length >= MAX_ATTACHMENTS_PER_CELL && !cell.attached.includes(path)) return false
        else if (!cell.attached.includes(path)) cell.attached.push(path)
        return true
      },
    ),
    "the kernel's image attachment",
  )
  // Defined below, once the baseline and the declarations exist; installed here so the baseline holds it.
  let bindingsOf: (filter: string) => ReadonlyArray<BindingInfo> = () => []
  installHostGlobal(
    "kernel",
    /**
     * `kernel.bindings(filter?)`: every binding, or those whose name contains `filter`, by name. `kernel.cut`: the
     * last cut's record (`calls`, `maps`, `sleeps`), so a cell can run what a cut map left: `tools.map(kernel.cut.maps[0].remaining, fn)`.
     */
    Object.freeze({
      bindings: (filter = "") => bindingsOf(filter),
      get cut() {
        return Option.getOrUndefined(Option.flatMap(here(), (cell) => cell.cut))
      },
    }),
    "the kernel's own namespace",
  )
  if (!Predicate.isFunction(Reflect.get(globalThis, "require")))
    Object.defineProperty(globalThis, "require", {
      value: createRequire(`${workingDirectory}/`),
      writable: true,
      configurable: true,
    })

  // Effect keeps the running fiber on a global it adds at its first run; one run here puts it in the baseline, so it never reads as a binding.
  Effect.runSync(Effect.sync(() => 0))
  // Every global as the evaluator found it. A binding is a global a cell added, or one it changed.
  const baseline = new Map(
    Object.getOwnPropertyNames(globalThis).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
  )
  // Taken here, before any cell: a cell may replace `Map`, `Object` or their methods.
  const { getOwnPropertyNames, getOwnPropertyDescriptor, hasOwn, is } = Object
  const { apply } = Reflect
  const BindingMap = Map
  const { get: mapGet, set: mapSet, has: mapHas, forEach: mapForEach } = Map.prototype
  const sameDescriptor = (left: PropertyDescriptor | undefined, right: PropertyDescriptor | undefined) =>
    left !== undefined &&
    right !== undefined &&
    is(left.value, right.value) &&
    left.get === right.get &&
    left.set === right.set &&
    left.writable === right.writable &&
    left.enumerable === right.enumerable &&
    left.configurable === right.configurable
  const changed = (key: string) => !sameDescriptor(apply(mapGet, baseline, [key]), getOwnPropertyDescriptor(globalThis, key))
  /** Each binding's value, read from its descriptor: an accessor gives its getter, so no cell code runs. */
  const namespace = () => {
    const bindings = new BindingMap<string, unknown>()
    const keys = getOwnPropertyNames(globalThis)
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!
      if (!changed(key)) continue
      const descriptor = getOwnPropertyDescriptor(globalThis, key)
      // The cells' console, set while one runs, is the worker's: no binding.
      if (descriptor === undefined || (key === "console" && descriptor.value === cellConsole)) continue
      apply(mapSet, bindings, [key, hasOwn(descriptor, "value") ? descriptor.value : descriptor.get])
    }
    return bindings
  }
  /** The value each binding held when a result last named the namespace. */
  let reported = new Map<string, unknown>()
  const newBindings = () => {
    const current = namespace()
    const named: string[] = []
    apply(mapForEach, current, [
      (value: unknown, name: string) => {
        if (!apply(mapHas, reported, [name]) || !is(apply(mapGet, reported, [name]), value)) named.push(name)
      },
    ])
    reported = current
    return named.sort()
  }

  const hostConsole = globalThis.console
  const write = (...values: unknown[]) => {
    if (isStopped()) return
    Option.match(here(), { onNone: () => hostConsole.log(...values), onSome: (cell) => cell.output.append(values.map(display).join(" ")) })
  }
  // Written past `console`, the open cell's words go down its pipe; those of a cell that runs on are told with its end.
  for (const stream of [stdout, stderr]) {
    const plain = stream.write.bind(stream)
    const own = (cell: CellRun, chunk: string | Uint8Array, after: ReadonlyArray<unknown>) => {
      cell.output.append(textOf(chunk))
      for (const done of after) if (Predicate.isFunction(done)) void sleep(0).then(() => done())
      return true
    }
    stream.write = (chunk: string | Uint8Array, ...after: Array<never>) => {
      const cell = owner.getStore()
      if (cell?.outlived === true && live.includes(cell)) return own(cell, chunk, after)
      return plain(chunk, ...after)
    }
  }
  const cellConsole: Console = { ...hostConsole, log: write, info: write, warn: write, error: write, debug: write }
  const setConsole = (value: Console) =>
    Object.defineProperty(globalThis, "console", { value, writable: true, configurable: true })

  const declarations = makeDeclarations()
  /**
   * Each binding as the snapshot would store it: a carried name by its source
   * (a global an import added has none of its own), any other as a clone, or
   * the reason a restart loses it. Runs no code a cell wrote.
   */
  bindingsOf = (filter: string) => {
    const globals = namespace()
    const sources = declarations.snapshot(globals)
    const sourced = new BindingMap<string, BindingInfo>()
    for (const binding of sources.bindings) {
      const source = decodeDeclaration(binding.value)
      if (binding.name !== "" && source) sourced.set(binding.name, { name: binding.name, kind: source.kind, bytes: storedBytes(binding.value) })
    }
    const listed: BindingInfo[] = []
    for (const [name, value] of globals) {
      if (!name.includes(filter)) continue
      if (sources.carried.has(name)) {
        listed.push(sourced.get(name) || { name, kind: "import", bytes: 0 })
        continue
      }
      const encoded = encodeSnapshot(new BindingMap([[name, value]]), sources.classes)
      // A value stored without its methods (a live handle) is listed once: stored, and named unkept.
      const lost = Option.fromUndefinedOr(encoded.omitted[0])
      for (const stored of encoded.bindings) listed.push(Option.match(lost, { onNone: () => ({ name, kind: "value", bytes: storedBytes(stored.value) }), onSome: (omission) => ({ name, kind: "value", bytes: storedBytes(stored.value), unkept: omission.reason }) }))
      if (encoded.bindings.length === 0) for (const omission of Option.toArray(lost)) listed.push({ name, kind: "value", bytes: 0, unkept: omission.reason })
    }
    // By code unit, as the snapshot names them.
    return listed.sort((left, right) => Number(left.name > right.name) - Number(left.name < right.name))
  }
  const compile = (code: string) => transpiler.transformSync(code)
  /** A global's value, read from its descriptor. */
  const valueOf = (name: string): unknown => {
    const descriptor = getOwnPropertyDescriptor(globalThis, name)
    return descriptor !== undefined && hasOwn(descriptor, "value") ? descriptor.value : undefined
  }
  /** The prototype of the class a global holds, for the instances a restore rebuilds. */
  const prototypeOfClass = (name: string): object | undefined => {
    const value = valueOf(name)
    if (typeof value !== "function" || types.isProxy(value)) return undefined
    const descriptor = getOwnPropertyDescriptor(value, "prototype")
    return descriptor !== undefined && hasOwn(descriptor, "value") && typeof descriptor.value === "object" && descriptor.value !== null
      ? descriptor.value
      : undefined
  }

  /**
   * Runs compiled cell code at global scope with the cell's console, its
   * promise included, and answers its last value as the call shows it
   * (fanout.ts `lastValue`), awaited while the cell still runs so a chained
   * call can start.
   */
  const run = async <A>(cell: CellRun, start: () => A): Promise<{ readonly value: Option.Option<unknown> } | { readonly thrown: unknown }> => {
    live = [...live, cell]
    setConsole(cellConsole)
    restLater()
    try {
      return { value: await owner.run(cell, () => Fanout.lastValue(start(), errorText)) }
    } catch (cause) {
      return { thrown: cause }
    } finally {
      over(cell)
    }
  }
  /** `cell` is over: its end, or its stop. */
  const over = (cell: CellRun) => {
    live = live.filter((each) => each !== cell)
    if (live.length === 0) setConsole(hostConsole)
  }
  /** `cell` runs no further: no line, timer or call of it. */
  const stopCell = (cell: CellRun) => {
    cell.stopped = true
    over(cell)
    for (const timer of cell.armed) clearTimeout(timer)
    for (const timer of cell.ticking) clearInterval(timer)
  }
  /** A cell's marks: where it stands, and, once it runs on, the wait for the host to store the line before it starts. */
  const marksOf = (cell: CellRun) => {
    const stands = (line: number) => {
      Option.getOrThrowWith(Option.liftPredicate(cell, (each) => !each.stopped), () => new CellStopped())
      cell.line = line
      // Where an open cell stands is asked at its bound (`outlive`); one that runs on asks before each line.
      if (live.length > 1) restLater()
    }
    return {
      line: (line: number) => {
        if (cell.outlived && !cell.stopped) return true
        stands(line)
        return false
      },
      heard: (line: number) =>
        ahead(cell.id, line, cell.lines).then(() => {
          // Its code runs again, whatever it was taken to wait on.
          if (cell.rested) tell(cell, false)
          stands(line)
        }),
    }
  }
  /** The host's word that a line may start; on a host that stores none, a moment in which the worker hears a stop. */
  const ahead = Option.getOrElse(Option.fromUndefinedOr(host.ahead), () => () => sleep(0))
  /** Tells the host where `cell` stands. */
  const told = (cell: CellRun) => {
    for (const tellLine of Option.toArray(Option.fromUndefinedOr(host.line))) tellLine(cell.id, cell.line, cell.lines)
    restLater()
  }

  /** The declared names of `cell` that are globals it set: what it declared among them is kept as source. */
  const heldBy = (cell: CellRun) => Option.match(cell.scope, { onNone: (): ReadonlyArray<string> => [], onSome: (scope) => cell.names.filter(scope.holds) })
  /** What the cells that run on declared so far, kept as source: a save beside them has it. */
  const recordLive = (but: Option.Option<CellRun>) => {
    for (const cell of live) if (!Option.contains(but, cell)) declarations.record(cell.declared, heldBy(cell), false, valueOf)
  }
  /** The names bound since a result last named them; what `cell` declared among them is kept as source. */
  const bound = (cell: CellRun, ok: boolean) => {
    const names = newBindings()
    declarations.record(cell.declared, [...names, ...heldBy(cell)], ok, valueOf)
    recordLive(Option.some(cell))
    return names
  }
  /** `cell` as its answer shows it. */
  const evaluationOf = (cell: CellRun, ok: boolean): Evaluation => ({ ok, display: cell.output.read(), truncated: cell.output.truncated(), bindings: bound(cell, ok), attached: [...cell.attached] })

  return {
    /**
     * The running cell as it stands, for the host's cut: what it showed and bound so far (kept as a cell that
     * ran, so the store has them), its maps still in flight and the timers it awaited. The cell runs no further:
     * its worker is retired.
     */
    cut: () => {
      const cell = latest
      // Cut because as many run on as may: the host names the line it stood at.
      if (live.length > 1) told(cell)
      stopCell(cell)
      // A declaration the cell had not reached yet is hoisted, unset: it was never bound, so it is not kept.
      const before = reported
      for (const name of newBindings()) if (cell.names.includes(name) && Predicate.isUndefined(valueOf(name))) Reflect.deleteProperty(globalThis, name)
      reported = before
      return { evaluation: evaluationOf(cell, true), ledgers: cell.maps.filter((ledger) => !ledger.done), sleeps: cell.sleeps }
    },
    /** What lets a cell outlive its turn. */
    runsOn: {
      parks: false,
      /** The open cell's turn is over: the cell as its answer shows it. What it shows from now is told with its end. */
      outlive: (): Evaluation | Promise<Evaluation> => {
        const cell = latest
        cell.outlived = true
        told(cell)
        const evaluation = evaluationOf(cell, true)
        cell.output = newOutput()
        return evaluation
      },
      /** Stops cell `id`, which runs on: what it showed since its answer. */
      stop: (id: string): string =>
        Option.match(Arr.findFirst(live, (cell) => cell.id === id), {
          onNone: () => "",
          onSome: (cell) => {
            stopCell(cell)
            declarations.record(cell.declared, heldBy(cell), false, valueOf)
            // A cell that waited on this one's work waits on nothing now: its compute counts again.
            for (const each of live) if (each.rested && !waits(each)) tell(each, false)
            return cell.output.read()
          },
        }),
    },
    /** A moment, on the realm's own timer: the continuations of what already settled run in it. */
    moment: (_spare: boolean) => sleep(0),
    /** Stops cell `id`, whose end the engine itself tells (psychoscript); Bun's cells that run on stop through `runsOn`. */
    stop: (_id: string) => {},
    /** Runs one cell to its end, its promise included. */
    evaluate: async (source: string, tools: ReadonlyArray<Listing>, withholding: ReadonlyArray<Withheld>, cut?: Json): Promise<Evaluation> => {
      const cell = newCell(tools, withholding, Option.fromUndefinedOr(cut))
      latest = cell
      for (const text of strays) cell.output.append(text)
      strays = []
      const failed = (cause: unknown): Evaluation => {
        cell.output.append(errorText(cause))
        return evaluationOf(cell, false)
      }
      if (source.length > MAX_SOURCE_CHARS) return failed(new RangeError(`The code is over ${MAX_SOURCE_CHARS} characters`))
      const compiling = Result.try({ try: () => compileCell(source, compile, evaluateInRealm, marksOf(cell)), catch: (cause) => cause })
      if (Result.isFailure(compiling)) return failed(compiling.failure)
      const compiled = compiling.success
      cell.names = compiled.names
      cell.scope = compiled.scope
      cell.lines = compiled.lines
      if (Option.isNone(compiled.scope)) cell.line = compiled.lines
      // A name declared again is the newer cell's: each cell that runs on keeps its own from now.
      for (const each of live) Option.map(each.scope, (scope) => scope.yields(cell.names))
      // Before the cell runs: what it does to the globals cannot reach the parse.
      cell.declared = declarationsOf(source, compile)
      const ran = await run(cell, compiled.run)
      if ("thrown" in ran) return failed(ran.thrown)
      Option.map(compiled.scope, (scope) => scope.ended())
      for (const value of Option.toArray(ran.value)) cell.output.append(display(value))
      return evaluationOf(cell, true)
    },
    /** An error cell code raised outside any awaited path: the running cell's, else held for the next. */
    uncaught: (cause: unknown) => {
      const cell = here()
      if (isStopped()) return
      if (Option.isSome(cell)) cell.value.output.append(`Uncaught: ${errorText(cause)}`)
      else if (strays.length < MAX_STRAY_ERRORS) strays.push(`Uncaught (after an earlier cell ended): ${errorText(cause)}`)
    },
    /** Each binding as it stands: its value, and whether nothing can change inside it. No cell code runs. */
    globals: (): ReadonlyMap<string, Global> => {
      const all = new BindingMap<string, Global>()
      apply(mapForEach, namespace(), [(value: Global["stamp"], name: string) => void apply(mapSet, all, [name, { stamp: value, fixed: !Predicate.isObjectKeyword(value) || Predicate.isFunction(value) }])])
      return all
    },
    /**
     * The declarations as source, then every other binding as a clone. Runs no code a cell wrote. At once here; an
     * engine that suspends its continuations into the snapshot answers it later (psycho.ts). `final`: the cells that run
     * on stop first, so nothing they set comes after it.
     */
    snapshot: (final?: boolean): Snapshot | Promise<Snapshot> => {
      recordLive(Option.none())
      if (final === true) for (const cell of live) stopCell(cell)
      const globals = namespace()
      const sources = declarations.snapshot(globals)
      const values = new BindingMap<string, unknown>()
      apply(mapForEach, globals, [
        (value: unknown, name: string) => {
          if (!apply(mapHas, sources.carried, [name])) apply(mapSet, values, [name, value])
        },
      ])
      const encoded = encodeSnapshot(values, sources.classes, MAX_SNAPSHOT_BYTES - sources.bytes)
      // By index and definition: a cell may have replaced the array iterator or put setters on Array.prototype.
      // By index and definition: a cell may have replaced the array iterator or put setters on Array.prototype.
      const bindings: SnapshotBinding[] = []
      const take = (part: ReadonlyArray<SnapshotBinding>) => {
        for (let index = 0; index < part.length; index++) append(bindings, part[index]!)
      }
      take(sources.bindings)
      take(encoded.bindings)
      // A declaration that reads a binding the restore cannot bring back alive comes back and fails on use: named too.
      // (A cell that broke the built-ins this reads leaves the declarations unnamed rather than the snapshot failed.)
      const omitted: Omission[] = []
      const lost: string[] = []
      for (let index = 0; index < encoded.omitted.length; index++) {
        append(omitted, encoded.omitted[index]!)
        append(lost, encoded.omitted[index]!.name)
      }
      const functions: Array<{ readonly name: string; readonly sources: ReadonlyArray<string> }> = []
      for (let index = 0; index < sources.bindings.length; index++) {
        const binding = sources.bindings[index]!
        const source = decodeDeclaration(binding.value)
        if (binding.name !== "" && source?.kind === "declaration") append(functions, { name: binding.name, sources: [source.code] })
      }
      const closures = Result.getOrElse(Result.try(() => reaching(functions, lost)), () => [])
      for (let index = 0; index < closures.length; index++) append(omitted, { name: closures[index]!.name, reason: `uses ${closures[index]!.uses}` })
      return { bindings, omitted }
    },
    /**
     * Runs the stored imports again, then the declarations, each through the
     * cell's own transpile; then revives every other binding. Resolves to the
     * names it defined: a source that throws, or a value the codec cannot
     * read, is left out.
     */
    restore: async (bindings: ReadonlyArray<SnapshotBinding>): Promise<ReadonlyArray<string>> => {
      const names: string[] = []
      const sources = bindings.flatMap((binding) => {
        const source = decodeDeclaration(binding.value)
        return source === undefined ? [] : [{ ...source, name: binding.name }]
      })
      for (const source of [...sources.filter((item) => item.kind === "import"), ...sources.filter((item) => item.kind === "declaration")]) {
        let compiled: string
        try {
          compiled = transpiler.transformSync(source.code)
        } catch {
          continue
        }
        if ("thrown" in (await run(newCell(), () => evaluateInRealm(compiled)))) continue
        declarations.record(declarationsOf(source.code, compile), source.name === "" ? [] : [source.name], true, valueOf)
        if (source.name !== "") names.push(source.name)
      }
      for (const binding of bindings) {
        if (decodeDeclaration(binding.value) !== undefined) continue
        const decoded = decodeBinding(binding.value, prototypeOfClass)
        if (decoded === undefined) continue
        const defined = Reflect.defineProperty(globalThis, binding.name, {
          value: decoded.value,
          writable: true,
          enumerable: true,
          configurable: true,
        })
        if (defined) names.push(binding.name)
      }
      reported = namespace()
      return names
    },
  }
}

// ── worker loop ─────────────────────────────────────────────────────────────

/** The worker's side of the pipes. */
export interface Transport {
  readonly requests: AsyncIterable<Request>
  readonly send: (response: Response) => Promise<void>
  /** Closes the cell's output on stdout, before its result frame. */
  readonly endOutput: (token: string) => Promise<void>
}

/** A value as JSON for a cut's record: what JSON cannot hold, as its text. */
const jsonOf = <A>(value: A): Json =>
  Effect.runSync(Effect.try(() => jsonInput(value)).pipe(Effect.orElseSucceed(() => String(value))))

/**
 * The record of one `tools.map` in flight at a cut: each item finished (with its value), started (its call answered
 * with work still running: a handle), pending (its call in flight, kept or stopped by the cut) or not started; and
 * the values of those left to run, so `tools.map(kernel.cut.maps[0].remaining, fn)` runs them and nothing that finished.
 */
const mapRecord = (ledger: Ledger, calls: ReadonlyArray<{ readonly index: number; readonly started: Option.Option<string> }>): MapRecord => {
  const finished: Array<MapRecord["finished"][number]> = []
  const pending: Array<number> = []
  const started: Array<MapRecord["started"][number]> = []
  const notStarted: Array<number> = []
  const remaining: Array<Json> = []
  ledger.states.forEach((state, index) => {
    if (state.kind === "finished") return void finished.push({ index, value: jsonOf(state.value) })
    const handed = Arr.findFirst(calls, (each) => each.index === index && Option.isSome(each.started))
    if (state.kind === "running" && Option.isSome(handed)) return void started.push({ index, handle: Option.getOrElse(handed.value.started, () => "") })
    if (state.kind === "running") pending.push(index)
    else notStarted.push(index)
    remaining.push(jsonOf(ledger.items[index]))
  })
  return { items: ledger.items.length, finished, pending, started, notStarted, remaining }
}

/** A host call in flight, with the cell that made it when its engine says (psycho.ts). */
interface Flight {
  readonly reply: Promise<Json>
  readonly cell: Option.Option<string>
}

/**
 * Waits for every host call cell `id` left in flight, so the host never sees an orphaned call: its own and those no
 * cell claims, never a call of another cell's continuation. A cell that runs on (`continues`) waits for none: its
 * continuation holds its calls.
 */
const settled = async (inflight: ReadonlyArray<Flight>, id: string, continues: boolean) => {
  const owned = () => inflight.filter((each) => Option.getOrElse(each.cell, () => id) === id)
  while (!continues && owned().length > 0) await Promise.allSettled(owned().map((each) => each.reply))
}

/**
 * The frame that sends `entry` as call `call`: a rejoin asks the host for the call its key names. Where a cell can outlive
 * its turn (`outlives`) a call it did not await is the cell's all the same; elsewhere it is handed on as its handle.
 * `unsaved`: what the cell set that no save has, when that is not what it last said.
 */
const frameOf = (outlives: boolean, call: string, entry: { readonly name: string; readonly input: Json; readonly mark: Mark; readonly cell: Option.Option<string>; readonly key: Option.Option<string>; readonly rejoin: boolean }, unsaved: (cell: string) => Option.Option<ReadonlyArray<string>>): Response => {
  const cell = Option.match(entry.cell, { onNone: () => ({}), onSome: (each) => ({ cell: each }) })
  if (entry.rejoin) return { type: "rejoin", call, key: Option.getOrElse(entry.key, () => ""), ...cell }
  const key = Option.match(entry.key, { onNone: () => ({}), onSome: (each) => ({ key: each }) })
  return { type: "call", call, name: entry.name, input: entry.input, explicit: (entry.mark.told = entry.mark.explicit || (!outlives && !entry.mark.awaited)), ...cell, ...key, ...Option.match(Option.flatMap(entry.cell, unsaved), { onNone: () => ({}), onSome: (names) => ({ unsaved: names }) }) }
}

/** `f` of `value`, at once when it is one, else once it settles (a snapshot an engine answers later). */
const after = <A, B>(value: A | Promise<A>, f: (value: A) => B | Promise<B>): B | Promise<B> => {
  if (value instanceof Promise) return value.then(f)
  return f(value)
}

/** Whether a cell answered at its top level with work still running, as its continuation (psychoscript). */
const continuesOf = (result: Evaluation) => "continues" in result && result.continues === true

/**
 * Serves the requests that come whether a cell is open or not: a cut (not awaited: the host sends the cell no reply
 * past it), the end of the open cell's turn, the stop of a cell that runs on, and the word that its next line may start. Whether `request` was one.
 */
const heard = (
  request: Request,
  on: {
    readonly cut: (request: Extract<Request, { type: "cut" }>) => Promise<void>
    readonly outlive: (id: string) => void
    readonly stop: (id: string) => void
    readonly go: (id: string) => void
  },
): request is Extract<Request, { type: "cut" | "outlive" | "stop" | "go" }> => {
  if (request.type === "cut") {
    on.cut(request).catch(die)
    return true
  }
  if (request.type === "outlive") on.outlive(request.id)
  else if (request.type === "stop") on.stop(request.id)
  else if (request.type === "go") on.go(request.id)
  else return false
  return true
}

/** One cell the worker runs: the open one, or one that runs on past its turn. */
interface Cell {
  readonly id: string
  readonly token: string
  /** Its result once it ended (it may wait on its calls after). */
  result: Option.Option<Evaluation>
  /** Every call of it by its id, for the record a cut makes of its maps. */
  readonly made: Map<string, Mark>
  calls: number
  /** Its output on stdout is closed: at its end or its turn's, whichever is first. */
  closed: Option.Option<Promise<void>>
  /** Its turn ended and it runs on: settles once that answer is sent, so its end is never told before it. */
  answered: Option.Option<Promise<void>>
  /** A cut or a stop: it runs no further, no call of it reaches the host and no reply reaches it. */
  stopped: boolean
}

/** What runs the cells: the Bun realm's evaluator by default; another engine's (psycho.ts) with the same shape. */
type BunEvaluator = ReturnType<typeof makeEvaluator>
export type Evaluator = Omit<BunEvaluator, "runsOn"> & Partial<Pick<BunEvaluator, "runsOn">>

/** A call the host has, or one waiting for a free slot: its mark, and how it settles. */
interface Pending {
  readonly name: string
  readonly input: Json
  readonly mark: Mark
  readonly cell: Option.Option<string>
  /** The call's lasting key (psychoscript); a rejoin asks for the call it names, made before a restart. */
  readonly key: Option.Option<string>
  readonly rejoin: boolean
  readonly resolve: (value: Json) => void
  readonly reject: (error: Error) => void
}

const errorOf = (cause: unknown): Error => {
  if (Predicate.isError(cause)) return cause
  return new Error(String(cause))
}

/** Settles call `entry` by the host's reply. */
const settleBy = (entry: Pending, reply: Extract<Request, { type: "reply" }>) => {
  if (!reply.ok) return entry.reject(new Error(reply.message))
  if (Predicate.isString(reply.running)) return entry.reject(new HeldReply(reply.running, reply.value))
  return entry.resolve(reply.value)
}

/** How a cell that ran on ended by itself. */
const outcomeOf = (result: Evaluation): ContinuationOutcome => {
  if (result.ok) return "succeeded"
  return "failed"
}

/** Serves requests until the host closes the request pipe. */
export const runWorker = async (
  transport: Transport,
  workingDirectory: string,
  onUncaught: (report: (cause: unknown) => void) => void,
  evaluatorOf: (host: Host, workingDirectory: string) => Evaluator = makeEvaluator,
) => {
  const pending = new Map<string, Pending>()
  let sequence = 0
  /** The open cell. */
  let active = Option.none<Cell>()
  /** The open cell and those that run on, by id. */
  const cells = new Map<string, Cell>()
  const cellOf = (id: Option.Option<string>) => Option.match(id, { onNone: () => active, onSome: (each) => Option.fromUndefinedOr(cells.get(each)) })
  /** Set by a cut that spares no other cell: nothing more reaches the host. */
  let retired = false
  const isStopped = (entry: { readonly cell: Option.Option<string> }) => retired || Option.exists(cellOf(entry.cell), (cell) => cell.stopped)
  /** The cells that wait to start a line, by id: each goes on by the host's `go`, and one that is stopped never does. */
  const starting = new Map<string, () => void>()
  /** The host calls in flight, each with the cell that made it when its engine says (psycho.ts). */
  const inflight: Array<Flight> = []
  // Calls made in one tick go to the host together, after the tick: by then the cell has asked for each handle it
  // wants, so the host is told which (spec W2b), and sees siblings as siblings. At most
  // `MAX_PENDING_CALLS` reach the host at once; a call past them waits for a free slot.
  const queued: Array<readonly [string, Pending]> = []
  let flushing = false
  /** What each cell that runs on has set since the last save that stands: said with its lines, its calls and the saves. */
  const sets = makeCellSets(() => evaluator.globals())
  const unsaved = (names: ReadonlyArray<string>) => Option.match(Option.liftPredicate(names, (all) => all.length > 0), { onNone: () => ({}), onSome: (all) => ({ unsaved: all }) })
  const flush = () => {
    flushing = false
    while (queued.length > 0 && pending.size < MAX_PENDING_CALLS && !retired) {
      const [call, entry] = queued.shift()!
      if (isStopped(entry)) continue
      pending.set(call, entry)
      transport
        .send(frameOf(Predicate.isNotUndefined(evaluator.runsOn), call, entry, sets.called))
        .catch((cause: unknown) => {
          pending.delete(call)
          entry.reject(errorOf(cause))
        })
    }
  }
  /** Sends a call, or a rejoin, with the calls of its tick: its reply settles it. */
  const enqueue = (entry: Omit<Pending, "resolve" | "reject">) => {
    const reply = Effect.runPromise(
      Effect.callback<Json, Error>((resume) => {
        if (isStopped(entry)) return
        const call = String(++sequence)
        if (!entry.rejoin) Option.map(cellOf(entry.cell), (cell) => cell.made.set(call, entry.mark))
        queued.push([call, { ...entry, resolve: (value) => resume(Effect.succeed(value)), reject: (error) => resume(Effect.fail(error)) }])
        if (!flushing) {
          flushing = true
          setImmediate(flush)
        }
      }),
    )
    const flight = { reply, cell: entry.cell }
    inflight.push(flight)
    const forget = () => void inflight.splice(inflight.indexOf(flight), 1)
    reply.then(forget, forget)
    return reply
  }
  let ending: ReadonlyArray<string> = []
  let keeping = Option.none<ReadonlyArray<string>>()
  /** The session's own file of bindings (kept.ts), once a restore opened it: every snapshot is stored there. */
  let kept = Option.none<Kept>()
  /**
   * Restores `request`'s bindings (after what the session's own file holds, when it names one), the continuations the
   * host saw end (`ended`) and serves (`keep`) named to it, and answers their names.
   */
  const restored = (request: Extract<Request, { type: "restore" }>) => {
    ending = Option.getOrElse(Option.fromUndefinedOr(request.ended), (): ReadonlyArray<string> => [])
    keeping = Option.fromUndefinedOr(request.keep)
    // A file that cannot be opened keeps nothing: the snapshots go to the host's store, as before the file.
    const opening = Option.match(Option.fromUndefinedOr(request.store), {
      onNone: () => Effect.succeedNone,
      onSome: (path) => Effect.option(openKept(path)),
    })
    return Effect.runPromise(opening).then((opened) => {
      if (Option.isSome(opened)) kept = opened
      const held = Option.flatMap(opened, (each) => each.held)
      const bindings = [...Option.getOrElse(held, (): ReadonlyArray<SnapshotBinding> => []), ...request.bindings]
      const names = Option.match(held, { onNone: () => ({}), onSome: (each) => ({ kept: each.map((binding) => binding.name) }) })
      for (const { value } of bindings) for (const { code } of Option.toArray(Option.fromUndefinedOr(decodeDeclaration(value)))) sets.learn(code)
      for (const [id, source] of Object.entries(request.sources ?? {})) sets.begin(id, source)
      return evaluator.restore(bindings).then((restoredNames) => {
        sets.restored()
        return transport.send({ type: "restored", id: request.id, names: restoredNames, ...names })
      })
    })
  }
  /**
   * The snapshot as the host gets it: stored in the session's own file when the worker opened one (only what changed
   * is written), the frame then carrying no binding but what the store took; else the bindings, for the host to store.
   * A write that fails ends the worker, a stale one whose file the next worker took over too (`Superseded`): the
   * next worker restores the last snapshot written.
   */
  const stored = (snapshot: Snapshot): Snapshot | Promise<Snapshot> =>
    Option.match(kept, {
      onNone: (): Snapshot | Promise<Snapshot> => snapshot,
      onSome: (file) => Effect.runPromise(Effect.map(file.write(snapshot.bindings), (report): Snapshot => ({ ...snapshot, bindings: [], kept: report }))),
    })
  /** `snapshot` stored, once the calls its cells made reached the host: each is held there for a cell the next worker resumes. */
  const savedCalls = (snapshot: Snapshot) => {
    flush()
    return stored(snapshot)
  }
  /** A save of the session, and what it leaves out of what the cells that run on set. `final`: they run no further. */
  const saved = (final: boolean) => {
    sets.taking()
    return after(after(evaluator.snapshot(final), savedCalls), (snapshot) => {
      if (snapshot.stale === true) return snapshot
      const left = sets.landed(snapshot.omitted.map((each) => each.name), final)
      if (Object.keys(left).length === 0) return snapshot
      return { ...snapshot, unsaved: left }
    })
  }
  const evaluator = evaluatorOf(
    {
      call: (name, input, mark, cell, key) => {
        const by = Option.fromUndefinedOr(cell)
        const counted = Option.orElse(cellOf(by), () => active)
        if (Option.exists(counted, (each) => each.calls >= MAX_CALLS_PER_CELL)) return Promise.reject(new Error(`More than ${MAX_CALLS_PER_CELL} tool calls in one cell`))
        for (const each of Option.toArray(counted)) each.calls++
        return enqueue({ name, input, mark, cell: by, key: Option.fromUndefinedOr(key), rejoin: false })
      },
      rejoin: (key, cell) => enqueue({ name: "", input: {}, mark: { explicit: false, awaited: true, told: false, item: Option.none() }, cell: Option.some(cell), key: Option.some(key), rejoin: true }),
      resumed: (id) => void transport.send({ type: "resumed", id }).catch(die),
      ended: () => ending,
      keeps: () => keeping,
      current: () => Option.map(active, (each) => each.id),
      continued: (id, outcome, output) => {
        sets.end(id)
        transport.send({ type: "continued", id, outcome, output }).catch(die)
      },
      resting: (id, resting) => void transport.send({ type: "resting", id, resting }).catch(die),
      moved: (id) => transport.send({ type: "moved", id }).catch(die),
      line: (id, line, lines) => void transport.send({ type: "line", id, line, lines, ...unsaved(sets.at(id, line)) }).catch(die),
      ahead: (id, line, lines) => {
        const { promise, resolve } = settledLater<void>()
        starting.set(id, resolve)
        transport.send({ type: "line", id, line, lines, ahead: true, ...unsaved(sets.at(id, line)) }).catch(die)
        return promise
      },
    },
    workingDirectory,
  )
  onUncaught(evaluator.uncaught)
  /** Closes `cell`'s output on stdout, once. */
  const close = (cell: Cell) => {
    const closing = Option.getOrElse(cell.closed, () => transport.endOutput(cell.token))
    cell.closed = Option.some(closing)
    return closing
  }
  const evaluate = async (request: Extract<Request, { type: "evaluate" }>) => {
    const cell: Cell = { id: request.id, token: request.token, result: Option.none(), made: new Map(), calls: 0, closed: Option.none(), answered: Option.none(), stopped: false }
    active = Option.some(cell)
    cells.set(cell.id, cell)
    sets.begin(cell.id, request.source)
    const result = await evaluator.evaluate(request.source, request.tools, request.withheld, request.cut)
    if (cell.stopped) return
    // What it showed since its answer, when its turn ended first.
    const since = Option.match(cell.answered, { onNone: () => "", onSome: () => result.display })
    cell.result = Option.some(result)
    await close(cell)
    const continues = continuesOf(result)
    // The calls it made reach the host before its answer. A cell that runs on (psychoscript) answers now: its
    // continuation holds them; any other once they settled.
    flush()
    await settled(inflight, request.id, continues)
    if (cell.stopped) return
    cells.delete(cell.id)
    // Work left past its top level may still set what any line's callback does.
    if (continues) sets.at(cell.id, Number.MAX_SAFE_INTEGER)
    else sets.end(cell.id)
    if (Option.isSome(cell.answered)) {
      // Work left past its top level: the engine tells its end (`Host.continued`).
      if (continues) return
      await cell.answered.value
      return transport.send({ type: "continued", id: cell.id, outcome: outcomeOf(result), output: since })
    }
    active = Option.none()
    await transport.send({ type: "evaluated", id: request.id, ...result })
  }
  /** The open cell's turn is over: it is answered as it stands, and runs on. One that ended meanwhile has answered. */
  const outlive = (id: string) => {
    for (const cell of Option.toArray(Option.filter(active, (each) => each.id === id && !each.stopped)))
      for (const engine of Option.toArray(Option.fromUndefinedOr(evaluator.runsOn))) {
        active = Option.none()
        const ended = cell.result
        const stood = engine.outlive()
        const answered = close(cell).then(() => stood).then((soFar) => transport.send({ type: "evaluated", id, ...Option.getOrElse(ended, () => soFar), continues: true }))
        cell.answered = Option.some(answered)
        answered.catch(die)
      }
  }
  /** Drops `cell`: it runs no further, and its calls not sent yet are not made. */
  const drop = (cell: Cell) => {
    cell.stopped = true
    cells.delete(cell.id)
    sets.end(cell.id)
    starting.delete(cell.id)
    for (const [call, entry] of [...pending]) if (Option.contains(entry.cell, cell.id)) pending.delete(call)
    const kept = queued.filter(([, entry]) => !Option.contains(entry.cell, cell.id))
    queued.splice(0, queued.length, ...kept)
    for (const flight of inflight.filter((each) => Option.contains(each.cell, cell.id))) inflight.splice(inflight.indexOf(flight), 1)
    if (queued.length > 0) flush()
  }
  /** Stops cell `id`, which runs on, and tells its end; one that ended meanwhile has told it. */
  const stop = (id: string) =>
    Option.match(Option.fromUndefinedOr(evaluator.runsOn), {
      onNone: () => void evaluator.stop(id),
      onSome: (engine) => {
        const own = Option.filter(Option.fromUndefinedOr(cells.get(id)), (each) => Option.isSome(each.answered))
        // Work past a top level, or a cell a restore resumed: the engine tells its end.
        if (Option.isNone(own)) evaluator.stop(id)
        for (const cell of Option.toArray(own)) {
          drop(cell)
          const output = engine.stop(id)
          Option.map(cell.answered, (answered) => answered.then(() => transport.send({ type: "continued", id, outcome: "cut", output })).catch(die))
        }
      },
    })
  /** The host stored the line cell `id` waits to start. */
  const go = (id: string) => {
    const start = Option.fromUndefinedOr(starting.get(id))
    starting.delete(id)
    for (const each of Option.toArray(start)) each()
  }
  /** The handle a call the cut names as `started` handed on. */
  const startedOf = (told: Map<string, Extract<Request, { type: "cut" }>["calls"][number]>, call: string) =>
    Option.fromUndefinedOr(told.get(call)).pipe(
      Option.filter((each) => each.state === "started"),
      Option.map((each) => Option.getOrElse(Option.fromUndefinedOr(each.handle), () => "")),
    )
  /** The host cut the running cell: it answers with the cell as it stands, and runs no further. */
  const cut = (request: Extract<Request, { type: "cut" }>) => {
    const cell = active
    // Heard at once: the host's grace is for a worker that does not yield, not for the snapshot that follows.
    return (
      transport
        .send({ type: "cutting", id: request.id })
        // What the replies already in settled is the cell's before it is read: a moment, then nothing more of it runs.
        .then(() => evaluator.moment(request.spare === true))
        .then(() => {
          // With `spare` the worker lives on for the cells that run in it.
          if (request.spare === true) {
            for (const each of Option.toArray(cell)) drop(each)
            active = Option.none()
          } else {
            retired = true
            queued.length = 0
          }
          for (const each of Option.toArray(cell)) each.stopped = true
          const stood = evaluator.cut()
          const evaluation = Option.getOrElse(
            Option.flatMap(cell, (each) => each.result),
            () => stood.evaluation,
          )
          const told = new Map(request.calls.map((each) => [each.call, each]))
          const itemsOf = (ledger: Ledger) =>
            [...Option.match(cell, { onNone: () => new Map<string, Mark>(), onSome: (each) => each.made })].flatMap(([call, mark]) =>
              Option.toArray(Option.filter(mark.item, (item) => item.ledger === ledger)).map((item) => ({ index: item.index, started: startedOf(told, call) })),
            )
          const maps = stood.ledgers.map((ledger) => mapRecord(ledger, itemsOf(ledger)))
          return after(after(evaluator.snapshot(), stored), (snapshot) => {
            const answer = () => transport.send({ type: "cut", id: request.id, ...evaluation, snapshot, maps, sleeps: stood.sleeps })
            // A cell still running closes its output first; one that ended (and waits on its calls) closed it then.
            return Option.match(
              Option.filter(cell, (each) => Option.isNone(each.result)),
              { onNone: answer, onSome: (each) => close(each).then(answer) },
            )
          })
        })
    )
  }
  const outlives = Predicate.isNotUndefined(evaluator.runsOn)
  await transport.send({ type: "ready", outlives, ...Option.match(Option.liftPredicate(evaluator.runsOn, (engine) => engine?.parks === true), { onNone: () => ({}), onSome: () => ({ parks: true }) }) })
  for await (const request of transport.requests) {
    if (request.type === "reply") {
      const entry = pending.get(request.call)
      if (!entry) continue
      pending.delete(request.call)
      if (isStopped(entry)) continue
      settleBy(entry, request)
      if (queued.length > 0) flush()
      continue
    }
    if (heard(request, { cut, outlive, stop, go })) {
      // Served whether a cell runs or not.
    } else if (Option.isSome(active)) die(new Error(`a ${request.type} request while a cell is open`))
    else if (request.type === "evaluate") evaluate(request).catch(die)
    else if (request.type === "snapshot") await after(saved(request.final === true), (snapshot) => transport.send({ type: "snapshot", id: request.id, ...snapshot }))
    else await restored(request)
  }
}

// ── process entry ───────────────────────────────────────────────────────────

/** The worker process's end, with `code`: the one place a worker program exits. */
export const end = (code: number): never => process.exit(code)

/** The worker's end on a fault: its words on stderr, the host's diagnostics, and exit 1. */
export const die = (cause: unknown): never => {
  stderr.write(`kernel worker: ${errorText(cause)}\n`)
  return end(1)
}

const frameJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

/** Frames on fd 3 and 4; stdout carries the cell's own output and the end markers. */
export const descriptorTransport = (): Transport => {
  const writer = Bun.file(RESPONSE_FD).writer()
  let queue = Promise.resolve()
  return {
    requests: (async function* () {
      const reader = makeFrameReader()
      for await (const chunk of Bun.file(REQUEST_FD).stream()) {
        const read = reader.push(chunk)
        // The host encoded each frame from `Request`, so its JSON is one.
        for (const text of read.frames) yield frameJson(text) as Request
        for (const error of Option.toArray(Option.fromUndefinedOr(read.error))) die(error)
      }
    })(),
    send: (response) => {
      const encoded = encodeFrame(response)
      if (encoded._tag === "Oversized") return Promise.reject(new Error(oversized(encoded.size)))
      // Written now, flushed after: frames sent in one tick (a tick's calls) reach the host together.
      writer.write(encoded.bytes)
      // A rest's end is out before the code that woke runs on: a loop after a timer never hides it from the host.
      if (response.type === "resting") void writer.flush()
      queue = queue.then(() => writer.flush()).then(() => {})
      return queue
    },
    // The callback fires once the marker reached the OS, so all the cell wrote before it is in the pipe.
    endOutput: (token) =>
      new Promise((resolve, reject) => stdout.write(outputMarker(token), (error) => (error ? reject(error) : resolve()))),
  }
}

/**
 * macOS has no parent-death signal, and a cell in a synchronous loop never
 * yields, so only a separate thread can notice the host died: it sees this
 * process reparented and kills the process group, a cell's children with it.
 */
export const watchParent = () => {
  const source = `const host = ${process.ppid}
setInterval(() => {
  if (process.ppid === host) return
  try { process.kill(-process.pid, "SIGKILL") } catch { process.kill(process.pid, "SIGKILL") }
}, 250)`
  return new Worker(URL.createObjectURL(new Blob([source])), { ref: false })
}

if (import.meta.main) {
  watchParent()
  const stray: unknown[] = []
  let report: ((cause: unknown) => void) | undefined
  const uncaught = (cause: unknown) => (report ? report(cause) : stray.push(cause))
  process.on("uncaughtException", uncaught)
  process.on("unhandledRejection", uncaught)
  await runWorker(descriptorTransport(), process.cwd(), (handler) => {
    report = handler
    for (const cause of stray.splice(0)) handler(cause)
  }).then(() => end(0), die)
}
