// @reads all
// @reads-reason the child testbeds/box/real-host.fixture.ts loads every server plugin daily installs (scripts/daily.ts serverEntries) and the fork's SDK through loadKernelSdk, the approved loader
// accept: one at a time (it boots real OpenCode with every server plugin three times over the fake instabox).
// A boxed child's box over its life on the REAL host (testbeds/box/real-host.fixture.ts, every server plugin daily installs), each
// fake create held CREATE_MS in "creating":
// - the start answers as fast as an unboxed one: the box is made in the background, the child's first cell waits;
// - a child whose session is deleted after its first cell ran in its box has its box removed, once, also when its
//   carry out fails, its turn still running or its hand-back under way;
// - the home killed while the boxes are being made (the creates go on, as instabox's do) and started again: the
//   child's cells wait for its box and run there, one create per child; a child deleted while the home was down has
//   its box removed at the next start. No box is left.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Deferred, Effect, FileSystem, Option, Schema } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { hangGuard } from "../../tests/hang-guard.ts"
import { boot, nameAfter, type Ran, resultsOf } from "./real-host.boot.ts"
import { deletePlanOf, killedPlanOf } from "./real-host.plan.ts"

/** How long one run may take before it is stopped. */
const LIMIT_MS = 150_000
/** How long a fake create stays "creating". */
const CREATE_MS = 8_000
/** How fast a boxed start must answer while its create is held CREATE_MS. */
const START_MS = 2_000

/** Each run once, shared by its tests. */
const once = <A, R>(make: Effect.Effect<A, never, R>) => {
  const kept = { run: Option.none<Deferred.Deferred<A>>() }
  return Effect.gen(function* () {
    if (Option.isSome(kept.run)) return yield* Deferred.await(kept.run.value)
    const started = yield* Deferred.make<A>()
    kept.run = Option.some(started)
    yield* Deferred.complete(started, make)
    return yield* Deferred.await(started)
  })
}
const deleted = once(boot({ plan: (workspace) => deletePlanOf(workspace, LIMIT_MS - 30_000), createMs: CREATE_MS, limitMs: LIMIT_MS }))
const killed = once(boot({ plan: (workspace) => killedPlanOf(workspace, LIMIT_MS - 30_000), createMs: CREATE_MS, limitMs: LIMIT_MS, phases: ["first", "second"] }))

const Started = Schema.fromJsonString(Schema.Struct({ description: Schema.String, startMs: Schema.Number }))
/** How long each start the root's cell made took to answer, by its child's name. */
const startsOf = (run: Ran) =>
  Object.fromEntries(
    resultsOf(run, "root")
      .flatMap((said) => said.split("\n"))
      .flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Started)(line.slice(line.indexOf("{")))))
      .map((started) => [started.description, started.startMs]),
  )
const createsOf = (run: Ran) => run.calls.filter((call) => call.argv[0] === "create").map((call) => nameAfter(call.argv, "--name"))
const rmsOf = (run: Ran) => run.calls.filter((call) => call.argv[0] === "rm").map((call) => call.argv[1] ?? "")
const listed = (run: Ran) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readDirectory(run.boxRoot + "/boxes").pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  })

describe("a boxed child's box over its life, on the real host", () => {
  it.live.layer(BunServices.layer)(
    "a boxed start answers within a constant bound while its create is held; its first cell waits for the box and runs there",
    () =>
      Effect.gen(function* () {
        const run = yield* deleted
        const took = Option.getOrElse(Option.fromUndefinedOr(startsOf(run)["E"]), () => Infinity)
        expect({ said: run.said.slice(-1500), startUnder: took < START_MS }).toEqual({ said: run.said.slice(-1500), startUnder: true })
        expect(resultsOf(run, "E")[0] ?? "").toContain(run.boxRoot + "/boxes/box-")
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "deleting a boxed child's session after its first cell ran in its box removes its box, once, its turn running or its hand-back under way",
    () =>
      Effect.gen(function* () {
        const run = yield* deleted
        // On a failure, what the fake instabox was asked, in order, says which removal never came.
        const asked = run.calls.filter((call) => call.argv[0] !== "ls").map((call) => `${call.at} ${call.argv.slice(0, 2).join(" ")} ${call.exit}`)
        expect({ problems: run.result.problems, asked: Arr.match(run.result.problems, { onEmpty: () => [], onNonEmpty: () => asked }) }).toEqual({ problems: [], asked: [] })
        expect(createsOf(run).length).toBe(2)
        expect(rmsOf(run).toSorted()).toEqual(createsOf(run).toSorted())
        expect(yield* listed(run)).toEqual([])
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "the home killed while the boxes are made: each child's cells wait for its box and run there, one create each",
    () =>
      Effect.gen(function* () {
        const run = yield* killed
        // Its first cell was in flight at the kill: the host ends it interrupted, never with a box refusal.
        const [first = "", second = "", third = ""] = resultsOf(run, "C")
        expect(first).not.toContain("box:")
        for (const said of [second, third]) {
          expect(said).not.toContain("box:")
          expect(said).toContain(run.boxRoot + "/boxes/box-")
        }
        expect({ problems: run.result.problems, restarted: run.result.restarted }).toEqual({ problems: [], restarted: true })
        expect(createsOf(run).length).toBe(2)
        expect(new Set(createsOf(run)).size).toBe(2)
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a child deleted while the home was down has its box removed at the next start; no box is left",
    () =>
      Effect.gen(function* () {
        const run = yield* killed
        expect(rmsOf(run).toSorted()).toEqual(createsOf(run).toSorted())
        expect(yield* listed(run)).toEqual([])
      }),
    hangGuard("long-fork-scenario"),
  )
})
