/**
 * A tool call inside a cell as a live handle (kernel-never-stalls). `await tools.x(input)` gives the call's value when
 * it ends inside its hold, as it always did. Past the hold a cell that can outlive its turn (Bun) waits on, and its
 * turn ends (CELL-OUTLIVES-TURN.md); any other's call is kept running as a `call` handle, and the await throws
 * `StillRunning`, whose `handle` is this live handle. `tools.x(input).handle` is the handle at once,
 * with no hold. The call's end wakes the session; a later cell reads its value with `refresh()` or stops it.
 *
 * A handle's data (`{ id, tool, state, value?, error?, runtimeMs }`) is its own enumerable fields, so it prints,
 * serializes and survives a kernel restart as data; its methods are not enumerable, so a restart drops them, and none
 * is `then`, so awaiting one gives the handle itself. Each method calls `tools.handles.<action>` with the handle's id, writes what it reads
 * into this one, and resolves to this one. A call that ended inside its hold is a handle born settled, with no id:
 * its methods make no call.
 *
 * It runs in the worker.
 *
 * @module
 */
import { Clock, Effect, Option, Predicate, Schema, Struct } from "effect"
import type { Json } from "../frame.ts"
import { isRoutine } from "../routine.ts"
import { waitMs, type WaitLimit } from "./shell-handle.ts"

/** Where a call stands: running, its value (`done`), its failure, stopped by `stop()`, refused by the owner, or lost with its server. */
export type CallState = "running" | "done" | "failed" | "stopped" | "declined" | "lost"

/** A call handle's data. */
export interface CallHandleData {
  /** The registry's handle id; "" for a call that ended inside its hold. */
  readonly id: string
  readonly tool: string
  readonly state: CallState
  readonly value?: Json
  readonly error?: string
  readonly runtimeMs: number
  /** A running cell's: the top-level line it stands at, its last one, and the tool it waits on. */
  readonly line?: number
  readonly lines?: number
  readonly call?: string
}

/** Calls a `tools.handles` action and resolves to its result. */
export type CallHandles = (action: "wait" | "get" | "cancel" | "list", input: Json) => Promise<Json>

/** The host's reply for a call still running past its hold: the handle it is kept as, and what it answered then. */
export class HeldReply extends Error {
  constructor(
    readonly id: string,
    readonly value: Json,
  ) {
    super(`still running as ${id}`)
    this.name = "HeldReply"
  }
}

/** The registry's reading of a handle, as `tools.handles.get` gives it. */
const Reading = Schema.Union([
  Schema.Struct({ state: Schema.Literal("open") }),
  Schema.Struct({ state: Schema.Literal("cancelled") }),
  Schema.Struct({ state: Schema.Literal("settled"), disposition: Schema.Literals(["succeeded", "failed", "lost", "declined"]), value: Schema.Json }),
])
const decodeReading = Schema.decodeUnknownOption(Reading)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeRuntime = Schema.decodeUnknownOption(Schema.Struct({ runtimeMs: Schema.Finite }))

/** A value as words: a string as itself, anything else as its JSON. */
const textOf = (value: Json): string => {
  if (Predicate.isString(value)) return value
  return encodeJson(value)
}

/** The fields a reading sets: where the call stands, and its value or failure once it ended. */
const fieldsOf = (reading: Json): { readonly state?: CallState; readonly value?: Json; readonly error?: string } =>
  Option.match(decodeReading(reading), {
    onNone: () => ({}),
    onSome: (read) => {
      if (read.state === "open") return { state: "running" }
      if (read.state === "cancelled") return { state: "stopped" }
      if (read.disposition === "succeeded") return { state: "done", value: read.value }
      if (read.disposition === "lost") return { state: "lost" }
      if (read.disposition === "declined") return { state: "declined", error: textOf(read.value) }
      return { state: "failed", error: textOf(read.value) }
    },
  })

/** The running time a held reply names (`{ runtimeMs }`), else 0. */
export const runtimeOf = (value: Json): number => Option.getOrElse(Option.map(decodeRuntime(value), (read) => read.runtimeMs), () => 0)

const now = () => Effect.runSync(Clock.currentTimeMillis)

/** A live call handle: the data, updated in place by each method. */
export interface CallHandle extends CallHandleData {
  /** Waits up to `ms` (or `{ ms | timeout | timeoutMs }`) for the call's end (never past the cell's bound), then reads it. */
  wait(ms?: WaitLimit): Promise<CallHandle>
  /** Reads where the call stands now. */
  refresh(): Promise<CallHandle>
  /** Stops the call's work; no letter follows. */
  stop(): Promise<CallHandle>
}

/** A handle's fields, as its methods write them. */
type Fields = { -readonly [K in keyof CallHandleData]: CallHandleData[K] }

/** A live handle over `data`: its fields its own, its methods hidden (not enumerable), each acting through `handles` and resolving to it. */
export const liveCall = (data: CallHandleData, handles: CallHandles): CallHandle => {
  const since = now() - data.runtimeMs
  const settled = () => Effect.runPromise(Effect.succeed(live))
  const act = (action: "wait" | "get" | "cancel", input: Json): Promise<CallHandle> => {
    if (live.id === "") return settled()
    return handles(action, input).then((reading) => {
      if (live.state === "running") live.runtimeMs = now() - since
      const read = fieldsOf(reading)
      for (const state of Option.toArray(Option.fromUndefinedOr(read.state))) live.state = state
      for (const value of Option.toArray(Option.fromUndefinedOr(read.value))) live.value = value
      for (const error of Option.toArray(Option.fromUndefinedOr(read.error))) live.error = error
      return live
    })
  }
  const refresh = () => act("get", { id: live.id })
  const methods: Pick<CallHandle, "wait" | "refresh" | "stop"> = {
    wait: (limit) => act("wait", Option.match(waitMs(limit), { onNone: () => ({ id: live.id }), onSome: (most) => ({ id: live.id, ms: most }) })),
    refresh,
    stop: () => {
      if (live.state !== "running") return settled()
      return act("cancel", { id: live.id }).then(refresh)
    },
  }
  const live: Fields & typeof methods = Object.create(Object.prototype, {
    ...Object.getOwnPropertyDescriptors({ ...data }),
    wait: { value: methods.wait, enumerable: false },
    refresh: { value: methods.refresh, enumerable: false },
    stop: { value: methods.stop, enumerable: false },
  })
  return live
}

/** What the end of a kept call of `tool` does for the session. */
const endOf = (tool: string) => {
  if (isRoutine(tool)) return "its failure wakes this session; its success comes with the next request, unless a cell waits for it with .handle.wait()"
  return "its end wakes this session"
}

/** What an await of a call still running past its hold throws: its live handle, which the cell can keep, read or stop. */
export class StillRunning extends Error {
  constructor(readonly handle: CallHandle) {
    super(`${handle.tool} → ${handle.id}: still running after the hold; it runs on and ${endOf(handle.tool)}. Read it later with .handle.refresh(), or stop it with .handle.stop()`)
    this.name = "StillRunning"
  }
}

/** An await of a call that ended without a value: failed, stopped, refused or lost. */
export class CallEnded extends Error {
  constructor(handle: CallHandle) {
    super(`${handle.tool} → ${handle.id}: ${handle.state}${Option.match(Option.fromUndefinedOr(handle.error), { onNone: () => "", onSome: (error) => `: ${error}` })}`)
    this.name = "CallEnded"
  }
}

/** A call that ended inside its hold, as a handle born settled. */
export const settledCall = (tool: string, outcome: { readonly value: Json } | { readonly error: string }, handles: CallHandles): CallHandle => {
  if ("value" in outcome) return liveCall({ id: "", tool, state: "done", value: outcome.value, runtimeMs: 0 }, handles)
  return liveCall({ id: "", tool, state: "failed", error: outcome.error, runtimeMs: 0 }, handles)
}

/** What an await of a handle gives: its value when done, else it fails (`StillRunning` while it runs). */
export const valueOf = (handle: CallHandle): Promise<Json> => {
  if (handle.state === "done")
    return Option.match(Option.fromUndefinedOr(handle.value), { onNone: () => Effect.runPromise(Effect.fail(new CallEnded(handle))), onSome: (value) => Effect.runPromise(Effect.succeed(value)) })
  if (handle.state === "running") return Effect.runPromise(Effect.fail(new StillRunning(handle)))
  return Effect.runPromise(Effect.fail(new CallEnded(handle)))
}

/** What `tools.handles.handle(id)` throws for an id that names no handle of the session. */
export class NoHandle extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TypeError"
  }
}

/** The registry's list, as `tools.handles.list` answers it: each handle's id, kind, tool and start. */
const Listed = Schema.Struct({
  handles: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.optionalKey(Schema.String), tool: Schema.optionalKey(Schema.String), startedAt: Schema.optionalKey(Schema.Finite), line: Schema.optionalKey(Schema.Finite), lines: Schema.optionalKey(Schema.Finite), call: Schema.optionalKey(Schema.String) })),
})
const decodeListed = Schema.decodeUnknownOption(Listed)
type ListedCall = (typeof Listed.Type)["handles"][number]

/** A live handle of a listed one, read now: its tool, else its kind, else "call". */
const readListed = (entry: ListedCall, handles: CallHandles): Promise<CallHandle> => {
  const startedAt = Option.fromUndefinedOr(entry.startedAt)
  const runtimeMs = Option.getOrElse(Option.map(startedAt, (at) => now() - at), () => 0)
  const tool = Option.getOrElse(Option.orElse(Option.fromUndefinedOr(entry.tool), () => Option.fromUndefinedOr(entry.kind)), () => "call")
  return liveCall({ id: entry.id, tool, state: "running", runtimeMs, ...Struct.pick(entry, ["line", "lines", "call"]) }, handles).refresh()
}

/** The handles the registry lists for the session, as it lists them. */
const listed = (handles: CallHandles): Promise<ReadonlyArray<ListedCall>> =>
  handles("list", {}).then((answer) => Option.match(decodeListed(answer), { onNone: () => [], onSome: (read) => read.handles }))

/** `tools.handles.list()`'s calls: a live handle for each the registry lists, each read now. */
export const listCalls = (handles: CallHandles): Promise<ReadonlyArray<CallHandle>> =>
  listed(handles).then((entries) => Effect.runPromise(Effect.forEach(entries, (entry) => Effect.promise(() => readListed(entry, handles)))))

/** `tools.handles.handle(id)` of a call: its live handle again, read now; an id the registry does not list throws. */
export const callHandleOf = (id: string, handles: CallHandles): Promise<CallHandle> =>
  listed(handles).then((entries) =>
    Option.match(Option.fromUndefinedOr(entries.find((entry) => entry.id === id)), {
      onNone: () => Effect.runPromise(Effect.fail(new NoHandle(`tools.handles.handle: no handle ${id} in this session; tools.handles.list() lists them`))),
      onSome: (entry) => readListed(entry, handles),
    }),
  )
