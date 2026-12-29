// Entries, notices, batches and the registry's handles held in memory, and ids whose
// stored entry no longer reads. The model's tests and the plugin's seam test use it.
import { Effect, HashMap, Layer, Option } from "effect"
import { dropped, type Handle, handleIn, initial, put, type State } from "../handle.ts"
import { type ServerRecord, WakeStore } from "../service.ts"
import type { Batch, Entry, Notice } from "../wake.ts"

export interface MemoryWakes {
  readonly entries: Map<string, Entry>
  readonly notices: Map<string, Notice>
  /** Ids stored in a shape that no longer reads. */
  readonly broken: Set<string>
  /** The registry's handles by id. A world kept before the registry has none, and gets its own map at its first layer. */
  readonly handles?: Map<string, Handle>
  /** The last epoch of each `<server>/<location>`; a world kept before the registry has none, as `handles`. */
  readonly epochs?: Map<string, number>
  /** What each server said of itself, by its id; a world kept before that has none, as `handles`. */
  readonly servers?: Map<string, ServerRecord>
  /** The batches kept until settled, by delivery; a world kept before batches has none, as `handles`. */
  readonly batches?: Map<string, Batch>
}

export const empty = (): MemoryWakes => ({ entries: new Map(), notices: new Map(), broken: new Set(), handles: new Map(), epochs: new Map(), servers: new Map(), batches: new Map() })

/** `state` caught up with `handles`, which a test may also have written to directly: only the handles that differ are looked at. */
const caughtUp = (state: State, handles: ReadonlyMap<string, Handle>): State => {
  const kept = [...HashMap.keys(state.handles)].filter((id) => !handles.has(id)).reduce(dropped, state)
  return [...handles.values()].filter((handle) => !Option.exists(handleIn(kept, handle.id), (each) => each === handle)).reduce(put, kept)
}

export const layer = (memory: MemoryWakes) => {
  const handles = memory.handles ?? new Map<string, Handle>()
  const epochs = memory.epochs ?? new Map<string, number>()
  const servers = memory.servers ?? new Map<string, ServerRecord>()
  const batches = memory.batches ?? new Map<string, Batch>()
  let state = initial
  return Layer.succeed(WakeStore, {
    entries: Effect.sync(() => [...memory.entries.values()]),
    ids: Effect.sync(() => [...new Set([...memory.entries.keys(), ...memory.broken])]),
    read: (id) => Effect.sync(() => memory.entries.get(id)),
    write: (entry) =>
      Effect.sync(() => {
        memory.broken.delete(entry.id)
        memory.entries.set(entry.id, entry)
      }),
    remove: (id) =>
      Effect.sync(() => {
        memory.broken.delete(id)
        memory.entries.delete(id)
      }),
    notices: Effect.sync(() => [...memory.notices.values()]),
    writeNotice: (notice) => Effect.sync(() => void memory.notices.set(notice.delivery, notice)),
    removeNotice: (delivery) => Effect.sync(() => void memory.notices.delete(delivery)),
    handles: Effect.sync(() => [...handles.values()]),
    held: Effect.sync(() => (state = caughtUp(state, handles))),
    writeHandle: (handle) => Effect.sync(() => void handles.set(handle.id, handle)),
    removeHandle: (id) => Effect.sync(() => void handles.delete(id)),
    nextEpoch: (server, location) =>
      Effect.sync(() => {
        const key = `${server}/${location}`
        const next = (epochs.get(key) ?? 0) + 1
        epochs.set(key, next)
        return next
      }),
    server: (id) => Effect.sync(() => Option.fromUndefinedOr(servers.get(id))),
    writeServer: (id, record) => Effect.sync(() => void servers.set(id, record)),
    batches: Effect.sync(() => [...batches.values()]),
    writeBatch: (batch) => Effect.sync(() => void batches.set(batch.delivery, batch)),
    removeBatch: (delivery) => Effect.sync(() => void batches.delete(delivery)),
  })
}
