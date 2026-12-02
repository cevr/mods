// The spool on real files (the host's FileSystem and Path, as the plugin host
// gives them): where it lives, what staging writes and with which modes, one
// plan path per series across rounds, and what a result read finds: nothing, a
// result, or something that is no result file (a directory, a link, too many
// bytes). A torn `.partial` beside the path is not a result.
import { expect } from "bun:test"
import { ConfigProvider, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import * as Seed from "../../../sim/seed.ts"
import { RESULT_MAX_BYTES } from "../result.ts"
import { Generation, ReviewId } from "../review.ts"
import { ResultFile, Spool } from "../service.ts"
import { Launch, layerAt, layout, root } from "./spool.ts"

const ID = ReviewId.make("lr_0123456789abcdef01230123456789abcdef0123")
const NEXT = ReviewId.make("lr_1123456789abcdef01231123456789abcdef0123")
const GEN = Generation.make("g0123456789abcdef0123456789abcdef00000000")
const DIGEST = "0".repeat(64)
const encoder = new TextEncoder()

/** A body over a fresh spool in a scratch directory, removed after. */
const inSpool = <A, E>(body: (dir: string, spool: Spool["Service"]) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-spool-" })
      const spool = `${dir}/state/opencode/leaf-review`
      const services = yield* Layer.build(layerAt(spool))
      return yield* body(spool, Context.get(services, Spool))
    }),
  ).pipe(Effect.provide(hostServices))

const stagePlan = (spool: Spool["Service"], id: ReviewId, text: string) => spool.stage({ id, series: ID, kind: "plan", bytes: encoder.encode(text), title: "notes.md", binary: "/opt/leaf", expiresAt: 42, generation: GEN, digest: DIGEST })

Seed.simulationTest(
  "the root is $XDG_STATE_HOME/opencode/leaf-review, else ~/.local/state/opencode/leaf-review",
  Effect.gen(function* () {
    const at = (env: Record<string, string>) => root.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))))
    expect(yield* at({ HOME: "/home/u", XDG_STATE_HOME: "/state" })).toBe("/state/opencode/leaf-review")
    expect(yield* at({ HOME: "/home/u" })).toBe("/home/u/.local/state/opencode/leaf-review")
    expect(yield* at({ HOME: "/home/u", XDG_STATE_HOME: "relative" })).toBe("/home/u/.local/state/opencode/leaf-review")
  }).pipe(Effect.provide(hostServices)),
)

Seed.simulationTest(
  "staging writes the plan under its series and the launch descriptor last, private to this user",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      expect(yield* spool.staged(ID)).toBe(false)
      yield* stagePlan(spool, ID, "# Plan\n")
      const files = layout(path, dir, ID, ID, GEN)
      expect(yield* fs.readFileString(files.plan)).toBe("# Plan\n")
      expect(yield* spool.staged(ID)).toBe(true)
      const launch = Schema.decodeUnknownSync(Schema.fromJsonString(Launch))(yield* fs.readFileString(files.launch))
      expect(launch).toEqual({ v: 2, id: ID, generation: GEN, digest: DIGEST, series: ID, kind: "plan", binary: "/opt/leaf", title: "notes.md", expiresAt: 42 })
      for (const each of [dir, files.review, files.staging, files.seriesDir, files.data]) expect(((yield* fs.stat(each)).mode & 0o777).toString(8)).toBe("700")
      for (const each of [files.plan, files.launch]) expect(((yield* fs.stat(each)).mode & 0o777).toString(8)).toBe("600")
      // The next round of the series replaces the same path's bytes; its own review folder holds its descriptor.
      yield* stagePlan(spool, NEXT, "# Plan, revised\n")
      expect(yield* fs.readFileString(layout(path, dir, NEXT, ID, GEN).plan)).toBe("# Plan, revised\n")
      expect(yield* spool.staged(NEXT)).toBe(true)
      expect((yield* fs.readDirectory(files.seriesDir)).filter((name) => name.endsWith(".partial"))).toEqual([])
    }),
  ),
)

Seed.simulationTest(
  "a diff stages its patch in the review's own folder",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* spool.stage({ id: ID, series: ID, kind: "changes", bytes: encoder.encode("diff --git a/x b/x\n"), title: "changes", binary: "/opt/leaf", expiresAt: 42, generation: GEN, digest: DIGEST })
      expect(yield* fs.readFileString(layout(path, dir, ID, ID, GEN).patch)).toBe("diff --git a/x b/x\n")
      expect(yield* fs.exists(layout(path, dir, ID, ID, GEN).plan)).toBe(false)
    }),
  ),
)

Seed.simulationTest(
  "a result read finds nothing, a result, or something that is no result file",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* stagePlan(spool, ID, "# Plan\n")
      const files = layout(path, dir, ID, ID, GEN)
      expect((yield* spool.result(ID, GEN))._tag).toBe("Absent")
      yield* fs.writeFileString(`${files.outcome}.partial`, '{"outcome":"clo')
      expect((yield* spool.result(ID, GEN))._tag).toBe("Absent")
      yield* fs.writeFileString(files.outcome, '{"outcome":"closed"}')
      expect(yield* spool.result(ID, GEN)).toEqual(ResultFile.cases.Bytes.make({ bytes: encoder.encode('{"outcome":"closed"}') }))
      yield* fs.remove(files.outcome)
      yield* fs.makeDirectory(files.outcome)
      expect((yield* spool.result(ID, GEN))._tag).toBe("Refused")
      yield* fs.remove(files.outcome, { recursive: true })
      yield* fs.symlink(files.plan, files.outcome)
      expect((yield* spool.result(ID, GEN))._tag).toBe("Refused")
      yield* fs.remove(files.outcome)
      yield* fs.writeFile(files.outcome, new Uint8Array(RESULT_MAX_BYTES + 1))
      expect((yield* spool.result(ID, GEN))._tag).toBe("Refused")
    }),
  ),
)

Seed.simulationTest(
  "the launcher's end reads as its code; a malformed one is still an end",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* stagePlan(spool, ID, "# Plan\n")
      const files = layout(path, dir, ID, ID, GEN)
      expect(yield* spool.ended(ID, GEN)).toEqual(Option.none())
      yield* fs.writeFileString(files.exit, '{"v":1,"code":1,"at":7}')
      expect(yield* spool.ended(ID, GEN)).toEqual(Option.some({ code: 1, at: 7 }))
      yield* fs.writeFileString(files.exit, "garbage")
      expect(yield* spool.ended(ID, GEN)).toEqual(Option.some({ code: -1, at: 0 }))
    }),
  ),
)

Seed.simulationTest(
  "discarding removes a review's folder, and with its series the plan and Leaf's data; nothing there is no failure",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* stagePlan(spool, ID, "# Plan\n")
      yield* stagePlan(spool, NEXT, "# Plan, revised\n")
      yield* spool.discard(ID, Option.none())
      expect(yield* fs.exists(layout(path, dir, ID, ID, GEN).review)).toBe(false)
      expect(yield* spool.staged(NEXT)).toBe(true)
      expect(yield* fs.exists(layout(path, dir, NEXT, ID, GEN).plan)).toBe(true)
      yield* spool.discard(NEXT, Option.some(ID))
      const files = layout(path, dir, NEXT, ID, GEN)
      expect([yield* fs.exists(files.review), yield* fs.exists(files.seriesDir), yield* fs.exists(files.data)]).toEqual([false, false, false])
      yield* spool.discard(NEXT, Option.some(ID))
    }),
  ),
)

// The round-3 verifier's spool-lifecycle probe, repointed: a reviewer still open on the first staging remembers the
// absolute result path it was given; the review is discarded and staged again with other bytes; the old reviewer then
// finishes normally, even into a folder made again for it. Its verdict is in the old generation's folder, which no read
// of the new staging looks at.
Seed.simulationTest(
  "verifier r3 spool-lifecycle: an old reviewer finishing after discard and restage never reaches the new staging",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const NEW = Generation.make("gfedcba9876543210fedcba987654321000000000")
      const oldVerdict = '{"outcome":"sent","verdict":"approve","text":"old synthetic review"}'
      yield* stagePlan(spool, ID, "# Old synthetic plan\n")
      const oldDestination = layout(path, dir, ID, ID, GEN).outcome
      yield* spool.discard(ID, Option.some(ID))
      yield* spool.stage({ id: ID, series: ID, kind: "plan", bytes: encoder.encode("# Different synthetic plan\n"), title: "notes.md", binary: "/opt/leaf", expiresAt: 42, generation: NEW, digest: DIGEST })
      const initially = yield* spool.result(ID, NEW)
      yield* fs.makeDirectory(path.dirname(oldDestination), { recursive: true })
      yield* fs.writeFileString(`${oldDestination}.partial`, oldVerdict, { mode: 0o600 })
      yield* fs.rename(`${oldDestination}.partial`, oldDestination)
      expect({ before: initially._tag, lateFinish: (yield* spool.result(ID, NEW))._tag, snapshot: Option.map(yield* spool.snapshot(ID, ID, "plan"), (each) => each.generation) }).toEqual({
        before: "Absent",
        lateFinish: "Absent",
        snapshot: Option.some(NEW),
      })
    }),
  ),
)

Seed.simulationTest(
  "the snapshot is the descriptor's generation and digest with the bytes staged now; a hard-linked result is refused",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* stagePlan(spool, ID, "# Plan\n")
      const files = layout(path, dir, ID, ID, GEN)
      const seen = (yield* spool.snapshot(ID, ID, "plan")).pipe(Option.map((each) => ({ generation: each.generation, digest: each.digest, text: new TextDecoder().decode(each.bytes) })))
      expect(seen).toEqual(Option.some({ generation: GEN, digest: DIGEST, text: "# Plan\n" }))
      yield* fs.writeFileString(files.plan, "# Changed under the review\n")
      expect(Option.map(yield* spool.snapshot(ID, ID, "plan"), (each) => new TextDecoder().decode(each.bytes))).toEqual(Option.some("# Changed under the review\n"))
      // A verdict written elsewhere (here: beside the spool) and hard-linked in as the result: never read as one.
      const elsewhere = `${path.dirname(dir)}/elsewhere.json`
      yield* fs.writeFileString(elsewhere, '{"outcome":"sent","verdict":"approve","text":"from elsewhere"}')
      yield* fs.link(elsewhere, files.outcome)
      const linked = yield* spool.result(ID, GEN)
      expect([linked._tag, linked._tag === "Refused" && linked.reason.endsWith(`${ID}/${GEN}/outcome.json has another name (a hard link), so it was not written here`)]).toEqual(["Refused", true])
    }),
  ),
)

// The sweep's reach on real files: `folders` lists only the folders directly under reviews/, series/ and leaf-data/
// named by a review id (never a file, a link or another name), and `forget` removes that one folder and nothing beside it.
Seed.simulationTest(
  "folders lists only review-id folders under reviews/, series/ and leaf-data/; forget removes that folder alone",
  inSpool((dir, spool) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* stagePlan(spool, ID, "# Plan\n")
      yield* spool.stage({ id: NEXT, series: NEXT, kind: "changes", bytes: encoder.encode("diff\n"), title: "changes", binary: "/opt/leaf", expiresAt: 42, generation: GEN, digest: DIGEST })
      // Things the sweep must never reach: another name, a file and a link named like an id, a folder outside the root.
      yield* fs.makeDirectory(path.join(dir, "reviews", "not-an-id"))
      const fileId = "lr_2123456789abcdef01232123456789abcdef0123"
      const linkId = "lr_3123456789abcdef01233123456789abcdef0123"
      yield* fs.writeFileString(path.join(dir, "reviews", fileId), "x")
      const beside = path.join(dir, "..", "beside")
      yield* fs.makeDirectory(beside)
      yield* fs.symlink(beside, path.join(dir, "series", linkId))
      const listed = (yield* spool.folders).map((each) => `${each.kind} ${each.id}`).toSorted()
      expect(listed).toEqual([`review ${ID}`, `review ${NEXT}`, `series ${ID}`, `series ${NEXT}`].toSorted())
      for (const each of yield* spool.folders) expect(each.modifiedAt).toBeGreaterThan(0)
      yield* spool.forget({ kind: "series", id: ID, modifiedAt: 0 })
      yield* spool.forget({ kind: "review", id: NEXT, modifiedAt: 0 })
      const files = layout(path, dir, ID, ID, GEN)
      expect([yield* fs.exists(files.seriesDir), yield* fs.exists(files.data), yield* fs.exists(files.review)]).toEqual([false, false, true])
      expect([yield* fs.exists(path.join(dir, "reviews", NEXT)), yield* fs.exists(path.join(dir, "leaf-data", NEXT))]).toEqual([false, true])
      expect([yield* fs.exists(path.join(dir, "reviews", "not-an-id")), yield* fs.exists(path.join(dir, "reviews", fileId)), yield* fs.exists(beside)]).toEqual([true, true, true])
      // Forgetting what is not there is no failure.
      yield* spool.forget({ kind: "review", id: NEXT, modifiedAt: 0 })
    }),
  ),
)

// The layer's type: the plugin host's FileSystem and Path, nothing else.
export const needs: Layer.Layer<Spool, never, FileSystem.FileSystem | Path.Path> = layerAt("/x")
