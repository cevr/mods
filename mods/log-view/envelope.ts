// Per-session monotonic sequence allocation and call-id idempotence for LV-2
// dual-write emitters (plan §7.2, T6).
//
// Coordinates per-session `seq` across plugins via the `LOG_SEQ` RPC when a
// host registers it (cmd/orchestrate), falling back to a local `Ref` when
// running standalone or on a minimal test host. Zero module-level mutable state.
import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Clock, DateTime, Effect, Option, Predicate, Ref, Schema, type Scope } from "effect"

export const LOG_SEQ = {
  id: "dotfiles-opencode.log-seq",
  methods: {
    next: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {
        type: "object",
        properties: { seq: { type: "number" } },
        required: ["seq"],
      },
    },
  },
  events: {},
} as const

const SeqInput = Schema.Struct({ sessionID: Schema.String })
const SeqReply = Schema.Struct({ seq: Schema.Number })
const decodeSeqInput = Schema.decodeUnknownOption(SeqInput)
const decodeSeqReply = Schema.decodeUnknownOption(SeqReply)

const MAX_CLAIMED_CALLS = 10_000

const bumpMap = (current: ReadonlyMap<string, number>, sessionID: string): readonly [number, ReadonlyMap<string, number>] => {
  const prev = Option.getOrElse(Option.fromUndefinedOr(current.get(sessionID)), () => 0)
  const next = prev + 1
  const updated = new Map(current)
  updated.set(sessionID, next)
  return [next, updated] as const
}

/** Shared per-session sequencer for one plugin instance. */
export interface LogSequencer {
  /** Allocates the next strictly increasing sequence integer for `sessionID`. */
  readonly next: (sessionID: string) => Effect.Effect<number>
  /** Registers this plugin instance as the `LOG_SEQ` RPC provider on `ctx`. */
  readonly register: Effect.Effect<void, never, Scope.Scope>
}

/** Creates a per-session sequencer backed by `LOG_SEQ` RPC with a local `Ref` fallback. */
export const makeSequencer = Effect.fn("LogEnvelope.makeSequencer")(function* (ctx: Plugin.Context) {
  const local = yield* Ref.make<ReadonlyMap<string, number>>(new Map())

  const nextLocal = (sessionID: string): Effect.Effect<number> =>
    Ref.modify(local, (current) => bumpMap(current, sessionID))

  const next = Effect.fn("LogEnvelope.next")(function* (sessionID: string): Effect.fn.Return<number> {
    if (!Predicate.isFunction(ctx.rpc)) return yield* nextLocal(sessionID)
    const client = ctx.rpc(LOG_SEQ)
    if (!Predicate.isFunction(client.next)) return yield* nextLocal(sessionID)
    const remote = yield* Effect.suspend(() => client.next({ sessionID })).pipe(
      Effect.map(decodeSeqReply),
      Effect.catch(() => Effect.succeed(Option.none())),
    )
    if (Option.isSome(remote)) return remote.value.seq
    return yield* nextLocal(sessionID)
  })

  const register: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    const registrar = Option.fromUndefinedOr(ctx.rpc?.register)
    if (Option.isNone(registrar)) return
    yield* registrar.value(LOG_SEQ, {
      next: (raw) =>
        Option.match(decodeSeqInput(raw), {
          onNone: () => Effect.succeed({ seq: 1 }),
          onSome: ({ sessionID }) => Effect.map(nextLocal(sessionID), (seq) => ({ seq })),
        }),
    }).pipe(Effect.ignore)
  })

  return { next, register } satisfies LogSequencer
})

/** Bounded in-memory tracker ensuring a retried tool call (same callID) emits once. */
export interface CallTracker {
  /** Returns `true` if `key` has not been claimed before (and records it); `false` on retry. */
  readonly claim: (key: string) => Effect.Effect<boolean>
}

interface ClaimState {
  readonly set: ReadonlySet<string>
  readonly order: ReadonlyArray<string>
}

const claimInState = (state: ClaimState, key: string): readonly [boolean, ClaimState] => {
  if (state.set.has(key)) return [false, state] as const
  const nextSet = new Set(state.set)
  nextSet.add(key)
  const nextOrder = [...state.order, key]
  if (nextOrder.length > MAX_CLAIMED_CALLS) {
    const oldest = Arr.head(nextOrder)
    if (Option.isSome(oldest)) nextSet.delete(oldest.value)
    return [true, { set: nextSet, order: nextOrder.slice(1) }] as const
  }
  return [true, { set: nextSet, order: nextOrder }] as const
}

/** Creates a bounded call-id deduplication tracker for one plugin instance. */
export const makeCallTracker = Effect.fn("LogEnvelope.makeCallTracker")(function* () {
  const ref = yield* Ref.make<ClaimState>({ set: new Set(), order: [] })
  const claim = (key: string): Effect.Effect<boolean> =>
    Ref.modify(ref, (state) => claimInState(state, key))
  return { claim } satisfies CallTracker
})

/** Builds the deduplication key for one tool call execution. */
export const callKey = (sessionID: string, messageID: string, callID: string, tool: string): string =>
  `${sessionID}\u0000${messageID}\u0000${callID}\u0000${tool}`

/** Formats the current Effect Clock timestamp as an ISO-8601 string. */
export const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => DateTime.formatIso(DateTime.makeUnsafe(ms)))

/** Formats an epoch millisecond timestamp as an ISO-8601 string. */
export const isoOf = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/** Metadata carrier attaching one or more `LogRecord` entries without widening. */
export type RecordMetadata<T extends Record<string, unknown>> = T & {
  readonly record?: Schema.Json
  readonly records?: ReadonlyArray<Schema.Json>
}

/** Attaches one or more `LogRecord` entries onto a tool/synthetic metadata object. */
export const withRecords = <T extends Record<string, unknown>>(
  base: T,
  records: ReadonlyArray<Schema.Json>,
): RecordMetadata<T> => {
  const first = Arr.head(records)
  if (Option.isNone(first)) return base
  if (records.length === 1) return { ...base, record: first.value }
  return { ...base, records: [...records] }
}
