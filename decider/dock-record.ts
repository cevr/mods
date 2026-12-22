// The dock record: the candidate batches a session's verifies built (each with the units it covers), kept on the
// session's metadata under `orchestrate`. The orchestrate plugin is its one writer (cmd/orchestrate/server.ts), after
// each verify; the dock reads a unit's verify stage from the root's (mods/prime/tui/live.tsx). The session holds it, not
// the messages a TUI happened to load, so a TUI opened at any time, or after a restart, reads what an open one does.
// A batch has no home in the host's ledger yet (schema 8 has no verify batch); it moves there with schema 9. A unit's
// land is the ledger's: the plugin's dock RPC (`DOCK`) answers the units as the ledger holds them, landed or not.
import { Array as Arr, Option, Schema } from "effect"

/** The metadata key the record is kept under. */
export const DOCK_RECORD_KEY = "orchestrate"
/** The most batches the record keeps, the newest. */
export const DOCK_RECORD_MAX = 100

/** A candidate batch a verify built, and the units it covers. */
export const RecordedBatch = Schema.Struct({ batch: Schema.String, units: Schema.Array(Schema.String) })
export type RecordedBatch = typeof RecordedBatch.Type
/** A workspace a land pushed, and when (epoch ms). */
export interface RecordedLand {
  readonly path: string
  readonly at: number
}

export const DockRecord = Schema.Struct({ batches: Schema.Array(RecordedBatch) })
export type DockRecord = typeof DockRecord.Type

const EMPTY: DockRecord = { batches: [] }
const Held = Schema.Struct({ [DOCK_RECORD_KEY]: DockRecord })
const decodeHeld = Schema.decodeUnknownOption(Held)
const Metadata = Schema.Record(Schema.String, Schema.Json)
const decodeMetadata = Schema.decodeUnknownOption(Metadata)

const HeldBy = Schema.Struct({ metadata: Held })
const decodeHeldBy = Schema.decodeUnknownOption(HeldBy)

/** The record a session (as the host gives it, its metadata on it) holds; empty when it holds none, or there is none. */
export const recordOf = (session: Option.Option<object>): DockRecord =>
  Option.getOrElse(Option.map(Option.flatMap(session, decodeHeldBy), (held) => held.metadata[DOCK_RECORD_KEY]), () => EMPTY)

/** The record a session's metadata holds; empty when it holds none (or another shape). */
export const recordIn = (metadata: Schema.Json): DockRecord =>
  Option.getOrElse(Option.map(decodeHeld(metadata), (held) => held[DOCK_RECORD_KEY]), () => EMPTY)

// ── The dock's units, from the host's ledger ──

/**
 * The orchestrate plugin's dock RPC: `units({ sessionID })` answers the units of the root's repository as the host's
 * ledger holds them (`DockUnits`), each with its run, lane, phase, round and status and, once landed, the head and
 * when, and the step of each of the root's children that has not ended, and of each one `children` names (at most
 * `ASK_MAX`), which a TUI that has not loaded its start cannot see; or, when the ledger does not answer, why
 * (`{ unavailable }`). The dock reads a unit landed from it.
 */
export const DOCK = {
  id: "dotfiles-opencode.orchestrate.dock",
  methods: {
    units: {
      input: { type: "object", properties: { sessionID: { type: "string" }, children: { type: "array", items: { type: "string" } } }, required: ["sessionID"] },
      output: { type: "object" },
    },
  },
  events: {},
} as const

/** The most children one ask names: a dock that shows more names the next ones once these are answered. */
export const ASK_MAX = 200
/** What a dock asks: the root, and the children it shows whose step it does not know. */
export const DockAsk = Schema.Struct({ sessionID: Schema.String, children: Schema.optionalKey(Schema.Array(Schema.String)) })
export type DockAsk = typeof DockAsk.Type

/** One unit as the dock reads it from the ledger. `landedAt` (epoch ms) is the latest the ledger says it was seen landed. */
export const DockUnit = Schema.Struct({
  unit: Schema.String,
  run: Schema.String,
  lane: Schema.optionalKey(Schema.String),
  phase: Schema.String,
  round: Schema.Number,
  status: Schema.String,
  head: Schema.optionalKey(Schema.String),
  landedAt: Schema.optionalKey(Schema.Number),
})
export type DockUnit = typeof DockUnit.Type

/** The step a child of the root runs, from the child's own row on the ledger. */
export const DockStep = Schema.Struct({ child: Schema.String, role: Schema.String, unit: Schema.String, round: Schema.Number })
export type DockStep = typeof DockStep.Type

/** The dock RPC's answer: the units and the children's steps (none from a server started before it told them), or why the ledger does not answer (`noProject`: the checkout is in no project it knows). */
export const DockUnits = Schema.Union([Schema.Struct({ units: Schema.Array(DockUnit), steps: Schema.optionalKey(Schema.Array(DockStep)) }), Schema.Struct({ unavailable: Schema.String, noProject: Schema.optionalKey(Schema.Boolean) })])
export type DockUnits = typeof DockUnits.Type
export const decodeDockUnits = Schema.decodeUnknownOption(DockUnits)

/** The dock's line for an answer that says the ledger does not answer: `ledger unavailable: <why>`, or `no project: <why>`. */
export const unavailableOf = (answer: DockUnits): Option.Option<string> =>
  Option.map(Option.liftPredicate(answer, (each): each is { readonly unavailable: string; readonly noProject?: boolean } => "unavailable" in each), (each) => {
    if (each.noProject === true) return `no project: ${each.unavailable}`
    return `ledger unavailable: ${each.unavailable}`
  })

/** The step each child runs, by its session. */
export const stepsOf = (answer: DockUnits): ReadonlyMap<string, DockStep> => {
  if ("unavailable" in answer) return new Map()
  return new Map(Option.getOrElse(Option.fromUndefinedOr(answer.steps), () => []).map((step) => [step.child, step]))
}

/** The workspaces the ledger's landed units name, and when: a unit's lane, else its name as a workspace's folder. */
export const landsOf = (answer: DockUnits): ReadonlyArray<RecordedLand> => {
  if ("unavailable" in answer) return []
  return answer.units.flatMap((unit) => Option.toArray(Option.map(Option.fromUndefinedOr(unit.landedAt), (at) => ({ path: Option.getOrElse(Option.fromUndefinedOr(unit.lane), () => unit.unit), at }))))
}

/** A change to the record: a verify's batch. */
export const DockChange = Schema.TaggedUnion({
  Verified: { batch: RecordedBatch },
})
export type DockChange = typeof DockChange.Type

/** The record with `change`, its newest `DOCK_RECORD_MAX` batches. */
export const recorded = (record: DockRecord, change: DockChange): DockRecord => ({ batches: Arr.takeRight([...record.batches, change.batch], DOCK_RECORD_MAX) })

/** A session's metadata with `change` recorded in its dock record; its other keys as they were. */
export const metadataWith = (metadata: Schema.Json, change: DockChange) => ({
  ...Option.getOrElse(decodeMetadata(metadata), (): Readonly<Record<string, Schema.Json>> => ({})),
  [DOCK_RECORD_KEY]: Schema.encodeSync(DockRecord)(recorded(recordIn(metadata), change)),
})
