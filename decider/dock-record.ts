// The dock record: the candidate batches a session's verifies built (each with the units it covers) and the workspaces
// its lands pushed, kept on the session's metadata under `orchestrate`. The orchestrate plugin is its one writer
// (cmd/orchestrate/server.ts), after each verify and each land (its own, or the work tool's), a cut one too; the dock
// reads a unit's verify and landed stages from the root's (mods/prime/tui/live.tsx). The session holds it, not the
// messages a TUI happened to load, so a TUI opened at any time, or after a restart, reads what an open one does.
import { Array as Arr, Option, Schema } from "effect"

/** The metadata key the record is kept under. */
export const DOCK_RECORD_KEY = "orchestrate"
/** The most batches and lands the record keeps, each the newest. */
export const DOCK_RECORD_MAX = 100

/** A candidate batch a verify built, and the units it covers. */
export const RecordedBatch = Schema.Struct({ batch: Schema.String, units: Schema.Array(Schema.String) })
export type RecordedBatch = typeof RecordedBatch.Type
/** A workspace a land pushed, and when (epoch ms). */
export const RecordedLand = Schema.Struct({ path: Schema.String, at: Schema.Number })
export type RecordedLand = typeof RecordedLand.Type

export const DockRecord = Schema.Struct({ batches: Schema.Array(RecordedBatch), lands: Schema.Array(RecordedLand) })
export type DockRecord = typeof DockRecord.Type

const EMPTY: DockRecord = { batches: [], lands: [] }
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

/** A change to the record: a verify's batch, or a land's workspaces. */
export const DockChange = Schema.TaggedUnion({
  Verified: { batch: RecordedBatch },
  Landed: { lands: Schema.Array(RecordedLand) },
})
export type DockChange = typeof DockChange.Type

/** The record with `change`, each list its newest `DOCK_RECORD_MAX`. */
export const recorded = (record: DockRecord, change: DockChange): DockRecord => {
  const newest = <A>(items: ReadonlyArray<A>) => Arr.takeRight(items, DOCK_RECORD_MAX)
  if (change._tag === "Verified") return { batches: newest([...record.batches, change.batch]), lands: record.lands }
  return { batches: record.batches, lands: newest([...record.lands, ...change.lands]) }
}

/** A session's metadata with `change` recorded in its dock record; its other keys as they were. */
export const metadataWith = (metadata: Schema.Json, change: DockChange) => ({
  ...Option.getOrElse(decodeMetadata(metadata), (): Readonly<Record<string, Schema.Json>> => ({})),
  [DOCK_RECORD_KEY]: Schema.encodeSync(DockRecord)(recorded(recordIn(metadata), change)),
})
