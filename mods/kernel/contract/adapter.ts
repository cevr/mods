// The conformance suite's view of a worker, whatever protocol it speaks: what
// the host can do to it and the events it can see, in order. Two adapters
// implement it: bun-frames.ts (today's boundary, ../frame.ts over fd 3 and 4)
// and line-json.ts (the line-JSON protocol proposed for the Luau worker, on
// stdin and stdout). The obligations (obligations.ts) speak only this.
import { Array as Arr, Data, Duration, Effect, Option, Ref, Schedule, type Schema, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type { SnapshotBinding } from "../frame.ts"

export type Json = Schema.Json

/** What the host observed, normalized across protocols. */
export type Event = Data.TaggedEnum<{
  /** The worker said it serves requests (bun-frames: `ready`). */
  Ready: {}
  /** A cell started (line-json: `started`). */
  Started: { readonly cell: string }
  /** The cell asked the host to run a tool. */
  Call: { readonly call: string; readonly name: string; readonly input: Json; readonly explicit: boolean }
  /** Cell output, in write order. */
  Output: { readonly text: string }
  /** The cell's output is complete (bun-frames: its marker; line-json: its `ended`). */
  OutputEnded: { readonly cell: string }
  /** The cell consumed a call's result (line-json: `settled`). */
  Settled: { readonly call: string }
  /** The cell waits on its calls alone (line-json: `yielded`). */
  Yielded: { readonly open: ReadonlyArray<string> }
  /** The cell ended: its output then its value (or error) as `display`. */
  Ended: { readonly cell: string; readonly ok: boolean; readonly display: string; readonly bindings: ReadonlyArray<string>; readonly attached: ReadonlyArray<string> }
  /** A snapshot's answer. */
  Stored: { readonly bindings: ReadonlyArray<SnapshotBinding>; readonly omitted: ReadonlyArray<string> }
  /** A restore's answer. */
  Restored: { readonly names: ReadonlyArray<string> }
  /** A cut was heard (bun-frames: `cutting`). */
  Cutting: { readonly cell: string }
  /** The cell as it stood at a cut. */
  CutAnswer: { readonly cell: string }
  /** A line the protocol does not allow, and why. */
  Bad: { readonly line: string; readonly reason: string }
  /** The process ended. */
  Exited: { readonly code: number }
}>
export const Event = Data.taggedEnum<Event>()

/** One line or chunk on the wire: host to worker, worker to host (frames), or the worker's raw stdout. */
export interface Wire {
  readonly way: "host" | "worker" | "stdout"
  readonly text: string
}

/** A part of the contract a protocol may lack. */
export type Capability = "ready" | "marker" | "snapshot" | "attach" | "held" | "cutHandshake" | "givenClock"

/** A reply's body: a value, a value still running as a handle, or a failure. */
export type Answer = Data.TaggedEnum<{
  Value: { readonly value: Json }
  Running: { readonly value: Json; readonly handle: string }
  Failure: { readonly message: string }
}>
export const Answer = Data.taggedEnum<Answer>()

/** One tool the cell may call. */
export interface Tool {
  readonly id: string
  readonly description: string
}

export class Missing extends Data.TaggedError("Missing")<{ readonly what: string }> {}

/** A started worker. */
export interface Worker {
  readonly pid: number
  readonly evaluate: (cell: string, source: string, tools: ReadonlyArray<Tool>) => Effect.Effect<void>
  readonly reply: (call: string, answer: Answer) => Effect.Effect<void>
  readonly cut: (cell: string, calls: ReadonlyArray<string>) => Effect.Effect<void>
  readonly snapshot: Effect.Effect<void>
  readonly restore: (bindings: ReadonlyArray<SnapshotBinding>) => Effect.Effect<void>
  /** Sends one recorded host line as it is (replay). */
  readonly sendLine: (line: string) => Effect.Effect<void>
  /** The host lets the worker go gracefully (bun-frames: closes fd 4; line-json: `close`). */
  readonly close: Effect.Effect<void>
  readonly kill: Effect.Effect<void>
  readonly events: Effect.Effect<ReadonlyArray<Event>>
  readonly wire: Effect.Effect<ReadonlyArray<Wire>>
  /** The first event not taken yet that `match` accepts, taken; fails past `ms`, on a bad line, or once the worker exited. */
  readonly take: <E extends Event>(match: (event: Event) => event is E, ms: number) => Effect.Effect<E, Missing>
}

/** How the suite starts a worker of one protocol. */
export interface Adapter {
  readonly protocol: string
  readonly capabilities: ReadonlySet<Capability>
  /** Starts the worker `argv` in `directory`; the scope kills it. `clock` and `seed` are given to a worker that takes them. */
  readonly start: (argv: ReadonlyArray<string>, directory: string, given: Given) => Effect.Effect<Worker, Missing, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>
}

/** What a host gives a worker so nothing a cell sees comes from outside the frames (obligation W21). */
export interface Given {
  readonly clock: number
  readonly seed: number
}

export const is =
  <T extends Event["_tag"]>(tag: T, where: (event: Extract<Event, { readonly _tag: T }>) => boolean = () => true) =>
  (event: Event): event is Extract<Event, { readonly _tag: T }> => {
    const tagged = Event.$is(tag)
    return tagged(event) && where(event)
  }

/** The record both adapters keep: every event and every wire line, in order, and which events were taken. */
export const makeLog = Effect.gen(function* () {
  const events = yield* Ref.make<ReadonlyArray<Event>>([])
  const wire = yield* Ref.make<ReadonlyArray<Wire>>([])
  const taken = yield* Ref.make<ReadonlySet<number>>(new Set())
  const push = (event: Event) => Ref.update(events, (all) => [...all, event])
  const line = (entry: Wire) => Ref.update(wire, (all) => [...all, entry])
  const find = <E extends Event>(match: (event: Event) => event is E) =>
    Effect.gen(function* () {
      const all = yield* Ref.get(events)
      const done = yield* Ref.get(taken)
      const index = all.findIndex((event, at) => !done.has(at) && match(event))
      const found = Option.fromNullishOr(all[index])
      if (Option.isSome(found) && match(found.value)) {
        yield* Ref.update(taken, (set) => new Set([...set, index]))
        return found.value
      }
      const bad = Arr.findFirst(all, is("Bad"))
      if (Option.isSome(bad)) return yield* new Missing({ what: `a bad line: ${bad.value.reason}` })
      if (all.some(is("Exited"))) return yield* new Missing({ what: "the worker exited" })
      return yield* new Missing({ what: "not yet" })
    })
  const take = <E extends Event>(match: (event: Event) => event is E, ms: number) =>
    find(match).pipe(
      Effect.retry({ while: (missing) => missing.what === "not yet", schedule: Schedule.spaced(Duration.millis(5)), times: Math.ceil(ms / 5) + 1 }),
      Effect.timeoutOption(Duration.millis(ms)),
      Effect.flatMap(Option.match({ onNone: () => Effect.fail(new Missing({ what: `the awaited event within ${ms} ms` })), onSome: Effect.succeed })),
    )
  return { events: Ref.get(events), wire: Ref.get(wire), push, line, take }
})
