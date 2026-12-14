/**
 * The shell inside a cell: `await tools.shell({ command })` runs a command and
 * resolves to a live handle, and the handle's methods act on it. The shell
 * tool's actions that act on a shell (`{ action: "check", id }`,
 * `{ action: "wait", id, ms }`, `{ action: "kill", id }`,
 * `{ action: "list" }`) stay the model's direct tool input; in a cell they are
 * methods: `.refresh()`, `.read()`, `.wait(ms)`, `.kill()` (or `.stop()`),
 * `tools.shell.list()`, `tools.shell.handle(id)`, which call the tool with
 * those actions underneath.
 *
 * A handle is the shell tool's handle (`{ id, state, exitCode?, signal?,
 * runtimeMs, output, next, truncated, backgrounded? }`) as a live object. Its
 * data fields are plain and enumerable, so it prints, serializes and survives
 * a kernel restart as data; its methods are not enumerable, so a restart drops
 * them, and `tools.shell.handle(id)` builds a live one again.
 *
 * Each method calls the shell tool with the handle's id, writes the handle it
 * returns into this one, and resolves to this one. `output` is the output the
 * handle has seen, newest last (up to `MAX_HANDLE_OUTPUT_CHARS`), or what
 * `read({ offset | lines })` asked for. The tool shows what is new since the
 * last look, and in a cell that look is the cell's own call, not the model's:
 * a `wait()` after a run that already showed everything sees nothing new. So
 * `refresh`, `wait`, `kill` and a bare `read` add what they see to the output
 * the handle holds when it continues from there (`next`), and replace it when
 * it does not (another handle on the same shell read in between).
 *
 * @module
 */
import { Array as Arr, Option, Predicate, Schema } from "effect"
import type { Json } from "../frame.ts"

/** How long `wait()` without a limit waits: the shell tool's own foreground limit. */
export const DEFAULT_WAIT_MS = 10 * 60 * 1_000

/** How a wait's limit may be written: the ms, or an object naming them as `ms`, `timeout` or `timeoutMs`. */
export type WaitLimit = number | { readonly ms?: number; readonly timeout?: number; readonly timeoutMs?: number }

const Most = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Limit = Schema.Union([
  Schema.Undefined,
  Most,
  Schema.Struct({ ms: Schema.optionalKey(Most), timeout: Schema.optionalKey(Most), timeoutMs: Schema.optionalKey(Most) }),
])
const decodeLimit = Schema.decodeUnknownOption(Limit)

/** The limits a decoded wait names: none, or one, or more (which is wrong). */
const mostsOf = (limit: typeof Limit.Type): ReadonlyArray<number> => {
  if (Predicate.isNumber(limit)) return [limit]
  if (Predicate.isUndefined(limit)) return []
  return Object.values(limit)
}

/** A wrong use of a shell's method or of `tools.shell`: a TypeError with `message`. */
const misuse = (message: string): never => {
  throw new TypeError(message)
}

const shown = (limit?: WaitLimit) => {
  if (Predicate.isString(limit)) return `"${limit}"`
  if (Predicate.isObject(limit)) return `{ ${Object.keys(limit).join(", ")} }`
  return `${limit}`
}

/**
 * The most a `wait` waits, in ms, as agents write it: `wait(5000)`, `wait({ ms: 5000 })`, `wait({ timeout: 5000 })`,
 * `wait({ timeoutMs: 5000 })`; none (`wait()`, `wait({})`) is none. Anything else throws, naming those forms.
 */
export const waitMs = (limit?: WaitLimit): Option.Option<number> =>
  Option.match(
    Option.filter(Option.map(decodeLimit(limit, { onExcessProperty: "error" }), mostsOf), (mosts) => mosts.length <= 1),
    {
      onNone: () =>
        misuse(`wait takes the most to wait in ms: wait(5000), wait({ ms: 5000 }), wait({ timeout: 5000 }) or wait({ timeoutMs: 5000 }), not ${shown(limit)}`),
      onSome: Arr.head,
    },
  )

/** The fields of a handle's state, as the shell tool gives them in a handle and in a list. */
interface ShellState {
  readonly id: string
  readonly state: "running" | "exited" | "killed"
  readonly exitCode?: number
  readonly signal?: string
  readonly timedOut?: boolean
  readonly runtimeMs: number
}

/** The shell tool's handle, as JSON. */
export interface ShellHandleData extends ShellState {
  readonly output: string
  readonly next: number
  readonly truncated: boolean
  readonly backgrounded?: "start" | "limit" | "user"
  /** Words the kernel adds to a running answer the cell's hold gave back: "still running: …" (hold.ts `heldAnswer`). */
  readonly note?: string
}

/** A live handle: the data, updated in place by each method. */
export interface ShellHandle extends ShellHandleData {
  /** The output from byte `offset` (a handle's `next`), or the last `lines` lines; else adds what is new. */
  read(options?: { readonly offset?: number; readonly lines?: number }): Promise<ShellHandle>
  /** Waits up to `ms` (or `{ ms | timeout | timeoutMs }`) for the command to end, never past the cell's hold: a handle still running then says so in `note`. */
  wait(ms?: WaitLimit): Promise<ShellHandle>
  /** Stops the command: SIGTERM to its process group, SIGKILL 3 s later. No end notice follows. */
  kill(): Promise<ShellHandle>
  /** The same as `kill`: every kind of handle stops with `stop`. */
  stop(): Promise<ShellHandle>
  /** Its state now, and adds the output that is new since the last look. */
  refresh(): Promise<ShellHandle>
}

/** A handle `tools.shell.list()` gives: also what the list says of the shell. */
export interface ListedShellHandle extends ShellHandle {
  readonly description: string
  readonly command: string
  /** Unix milliseconds. */
  readonly started: number
  readonly background: boolean
}

/** Calls the shell tool with an input (made JSON on the way) and resolves to its result. */
export type CallShell = (input: unknown) => Promise<Json>

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isShellState = (value: unknown): value is ShellState =>
  record(value) &&
  typeof value.id === "string" &&
  value.id.startsWith("sh_") &&
  typeof value.state === "string" &&
  typeof value.runtimeMs === "number"

/** Whether a shell result is a handle. */
export const isShellHandle = (value: unknown): value is ShellHandleData =>
  isShellState(value) && typeof Reflect.get(value, "output") === "string"

const method = (handle: object, name: string, value: (...args: never[]) => unknown) =>
  Object.defineProperty(handle, name, { value, writable: true, enumerable: false, configurable: true })

/** `data` as a live handle whose methods reach the shell tool through `call`. */
export const makeShellHandle = <Data extends ShellHandleData>(data: Data, call: CallShell): Data & ShellHandle => {
  const handle = { ...data } as Data & ShellHandle
  // `follow`: the call shows what is new since the last look, which goes after the output this handle holds when
  // it starts where that output ends; else the call's output is what it asked for, and replaces it.
  const update = async (input: Record<string, Json>, follow: boolean): Promise<ShellHandle> => {
    const result = await call({ ...input, id: handle.id })
    if (!isShellHandle(result)) throw new Error(`The shell tool did not return a handle for ${handle.id}`)
    const continues = follow && result.next - byteLength(result.output) === handle.next
    // A note is of the answer it came with (hold.ts `heldAnswer`): a later answer without one clears it.
    Reflect.deleteProperty(handle, "note")
    Object.assign(handle, result, continues ? kept(handle.output + result.output, handle.truncated || result.truncated) : {})
    return handle
  }
  method(handle, "read", (options?: { readonly offset?: number; readonly lines?: number }) =>
    update(
      {
        action: "check",
        ...(options?.offset === undefined ? {} : { offset: options.offset }),
        ...(options?.lines === undefined ? {} : { lines: options.lines }),
      },
      options?.offset === undefined && options?.lines === undefined,
    ),
  )
  method(handle, "wait", (limit?: WaitLimit) => update({ action: "wait", ms: Option.getOrElse(waitMs(limit), () => DEFAULT_WAIT_MS) }, true))
  method(handle, "kill", () => update({ action: "kill" }, true))
  // One shape across kinds: `stop` is every handle's, and a shell's is its kill.
  method(handle, "stop", () => update({ action: "kill" }, true))
  method(handle, "refresh", () => update({ action: "check" }, true))
  return handle
}

/** The most output a handle holds, in characters: what one cell can show. Older output stays readable by offset. */
export const MAX_HANDLE_OUTPUT_CHARS = 64 * 1024

const encoder = new TextEncoder()
const byteLength = (text: string) => encoder.encode(text).length

/** `output` cut to its newest `MAX_HANDLE_OUTPUT_CHARS`, and whether earlier output is missing from it. */
const kept = (output: string, truncated: boolean) =>
  output.length > MAX_HANDLE_OUTPUT_CHARS
    ? { output: output.slice(-MAX_HANDLE_OUTPUT_CHARS), truncated: true }
    : { output, truncated }

/** The method a cell uses in place of each action that acts on a shell. */
const ACTIONS: Readonly<Record<string, (id: string) => string>> = {
  list: () => "await tools.shell.list()",
  kill: (id) => `(await tools.shell.handle(${id})).kill()`,
  wait: (id) => `(await tools.shell.handle(${id})).wait(ms)`,
  check: (id) => `(await tools.shell.handle(${id})).refresh()`,
}

/** The method a cell uses in place of each field that acts on a shell, the flags before actions among them. */
const INSTEAD: ReadonlyArray<readonly [field: string, method: (id: string) => string]> = [
  ["list", () => "await tools.shell.list()"],
  ["kill", (id) => `(await tools.shell.handle(${id})).kill()`],
  ["wait", (id) => `(await tools.shell.handle(${id})).wait(ms)`],
  ["ms", (id) => `(await tools.shell.handle(${id})).wait(ms)`],
  ["offset", (id) => `(await tools.shell.handle(${id})).read({ offset })`],
  ["lines", (id) => `(await tools.shell.handle(${id})).read({ lines })`],
  ["id", (id) => `(await tools.shell.handle(${id})).refresh()`],
]

/**
 * `tools.shell(input)`: runs a command and resolves to its live handle. An
 * input with an action other than `run` (`check`, `wait`, `kill`, `list`),
 * or a field that acts on a shell (`id`, `ms`, `offset`, `lines`, and the
 * older flags `kill`, `wait`, `list`), throws, naming the method to use instead.
 */
export const runShell = async (input: unknown, call: CallShell): Promise<ShellHandle> => {
  if (record(input)) {
    const id = typeof input.id === "string" ? JSON.stringify(input.id) : "id"
    const action = typeof input.action === "string" ? ACTIONS[input.action] : undefined
    if (action !== undefined)
      misuse(`tools.shell takes a command to run, not action "${String(input.action)}"; use ${action(id)}`)
    const found = INSTEAD.find(([field]) => input[field] !== undefined)
    if (found !== undefined) {
      const [field, instead] = found
      misuse(`tools.shell takes a command to run, not ${field}; use ${instead(id)}`)
    }
  }
  const result = await call(input)
  if (!isShellHandle(result)) throw new Error("The shell tool did not return a handle")
  return makeShellHandle(result, call)
}

/** `tools.shell.handle(id)`: a live handle for one of the session's shells, rebuilt by checking it (a restore's handles come back from one list instead: `restoredShells`). */
export const handleOf = async (id: unknown, call: CallShell): Promise<ShellHandle> => {
  if (typeof id !== "string" || !id.startsWith("sh_")) throw new TypeError("tools.shell.handle takes a shell ID (sh_…)")
  const result = await call({ action: "check", id })
  if (!isShellHandle(result)) throw new Error(`The shell tool did not return a handle for ${id}`)
  return makeShellHandle(result, call)
}

/**
 * `tools.shell.list()`: a live handle for each of the session's shells, from
 * one list call. A list shows no output, so each handle's `output` is empty
 * and its `next` is the output's size; the shell's read position stays where
 * it was, so `.refresh()` shows what is new since the last look.
 */
export const listShells = async (call: CallShell): Promise<ReadonlyArray<ListedShellHandle>> => {
  const result = await call({ action: "list" })
  const shells = record(result) ? result.shells : undefined
  if (!Array.isArray(shells)) throw new Error("The shell tool did not return a list of shells")
  return shells.map((entry: unknown) => {
    if (!isShellState(entry)) throw new Error("The shell tool listed a shell without its state")
    const { size, ...listed } = entry as ShellState & Omit<ListedShellHandle, keyof ShellHandle> & { readonly size: number }
    return makeShellHandle({ ...listed, output: "", next: size, truncated: false }, call)
  })
}

/** The fields a list gives of a shell beside a handle's own. */
const LISTED_ONLY = ["description", "command", "started", "background"] as const

/** What the shell tool answers for a shell this session no longer has (the fork's tool/plugin/shell.ts). */
export const noShellWords = (id: string, ids: ReadonlyArray<string>) => {
  if (ids.length === 0) return `No shell ${id} in this session. It has none.`
  return `No shell ${id} in this session. Its shells: ${ids.join(", ")}`
}

/** A restored shell handle, by its id: live again from the list, or gone with the shell tool's words. */
export type RestoredShell<H> = { readonly found: H } | { readonly gone: string }

const isLiveShell = <H>(value: H): value is H & ShellState => isShellState(value) && Predicate.hasProperty(value, "refresh") && Predicate.isFunction(value.refresh)

/**
 * The shell handles a kernel restore kept, from one `tools.shell.list()` answer (`listed`): each id the list names is
 * its live handle without the list's own fields (the restore gives it the data it kept), and each it does not is gone,
 * in the words a call on it would answer, so no call is made to learn it.
 */
export const restoredShells = <H extends object>(ids: ReadonlyArray<string>, listed: ReadonlyArray<H>): ReadonlyMap<string, RestoredShell<H>> => {
  const byId = new Map<string, H & ShellState>()
  for (const each of listed) if (isLiveShell(each)) byId.set(each.id, each)
  const known = [...byId.keys()]
  return new Map(
    ids.map((id): readonly [string, RestoredShell<H>] =>
      Option.match(Option.fromUndefinedOr(byId.get(id)), {
        onNone: () => [id, { gone: noShellWords(id, known) }],
        onSome: (handle) => {
          for (const field of LISTED_ONLY) Reflect.deleteProperty(handle, field)
          return [id, { found: handle }]
        },
      }),
    ),
  )
}
