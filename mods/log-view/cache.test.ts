// Tests for the cursor-backed CAS log-view cache (mods/log-view/cache.ts).
import { describe, expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import * as Shared from "../kernel/opencode/shared.ts"
import * as Cache from "./cache.ts"
import * as Fold from "./fold.ts"
import * as RecordMod from "./record.ts"

const Envelope = Schema.Struct({ rev: Schema.Number, value: Schema.Json })
const decodeEnvelope = Schema.decodeUnknownOption(Envelope)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const clone = (value: Schema.Json): Schema.Json => decodeJson(encodeJson(value))

const makeMemoryStore = (projectId: string) => {
  const entries = new Map<string, Schema.Json>()
  const storage: Shared.SharedStorage = {
    get: (key) => Effect.sync(() => Option.map(Option.fromUndefinedOr(entries.get(key)), clone)),
    setIf: (key, value, expectedRev) =>
      Effect.sync(() => {
        const currentRev = Option.flatMap(Option.fromUndefinedOr(entries.get(key)), (raw) =>
          Option.map(decodeEnvelope(raw), (env) => env.rev),
        )
        const matches = Option.match(expectedRev, {
          onNone: () => Option.isNone(currentRev),
          onSome: (want) =>
            Option.match(currentRev, {
              onNone: () => false,
              onSome: (have) => have === want,
            }),
        })
        if (!matches) return false
        entries.set(key, clone(value))
        return true
      }),
    scan: (prefix, limit) =>
      Effect.sync(() =>
        [...entries.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .slice(0, limit)
          .map(([key, value]): Shared.StorageRow => ({ key, value: clone(value) })),
      ),
    remove: (key) =>
      Effect.sync(() => {
        entries.delete(key)
      }),
  }
  return { entries, store: Shared.make(storage, projectId) }
}

describe("log-view CAS cache", () => {
  it.effect("advances incrementally via CAS, rejects stale writes, and rebuilds byte-identically after cache deletion", () =>
    Effect.gen(function* () {
      const { entries, store } = makeMemoryStore("proj-lv1")
      const rec1 = RecordMod.make({
        callId: "c1",
        who: { session: "ses_1" },
        what: { tool: "orchestrate", action: "lane" },
        input: { run: "run-1", unit: "unit-a" },
        result: { ok: true },
        when: "2026-12-06T23:00:01Z",
      })
      const rec2 = RecordMod.make({
        callId: "c2",
        who: { session: "ses_1" },
        what: { tool: "orchestrate", action: "start" },
        input: { run: "run-1", unit: "unit-a", role: "implementor", round: 1 },
        result: { ok: true },
        when: "2026-12-06T23:00:02Z",
      })

      expect(yield* Cache.read(store)).toEqual(Option.none())

      const first = yield* Cache.advance(store, [rec1], { ses_1: "msg_1" })
      expect(first.ok).toBe(true)
      expect(first.rev).toBe(1)

      const stale = yield* Cache.writeIf(store, first.snapshot, 0)
      expect(stale.ok).toBe(false)
      expect(stale.rev).toBe(1)

      const second = yield* Cache.advance(store, [rec2], { ses_1: "msg_2" })
      expect(second.ok).toBe(true)
      expect(second.rev).toBe(2)
      expect(entries.has("shared:proj-lv1:logview:cache")).toBe(true)

      const liveBytes = Fold.canonicalJson(second.snapshot.state)

      yield* Cache.invalidate(store)
      expect(yield* Cache.read(store)).toEqual(Option.none())

      const rebuilt = yield* Cache.rebuild(store, [rec1, rec2], { ses_1: "msg_2" })
      expect(rebuilt.ok).toBe(true)
      expect(Fold.canonicalJson(rebuilt.snapshot.state)).toBe(liveBytes)
    }),
  )

  it.effect("tombstones survive cache invalidation and are folded into cold rebuild", () =>
    Effect.gen(function* () {
      const { entries, store } = makeMemoryStore("proj-tomb")
      const archivedRec = RecordMod.make({
        callId: "c_orphan",
        who: { session: "ses_orphan" },
        what: { tool: "orchestrate", action: "lane" },
        input: { run: "run-t", unit: "unit-orphan" },
        result: { ok: true },
        when: "2026-12-06T23:01:00Z",
      })
      const liveRec = RecordMod.make({
        callId: "c_live",
        who: { session: "ses_live" },
        what: { tool: "orchestrate", action: "start" },
        input: { run: "run-t", unit: "unit-orphan", role: "implementor", round: 1 },
        result: { ok: true },
        when: "2026-12-06T23:02:00Z",
      })

      const tombWrite = yield* Cache.writeTombstone(store, {
        version: 1,
        sessionId: "ses_orphan",
        records: [archivedRec],
        archivedAt: "2026-12-06T23:01:30Z",
      })
      expect(tombWrite.ok).toBe(true)
      expect(entries.has("shared:proj-tomb:tombstone:ses_orphan")).toBe(true)

      yield* Cache.advance(store, [archivedRec, liveRec], { ses_live: "msg_10" })
      yield* Cache.invalidate(store)
      expect(entries.has("shared:proj-tomb:logview:cache")).toBe(false)
      expect(entries.has("shared:proj-tomb:tombstone:ses_orphan")).toBe(true)

      const rebuilt = yield* Cache.rebuild(store, [liveRec], { ses_live: "msg_10" })
      expect(rebuilt.ok).toBe(true)
      expect(Fold.canonicalJson(rebuilt.snapshot.state)).toBe(Fold.canonicalJson(Fold.fold([archivedRec, liveRec])))
    }),
  )

  it.effect("returns Option.none on schema version mismatch so caller triggers a clean rebuild", () =>
    Effect.gen(function* () {
      const { store } = makeMemoryStore("proj-ver")
      yield* store.setIf(Cache.CACHE_RUN, Cache.CACHE_KEY, { version: 99, cursors: {}, state: {} }, 0)
      expect(yield* Cache.read(store)).toEqual(Option.none())
    }),
  )
})
