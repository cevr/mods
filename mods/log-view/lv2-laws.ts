// Shared LV-2 contracts and simulated log-record collector (plan §7.2–7.4, row LV-2).
//
// Declares the expected `foldLogRecords` contract on `mods/log-view/fold.ts` and
// provides a non-invasive OpenCode plugin + `World` scanner that collects every
// `LogRecord` v1 emitted on tool `result.metadata.{record,records}` and on
// `synthetic` messages (both delivered and silent `resume: false` inbox items).
import { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, DateTime, Effect, Option, Predicate, Schema, type Scope } from "effect"
import type * as Rec from "../orchestrate/record.ts"
import type { Session as HostSession } from "../../sim/host.ts"
import type * as World from "../../sim/world.ts"
import * as Fold from "./fold.ts"
import * as RecordMod from "./record.ts"

/** Open question projection folded from `question.*` records. */
export interface Lv2QuestionRow {
  readonly id: string
  readonly question: string
  readonly assume: string
}

/** Per-session question sheet projection folded from `question.*` records (respecting `decider/owed.ts`). */
export interface Lv2QuestionSheet {
  readonly open: ReadonlyArray<Lv2QuestionRow>
  readonly answered: Readonly<Record<string, string>>
  readonly dismissed: ReadonlyArray<string>
  readonly withdrawn: ReadonlyArray<string>
}

/** Queue item projection folded from `queue.set` and `queue.answer` records. */
export interface Lv2QueueItem {
  readonly id: string
  readonly text: string
  readonly state: string
  readonly ask?: string
  readonly answer?: string
}

/** Per-session queue snapshot projection matching `QUEUE.get({ sessionID })`. */
export interface Lv2QueueSnapshot {
  readonly revision: number
  readonly items: ReadonlyArray<Lv2QueueItem>
}

/** Background job completion folded from `job.end` records. */
export interface Lv2JobEntry {
  readonly jobID: string
  readonly command: string
  readonly exit: number
  readonly status: string
}

/** Subagent lifecycle projection folded from `subagent.start` and `subagent.end` records. */
export interface Lv2SubagentEntry {
  readonly childID: string
  readonly agent?: string
  readonly status: string
}

/**
 * Expected LV-2 folded state produced by `mods/log-view/fold.ts` `foldLogRecords`
 * over `LogRecord` v1 entries (type-only declaration).
 */
export interface Lv2FoldState {
  readonly statusTables: ReadonlyArray<Fold.RunTable>
  readonly subagents: Readonly<Record<string, Lv2SubagentEntry>>
  readonly queues: Readonly<Record<string, Lv2QueueSnapshot>>
  readonly questions: Readonly<Record<string, Lv2QuestionSheet>>
  /** Keyed by `CommitmentEventsRecord.repo` (the repository checkout directory path). */
  readonly commitments: Readonly<Record<string, Rec.Snapshot>>
  readonly jobs: Readonly<Record<string, Lv2JobEntry>>
  readonly receipts: ReadonlyArray<typeof RecordMod.GateReceiptRecord.Type>
}

/**
 * Ordering and idempotence fields required on emitted `LogRecord` v1 entries (T6):
 * - `seq`: strictly increasing per-session integer breaking same-millisecond `at` ties;
 * - `callID` (or `id`): deterministic call/event token so retried tool calls yield one record.
 */
export const OrderedEnvelopeFields = Schema.Struct({
  v: Schema.Literal(1),
  t: Schema.String,
  seq: Schema.Number,
  at: Schema.String,
  id: Schema.optionalKey(Schema.String),
  callID: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
})
export type OrderedEnvelopeFields = typeof OrderedEnvelopeFields.Type

export const decodeOrderedEnvelope = Schema.decodeUnknownOption(OrderedEnvelopeFields)
export const decodeValidLogRecord = Schema.decodeUnknownOption(RecordMod.LogRecord)

export const EMPTY_LV2_STATE: Lv2FoldState = {
  statusTables: [],
  subagents: {},
  queues: {},
  questions: {},
  commitments: {},
  jobs: {},
  receipts: [],
}

type FoldLogRecordsFn = (records: ReadonlyArray<Schema.Json>) => Lv2FoldState

const FoldLogFnSchema = Schema.declare(
  (candidate): candidate is FoldLogRecordsFn => Predicate.isFunction(candidate),
)
const decodeFoldModule = Schema.decodeUnknownOption(
  Schema.Struct({ foldLogRecords: FoldLogFnSchema }),
)

/** Whether `mods/log-view/fold.ts` exports `foldLogRecords`. */
export const hasFoldLogRecords = (): boolean => Option.isSome(decodeFoldModule(Fold))

/**
 * Invokes `mods/log-view/fold.ts` `foldLogRecords` when implemented; returns
 * `EMPTY_LV2_STATE` today so red-by-design tests compile cleanly and reach their
 * real store-equivalence assertions.
 */
export const foldObserved = (records: ReadonlyArray<Schema.Json>): Lv2FoldState =>
  Option.match(decodeFoldModule(Fold), {
    onNone: () => EMPTY_LV2_STATE,
    onSome: (mod) => mod.foldLogRecords(records),
  })

const MetaCarrier = Schema.Struct({
  record: Schema.optionalKey(Schema.Json),
  records: Schema.optionalKey(Schema.Array(Schema.Json)),
})
const decodeMetaCarrier = Schema.decodeUnknownOption(MetaCarrier)

const SubagentSyntheticMeta = Schema.Struct({
  source: Schema.Literal("subagent"),
  childID: Schema.String,
  agent: Schema.String,
  state: Schema.String,
})
const decodeSubagentSynthetic = Schema.decodeUnknownOption(SubagentSyntheticMeta)
const asJsonOption = Schema.decodeUnknownOption(Schema.Json)

/** Extracts `record` and `records` entries attached to a tool result or synthetic message `metadata`. */
export const extractMetadataRecords = (metadata: Schema.Json): ReadonlyArray<Schema.Json> =>
  Option.match(decodeMetaCarrier(metadata), {
    onNone: () => [],
    onSome: (carrier) => [
      ...Option.toArray(Option.fromUndefinedOr(carrier.record)),
      ...Option.getOrElse(Option.fromUndefinedOr(carrier.records), (): ReadonlyArray<Schema.Json> => []),
    ],
  })

/** One captured tool-call emission from `tool.execute.after`. */
export interface CapturedToolRecords {
  readonly sessionID: string
  readonly messageID: string
  readonly callID: string
  readonly tool: string
  readonly records: ReadonlyArray<Schema.Json>
}

export interface LogCollector {
  readonly plugin: Plugin.Plugin<Scope.Scope>
  readonly toolEmissions: () => ReadonlyArray<CapturedToolRecords>
  /** Explicit `metadata.{record,records}` entries emitted by tools and synthetic messages across `world`. */
  readonly explicitRecordsIn: (world: World.World) => ReadonlyArray<Schema.Json>
  /** All log records across `world` (explicit records plus fork `subagent` completion envelopes). */
  readonly recordsIn: (world: World.World) => ReadonlyArray<Schema.Json>
}

const subagentEndFromMessage = (
  sessionID: string,
  msg: Extract<World.Message, { readonly type: "synthetic" }>,
): ReadonlyArray<Schema.Json> => {
  const metaJson = asJsonOption(msg.metadata)
  const sub = Option.flatMap(metaJson, decodeSubagentSynthetic)
  return Option.match(sub, {
    onNone: (): ReadonlyArray<Schema.Json> => [],
    onSome: (found): ReadonlyArray<Schema.Json> => [
      {
        v: 1,
        t: "subagent.end",
        childID: found.childID,
        parentID: sessionID,
        agent: found.agent,
        state: found.state,
        outcome: msg.text,
        at: DateTime.formatIso(DateTime.makeUnsafe(msg.created)),
      },
    ],
  })
}

const collectSessionSynthetics = (
  world: World.World,
  sessionID: string,
  session: HostSession,
  seen: Set<string>,
  includeSubagentFallback: boolean,
): ReadonlyArray<Schema.Json> => {
  const out: Array<Schema.Json> = []
  for (const msg of world.messages(sessionID)) {
    if (msg.type !== "synthetic" || seen.has(msg.id)) continue
    seen.add(msg.id)
    const explicit = Option.match(asJsonOption(msg.metadata), {
      onNone: (): ReadonlyArray<Schema.Json> => [],
      onSome: extractMetadataRecords,
    })
    out.push(...explicit)
    if (explicit.length === 0 && includeSubagentFallback) {
      out.push(...subagentEndFromMessage(sessionID, msg))
    }
  }
  for (const item of session.inbox) {
    if (item.type !== "synthetic" || seen.has(item.id)) continue
    seen.add(item.id)
    const explicit = Option.match(asJsonOption(item.metadata), {
      onNone: (): ReadonlyArray<Schema.Json> => [],
      onSome: extractMetadataRecords,
    })
    out.push(...explicit)
  }
  return out
}

const gatherFromWorld = (
  world: World.World,
  emissions: ReadonlyArray<CapturedToolRecords>,
  includeSubagentFallback: boolean,
): ReadonlyArray<Schema.Json> => {
  const out: Array<Schema.Json> = []
  for (const emission of emissions) {
    out.push(...emission.records)
  }
  const seen = new Set<string>()
  for (const [sessionID, session] of world.sessions.entries()) {
    out.push(...collectSessionSynthetics(world, sessionID, session, seen, includeSubagentFallback))
  }
  return Arr.fromIterable(out)
}

/**
 * Creates a `LogCollector` whose `plugin` hooks `tool.execute.after` to observe
 * tool `result.metadata.{record,records}` and whose `recordsIn(world)` also scans
 * every session's delivered and silent inbox `synthetic` messages.
 */
export const makeLogCollector = (): LogCollector => {
  const emissions: Array<CapturedToolRecords> = []

  const plugin = Plugin.define({
    id: "dotfiles-opencode.lv2-test-collector",
    effect: Effect.fn("Lv2TestCollector.plugin")(function* (ctx) {
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          if (event.status !== "completed") return
          const metaJson = Option.flatMap(Option.fromUndefinedOr(event.result.metadata), asJsonOption)
          const extracted = Option.match(metaJson, {
            onNone: (): ReadonlyArray<Schema.Json> => [],
            onSome: extractMetadataRecords,
          })
          if (extracted.length === 0) return
          emissions.push({
            sessionID: event.sessionID,
            messageID: event.messageID,
            callID: event.id,
            tool: event.tool,
            records: extracted,
          })
        }),
      )
    }),
  })

  return {
    plugin,
    toolEmissions: () => [...emissions],
    explicitRecordsIn: (world) => gatherFromWorld(world, emissions, false),
    recordsIn: (world) => gatherFromWorld(world, emissions, true),
  }
}
