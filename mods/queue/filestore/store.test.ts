// @reads all
// @reads-reason computed read at mods/queue/filestore/store.test.ts: expect(existsSync(join(dir, "..", "escape.json"))).toBe(false)
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { storeLaws } from "../laws.ts"
import { QueueStore } from "../service.ts"
import * as FileStore from "./store.ts"

/** A scratch directory for one test, removed after it. */
const scratch = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "queue-store-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
)

storeLaws(
  "filestore QueueStore",
  Effect.map(scratch, (dir) => {
    // The directory does not exist until the first write.
    const queues = join(dir, "queues")
    return {
      layer: FileStore.layer(queues),
      spoil: (sessionID) => Effect.sync(() => writeFileSync(FileStore.fileOf(queues, sessionID), "{ not json")),
    }
  }),
)

describe("filestore QueueStore", () => {
  test("keeps a session id inside its directory, and leaves no staged file behind", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* scratch
          const store = QueueStore.use((service) => service.write("../escape", { revision: 1, items: [] })).pipe(Effect.provide(FileStore.layer(dir)))
          yield* store
          expect(existsSync(join(dir, "..", "escape.json"))).toBe(false)
          expect(readdirSync(dir)).toEqual(["..%2Fescape.json"])
        }),
      ),
    ))

  it.scopedLive.layer(BunServices.layer)(
    "one reading rule: legacy inline ask reads when no side file exists; side file wins when both exist; corrupt side file fails QueueUnreadable until replaced; remove cleans both",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "queue-sidecar-" })
        const store = Context.get(yield* Layer.build(FileStore.layer(dir)), QueueStore)
        const sid = "ses_rule"
        const primary = FileStore.fileOf(dir, sid)
        const side = FileStore.asksFileOf(dir, sid)

        const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
        // Legacy file with inline ask and no sidecar: inline ask is read.
        yield* fs.writeFileString(
          primary,
          encodeJson({
            revision: 1,
            items: [
              { id: "a", text: "A", state: "needs-you", owner: "mine", ask: "q-legacy" },
              { id: "b", text: "B", state: "needs-you", owner: "mine", ask: "q-drop" },
            ],
          }),
        )
        const legacy = yield* store.read(sid)
        expect(legacy.items.map((item) => [item.id, Option.fromUndefinedOr(item.ask)])).toEqual([
          ["a", Option.some("q-legacy")],
          ["b", Option.some("q-drop")],
        ])

        // When both inline ask and sidecar exist, sidecar wins completely (inline ask is ignored).
        yield* fs.writeFileString(side, encodeJson({ a: "q-sidecar", ghost: "q-gone" }))
        const merged = yield* store.read(sid)
        expect(merged.items.map((item) => [item.id, Option.fromUndefinedOr(item.ask)])).toEqual([
          ["a", Option.some("q-sidecar")],
          ["b", Option.none()],
        ])
        // Dead entry `ghost` was pruned from the sidecar on read while live `a` stayed intact.
        expect(yield* fs.readFileString(side)).not.toContain("ghost")
        expect(yield* fs.readFileString(side)).toContain("q-sidecar")

        // Corrupt sidecar fails QueueUnreadable explicitly; next write replaces it cleanly.
        yield* fs.writeFileString(side, "{ not json")
        const failure = yield* Effect.flip(store.read(sid))
        expect(failure._tag).toBe("QueueUnreadable")
        expect(failure.message).toContain(side)

        yield* store.write(sid, { revision: 2, items: [{ id: "a", text: "A", state: "needs-you", owner: "mine", ask: "q2" }] })
        expect((yield* store.read(sid)).items.map((item) => [item.id, item.ask])).toEqual([["a", "q2"]])
        // Primary file carries no inline ask.
        expect(yield* fs.readFileString(primary)).not.toContain('"ask"')

        // Moving the item to a non-ask-carrying state prunes the sidecar on write.
        yield* store.write(sid, { revision: 3, items: [{ id: "a", text: "A", state: "done", owner: "mine", ask: "q2", doneAt: 1 }] })
        expect(yield* fs.exists(side)).toBe(false)
        expect((yield* store.read(sid)).items.map((item) => [item.id, Option.fromUndefinedOr(item.ask)])).toEqual([["a", Option.none()]])

        // Remove cleans both primary and sidecar files.
        yield* store.remove(sid)
        expect(yield* fs.exists(primary)).toBe(false)
        expect(yield* fs.exists(side)).toBe(false)
      }),
  )
})
