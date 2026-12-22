// @reads all
// @reads-reason the child testbeds/box/real-host.fixture.ts loads every server plugin daily installs (scripts/daily.ts serverEntries) and the fork's SDK through loadKernelSdk, the approved loader
// accept: one at a time (it boots real OpenCode with every server plugin twice, a home restart, over the fake instabox).
// A boxed child on the REAL host: the fork through its SDK with every server plugin daily installs, in daily's order
// (testbeds/box/real-host.fixture.ts), on a scripted model, its boxes the fake instabox and ssh over scratch directories
// (fixtures/fake-cli.ts), each create held a few seconds in "creating". One run, three children started from a root
// kernel cell:
// - A, a boxed worker (the kernel is its runtime): its first cell runs while its box is still being made; a direct
//   shell call answers as the unboxed worker's does (the host does not offer it); a cell's tools.shell, write, read,
//   edit, glob, grep and job act in its box; the home restarts at a hold and its next cell runs; its commit comes home.
// - B, a boxed child of an agent without the kernel (the host offers it the tools directly): its direct shell, write,
//   read, edit, glob and grep act in its box.
// - D, the same worker unboxed: its direct shell call's answer, the one A's must equal.
// Each child gets exactly one create and its box one rm, after its work.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Deferred, Effect, FileSystem, Option, Schema } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { hangGuard } from "../../tests/hang-guard.ts"
import { boot, nameAfter, type Ran, resultsOf } from "./real-host.boot.ts"
import { planOf } from "./real-host.plan.ts"

/** How long one run may take before it is stopped. */
const LIMIT_MS = 300_000
/** How long a fake create stays "creating": the first cell asks for its worker's place meanwhile. */
const CREATE_MS = 3_000

/** The one boot, shared by every test: the first starts it, the rest wait for it. */
const shared = { boot: Option.none<Deferred.Deferred<Ran>>() }
const ran = Effect.gen(function* () {
  if (Option.isSome(shared.boot)) return yield* Deferred.await(shared.boot.value)
  const started = yield* Deferred.make<Ran>()
  shared.boot = Option.some(started)
  yield* Deferred.complete(started, boot({ plan: (workspace, unit) => planOf(workspace, unit, { limitMs: LIMIT_MS - 30_000 }), createMs: CREATE_MS, limitMs: LIMIT_MS }))
  return yield* Deferred.await(started)
})


describe("a boxed child on the real host, with every plugin daily installs", () => {
  it.live.layer(BunServices.layer)(
    "the run finishes: every child's script ran out, the home restarted once, every box went",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        expect({ problems: run.result.problems, restarted: run.result.restarted, done: Object.keys(run.result.doneAt).toSorted(), gone: Option.isSome(Option.fromUndefinedOr(run.result.goneAt)) }).toEqual({
          problems: [],
          restarted: true,
          done: ["A", "B", "D", "root"],
          gone: true,
        })
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed worker's cells run in its box, its first while the box is still being made, and every routed tool and job act there",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const [first = "", , tools = "", after = ""] = resultsOf(run, "A")
        expect(first).toContain(run.boxRoot + "/boxes/box-")
        expect(first).not.toContain("box:")
        expect(tools).toContain("job-ran")
        const out = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(tools.slice(tools.indexOf("{"), tools.lastIndexOf("}") + 1))
        expect(out["shell"]).toContain(run.boxRoot + "/boxes/box-")
        expect(out["read"]).toContain("alpha")
        expect(out["glob"]).toContain("w.txt")
        expect(out["grep"]).toContain("beta")
        expect(out["job"]).toContain("job-ran")
        expect(out["job"]).toContain(run.boxRoot + "/boxes/box-")
        // A binding of its first cell is read in the next: the box's kernel kept it.
        expect(out["kept"]).toBe("42")
        // The kernel worker was carried in once: no VERSION written after the first cell, the home restart included.
        expect(resultsOf(run, "A")[4] ?? "").toMatch(/newer than the first cell: \[[^\]]*\]/)
        expect(resultsOf(run, "A")[4] ?? "").not.toMatch(/newer than the first cell: \[[^\]]*VERSION/)
        expect(after).toContain("after the restart")
        const fs = yield* FileSystem.FileSystem
        expect(yield* fs.exists(run.workspace + "/w.txt")).toBe(false)
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed worker's direct call to a tool its host does not offer answers as the unboxed worker's does, not with a box refusal",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const direct = resultsOf(run, "A")[1] ?? ""
        expect(direct).not.toContain("box:")
        expect(direct).toBe(resultsOf(run, "D")[0] ?? "missing")
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed child offered the tools directly runs its shell, write, read, edit, glob and grep in its box",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const [shell = "", write = "", read = "", edit = "", glob = "", grep = ""] = resultsOf(run, "B")
        for (const said of [shell, write, read, edit, glob, grep]) expect(said).not.toContain("box:")
        expect(shell).toContain(run.boxRoot + "/boxes/box-")
        expect(read).toContain("alpha")
        expect(glob).toContain("w.txt")
        expect(grep).toContain("beta")
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "each boxed child gets exactly one create and its box one rm, after its work; the worker's commit comes home",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const creates = run.calls.filter((call) => call.argv[0] === "create").map((call) => nameAfter(call.argv, "--name"))
        const rms = run.calls.filter((call) => call.argv[0] === "rm").map((call) => call.argv[1] ?? "")
        expect(creates.length).toBe(2)
        expect(new Set(creates).size).toBe(2)
        expect(rms.toSorted()).toEqual(creates.toSorted())
        // Each child's box (named in its shell's answer) is removed only after its last step was served.
        for (const name of ["A", "B"]) {
          const box = Option.getOrElse(Option.fromUndefinedOr(/box-[0-9a-f]+/.exec(resultsOf(run, name)[0] ?? "")?.[0]), () => `no box for ${name}`)
          const removed = run.calls.find((call) => call.argv[0] === "rm" && call.argv[1] === box)
          const done = Option.getOrElse(Option.fromUndefinedOr(run.result.doneAt[name]), () => Infinity)
          expect({ name, removedAfterDone: Option.exists(Option.fromUndefinedOr(removed), (call) => call.at >= done) }).toEqual({ name, removedAfterDone: true })
        }
        expect(run.homeLog.split("\n")[0]).toBe("box commit")
      }),
    hangGuard("long-fork-scenario"),
  )
})
