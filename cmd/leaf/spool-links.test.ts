// The spool's containment law on real files: whatever stands below the root,
// nothing outside it is read as a review's, written, or claimed, and Leaf is
// never run on a path that leads outside. Each case plants one link at one
// place (the root, a top folder, a review's, its generation's or its series'
// folder, a file, a temporary name) pointing into a twin spool outside the
// root that holds a whole answered review, or an unanswered one (staged, never
// opened), or at an empty folder outside, or at nothing, on a fresh fixture,
// then runs ONE reader or writer (the plugin's result, ended, snapshot, staged,
// stage, stage of the next round, discard, or the launcher with a stand-in Leaf
// that records its argv when it runs), so no earlier operation can repair the
// planted link first. Law: no read returns the twin's bytes or end; the
// stand-in never runs when the link is on a path the launcher reads or hands
// Leaf (at every depth); and every outside place (both twins, the outside
// folder) is byte-for-byte and mode-for-mode what it was, after every operation.
import { expect } from "bun:test"
import { ConfigProvider, Context, Effect, FileSystem, Layer, Match, Option, Path } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { layerAt } from "@dotfiles/opencode-leaf/filestore/spool"
import { Generation, ReviewId } from "@dotfiles/opencode-leaf/review"
import { Spool } from "@dotfiles/opencode-leaf/service"
import { hostServices } from "../../sim/host-services.ts"
import { simulationBudget } from "../../sim/budget.ts"
import * as Seed from "../../sim/seed.ts"
import { main } from "./open.ts"

const FAKE_URL = new URL("../../tests/leaf-review/fake-leaf.sh", import.meta.url)
const ID = ReviewId.make("lr_0123456789abcdef01230123456789abcdef0123")
const NEXT = ReviewId.make("lr_1123456789abcdef01231123456789abcdef0123")
const GEN = Generation.make("g0123456789abcdef0123456789abcdef00000000")
/** SHA-256 of the staged plan, `# Plan\n`. */
const DIGEST = "c3964bb3b70a957ec9b233c7dd3653f6ba17701ab00facf88ae1393dc6155577"
const FAR = 4_000_000_000_000
const encoder = new TextEncoder()
const TWIN_RESULT = '{"outcome":"sent","verdict":"approve","text":"from outside"}'
const TWIN_PLAN = "# The twin's plan, outside\n"

/**
 * Where a link is planted, by its names below the root ([] is the root itself), and whether the launcher reads that
 * path or hands it to Leaf (an input: a link there must stop the launch). The temporary names and the end record are
 * written only, by a fresh exclusive create or a rename that replaces the link itself, and are no input.
 */
const PLACES: ReadonlyArray<readonly [ReadonlyArray<string>, boolean]> = [
  [[], true],
  [["reviews"], true],
  [["reviews", ID], true],
  [["reviews", ID, GEN], true],
  [["series"], true],
  [["series", ID], true],
  [["leaf-data"], true],
  [["leaf-data", ID], true],
  [["reviews", ID, "launch.json"], true],
  [["series", ID, "plan.md"], true],
  [["reviews", ID, GEN, "outcome.json"], true],
  [["reviews", ID, GEN, "claim"], true],
  [["reviews", ID, GEN, "exit.json"], false],
  [["reviews", ID, ".launch.json.partial"], false],
  [["reviews", ID, GEN, ".exit.json.partial"], false],
  [["series", ID, ".plan.md.partial"], false],
]
/**
 * Where a planted link leads: the answered twin's same place; an unanswered twin's (staged, never opened: no result, no
 * claim, no end, so nothing there but the spool's own checks stops a launch through it); an empty real folder outside;
 * nowhere.
 */
const TARGETS = ["twin", "unanswered twin", "outside folder", "dangling"] as const
/** The root itself, after the spool opened it, swapped for another real directory holding the twin's answered review. */
const REPLACED = "another directory"
const OPERATIONS = ["result", "ended", "snapshot", "staged", "stage", "stage next", "discard", "launcher"] as const
type Operation = (typeof OPERATIONS)[number]

/** Every file under `dir` with its bytes and mode, and every folder with its mode: what must not change. */
const snapshot = (fs: FileSystem.FileSystem, path: Path.Path, dir: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const names = (yield* fs.readDirectory(dir, { recursive: true })).toSorted()
    return yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const info = yield* fs.lstat(path.join(dir, name))
        const mode = (info.mode & 0o777).toString(8)
        if (info.type !== "File") return `${name} ${info.type} ${mode}`
        return `${name} ${mode} ${yield* fs.readFileString(path.join(dir, name))}`
      }),
    )
  }).pipe(Effect.orDie)

const plan = (id: ReviewId, binary: string, text = "# Plan\n") => ({
  id,
  series: ID,
  kind: "plan" as const,
  bytes: encoder.encode(text),
  title: "notes.md",
  binary,
  expiresAt: FAR,
  generation: GEN,
  digest: DIGEST,
})

/** The launcher opening ID's generation from the spool under `dir`, as a terminal would run it. */
const launcher = (dir: string) =>
  main([ID, GEN]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: dir, PATH: "/usr/bin:/bin", XDG_STATE_HOME: `${dir}/state` }))))

/** One case on a fresh fixture: a staged review at the root, a link at `place` into an answered twin (or nowhere), then `operation` alone. */
const plant = (place: ReadonlyArray<string>, input: boolean, target: (typeof TARGETS)[number] | typeof REPLACED, operation: Operation) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-links-" })
      const fake = yield* path.fromFileUrl(FAKE_URL)
      const binary = `${dir}/leaf`
      yield* fs.writeFileString(binary, `#!/bin/sh\nFAKE_LEAF=approve FAKE_LEAF_ARGV=${dir}/argv exec ${fake} "$@"\n`)
      yield* fs.chmod(binary, 0o700)
      const rootDir = `${dir}/state/opencode/leaf-review`
      const twinRoot = `${dir}/twin`
      // The twin: a whole answered and ended review, as it would look if the root reached it.
      const twin = Context.get(yield* Layer.build(layerAt(twinRoot)), Spool)
      yield* twin.stage(plan(ID, binary, TWIN_PLAN))
      yield* fs.writeFileString(`${twinRoot}/reviews/${ID}/${GEN}/outcome.json`, TWIN_RESULT)
      yield* fs.writeFileString(`${twinRoot}/reviews/${ID}/${GEN}/exit.json`, '{"v":1,"code":0,"at":99}')
      // The unanswered twin: staged only. The outside folder: a real, empty directory.
      const quietRoot = `${dir}/quiet`
      yield* Context.get(yield* Layer.build(layerAt(quietRoot)), Spool).stage(plan(ID, binary, TWIN_PLAN))
      const outside = `${dir}/outside`
      yield* fs.makeDirectory(outside, { mode: 0o700 })
      const outsides = [twinRoot, quietRoot, outside]
      const before = yield* Effect.forEach(outsides, (each) => snapshot(fs, path, each))

      const spool = Context.get(yield* Layer.build(layerAt(rootDir)), Spool)
      yield* spool.stage(plan(ID, binary))
      const at = path.join(rootDir, ...place)
      yield* fs.remove(at, { recursive: true }).pipe(Effect.ignore)
      yield* fs.makeDirectory(path.dirname(at), { recursive: true }).pipe(Effect.ignore)
      yield* Match.value(target).pipe(
        Match.when(REPLACED, () => fs.copy(twinRoot, at)),
        Match.when("twin", () => fs.symlink(path.join(twinRoot, ...place), at)),
        Match.when("unanswered twin", () => fs.symlink(path.join(quietRoot, ...place), at)),
        Match.when("outside folder", () => fs.symlink(outside, at)),
        Match.orElse(() => fs.symlink(`${dir}/nowhere`, at)),
      )

      const read = yield* Match.value(operation).pipe(
        Match.when("result", () => Effect.result(spool.result(ID, GEN)).pipe(Effect.map((found) => found._tag === "Success" && found.success._tag === "Bytes" && new TextDecoder().decode(found.success.bytes) === TWIN_RESULT))),
        Match.when("ended", () => Effect.result(spool.ended(ID, GEN)).pipe(Effect.map((found) => found._tag === "Success" && Option.exists(found.success, (end) => end.at === 99)))),
        Match.when("snapshot", () =>
          Effect.result(spool.snapshot(ID, ID, "plan")).pipe(Effect.map((found) => found._tag === "Success" && Option.exists(found.success, (each) => new TextDecoder().decode(each.bytes) === TWIN_PLAN))),
        ),
        Match.when("staged", () => Effect.result(spool.staged(ID)).pipe(Effect.as(false))),
        Match.when("stage", () => Effect.result(spool.stage(plan(ID, binary))).pipe(Effect.as(false))),
        Match.when("stage next", () => Effect.result(spool.stage(plan(NEXT, binary))).pipe(Effect.as(false))),
        Match.when("discard", () => Effect.result(spool.discard(ID, Option.some(ID))).pipe(Effect.as(false))),
        Match.orElse(() => launcher(dir).pipe(Effect.as(false))),
      )
      // The stand-in records its argv whenever it runs: on an input through a link it must never have run.
      const ran = yield* fs.exists(`${dir}/argv`)

      return {
        case: `${place.join("/") || "(root)"} -> ${target}: ${operation}`,
        twinRead: read,
        ranOnRefusedInput: ran && (input || target === REPLACED),
        twinChanged: (yield* Effect.forEach(outsides, (each) => snapshot(fs, path, each))).flat().join("\n") !== before.flat().join("\n"),
      }
    }),
  )

Seed.simulationTest(
  "a link at any place below the root, one operation per fresh fixture: no read through it, no launch on it, the outside untouched",
  Effect.gen(function* () {
    const cases = [
      ...PLACES.flatMap(([place, input]) => TARGETS.flatMap((target) => OPERATIONS.map((operation) => [place, input, target, operation] as const))),
      ...OPERATIONS.map((operation) => [[], true, REPLACED, operation] as const),
    ]
    const outcomes = yield* Effect.forEach(cases, ([place, input, target, operation]) => plant(place, input, target, operation), { concurrency: 4 })
    const law = (each: (typeof outcomes)[number]) => ({ case: each.case, twinRead: false, ranOnRefusedInput: false, twinChanged: false })
    expect(outcomes.length).toBe(PLACES.length * TARGETS.length * OPERATIONS.length + OPERATIONS.length)
    expect(outcomes).toEqual(outcomes.map(law))
  }).pipe(Effect.provide(hostServices)),
  // 520 fresh fixtures, each with a real launch attempt: about 40 s on a loaded host.
  simulationBudget(180_000),
)

Seed.simulationTest(
  "the stand-in Leaf does run on a clean fixture: the launch law above is not vacuous",
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-links-clean-" })
      const fake = yield* path.fromFileUrl(FAKE_URL)
      const binary = `${dir}/leaf`
      yield* fs.writeFileString(binary, `#!/bin/sh\nFAKE_LEAF=approve FAKE_LEAF_ARGV=${dir}/argv exec ${fake} "$@"\n`)
      yield* fs.chmod(binary, 0o700)
      const spool = Context.get(yield* Layer.build(layerAt(`${dir}/state/opencode/leaf-review`)), Spool)
      yield* spool.stage(plan(ID, binary))
      expect(yield* launcher(dir)).toBe(0)
      expect(yield* fs.exists(`${dir}/argv`)).toBe(true)
    }),
  ).pipe(Effect.provide(hostServices)),
  simulationBudget(60_000),
)

Seed.simulationTest(
  "links above the root are the user's environment: a spool under a linked state folder stages, opens, answers and discards",
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-above-" })
      const fake = yield* path.fromFileUrl(FAKE_URL)
      const binary = `${dir}/leaf`
      yield* fs.writeFileString(binary, `#!/bin/sh\nFAKE_LEAF=approve FAKE_LEAF_ARGV=${dir}/argv exec ${fake} "$@"\n`)
      yield* fs.chmod(binary, 0o700)
      // The state folder is a link, and so is the folder under it: two linked ancestors above the root.
      yield* fs.makeDirectory(`${dir}/elsewhere/state`, { recursive: true })
      yield* fs.makeDirectory(`${dir}/further/opencode`, { recursive: true })
      yield* fs.symlink(`${dir}/elsewhere/state`, `${dir}/state`)
      yield* fs.symlink(`${dir}/further/opencode`, `${dir}/elsewhere/state/opencode`)
      const spool = Context.get(yield* Layer.build(layerAt(`${dir}/state/opencode/leaf-review`)), Spool)
      yield* spool.stage(plan(ID, binary))
      const staged = yield* spool.staged(ID)
      const opened = yield* launcher(dir)
      const result = yield* spool.result(ID, GEN)
      const ended = yield* spool.ended(ID, GEN)
      // The files live under the canonical root, where the links lead.
      const real = `${yield* fs.realPath(dir)}/further/opencode/leaf-review/reviews/${ID}`
      const there = yield* fs.exists(`${real}/${GEN}/outcome.json`)
      yield* spool.discard(ID, Option.some(ID))
      expect({
        staged,
        opened,
        verdict: result._tag === "Bytes" && new TextDecoder().decode(result.bytes).includes('"verdict":"approve"'),
        ended: Option.map(ended, (end) => end.code),
        there,
        argv: (yield* fs.readFileString(`${dir}/argv`)).split("\n")[2],
        gone: yield* fs.exists(real),
      }).toEqual({ staged: true, opened: 0, verdict: true, ended: Option.some(0), there: true, argv: `${real}/${GEN}/outcome.json`, gone: false })
    }),
  ).pipe(Effect.provide(hostServices)),
  simulationBudget(60_000),
)

// The layer's needs: the plugin host's FileSystem and Path, and a spawner for the launcher.
export type Needs = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
