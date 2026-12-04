// @reads all
// @reads-reason nonliteral subprocess arguments at scripts/perf/plugin-start.ts: Bun.spawnSync(["git", "init", "-q", directory])
// accept: one at a time (it measures each plugin's setup time and the service's CPU at start).
// Our server plugins start without holding a location up: a scratch fork service with
// daily's server plugins (scripts/perf/plugin-start.ts, from its own OTLP spans) opens
// three locations together, as TUIs reconnect after a restart, and each answers a
// plugin RPC on at most LIVE_CPU_MS of the service's CPU. CPU, not wall time: on an idle
// Mac a location goes live in ~1.3 s on ~1.5 s of CPU, but in the batch's acceptance
// (12 test files at once, load 12-58) the same plugins took 39.6 s of wall time, a host
// starved, not a plugin slow. A location that never answers fails `measure`'s 90 s
// deadline. A setup (`Plugin.load`) does its slow work in a fiber of
// its own. Its span is wall time on one JS thread, so in locations opened together it
// spans the others' work (pool's ~20 ms read 180-390 ms on a loaded host): each setup
// is timed in two more locations opened one at a time, and the faster stays under
// SETUP_MS (measured 0-15 ms), so one scheduling stall is no slow setup. Every setup
// succeeds: a plugin that dies at start (the work plugin, its bare entry as daily loads
// it, finding no `work` on the service's PATH) fails here, not only goes unseen.
//
// All along, the test holds the update's builds lock (mods/update/settings.ts `buildsLock`) in the
// scratch HOME, as daily's stage or a handoff's prune would: only those two take it, never a
// plugin's setup or a location's start, so a held lock delays no location.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { exclusively } from "../mods/work/process/flock.ts"
import { buildsLock } from "../mods/update/settings.ts"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { type Measure, measure, rows } from "../scripts/perf/plugin-start.ts"
import { externalInput } from "./read-path.ts"
import { scratch } from "./scratch.ts"
// The scratch service is stopped once this test process is gone, however it went (testbeds/reaper/start.ts).
import { trackReaperChild } from "../testbeds/reaper/start.ts"
import { hangGuard, measured } from "./hang-guard.ts"

/** Holds the builds lock of `home` exclusively (a `flock`, as daily's stage takes it) until the answered release runs. */
const holdBuildsLock = (home: string) =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<boolean>()
    const done = yield* Deferred.make<boolean>()
    const holding = exclusively(buildsLock(home))(() => Effect.runPromise(Deferred.succeed(held, true).pipe(Effect.andThen(Deferred.await(done)))))
    yield* Deferred.await(held)
    return Deferred.succeed(done, true).pipe(Effect.andThen(Effect.promise(() => holding)), Effect.asVoid)
  })

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/plugin-start.test.ts: skipped. Set OPENCODE_DEV to the fork.")


/** The measured start: every location answered on bounded CPU, and every plugin's setup is quick alone. */
const check = (result: Measure) => {
  const name = (location: (typeof result.locations)[number]) => location.directory.split("/").at(-1)
  // Every location answered (else `measure` throws), each on a bounded amount of the service's CPU.
  measured("service CPU per starting location with three opens", "< 10000 cpu-ms", ({ sample }) => {
    for (const location of result.locations) sample(location.cpu, `${name(location)}: ${(location.live - location.asked).toFixed(0)} ms wall`)
  })
  const table = rows(result)
  expect(table.map((row) => row.plugin)).toEqual(expect.arrayContaining(["memory", "work"]))
  // Every plugin started: a setup that died (the work plugin with no `work` on PATH, batch cx) still ends its span, on an error.
  expect(table.filter((row) => row.failed > 0).map((row) => `${row.plugin}: ${row.failed} of ${row.setup.length + row.alone.length} setups failed`)).toEqual([])
  expect(table.filter((row) => row.setup.length !== 3 || row.alone.length !== 2).map((row) => `${row.plugin}: set up in ${row.setup.length} + ${row.alone.length} locations`)).toEqual([])
  measured("each server plugin's fastest isolated setup", "< 150 ms", ({ sample }) => {
    for (const row of table) sample(Math.min(...row.alone), `${row.plugin}: ${row.alone.map((ms) => ms.toFixed(0)).join(", ")} ms alone (${row.setup.map((ms) => ms.toFixed(0)).join(", ")} ms together)`)
  })
}

describe.skipIf(!fork)("our server plugins at a service's start", () => {
  test(
    "each plugin's setup is quick in a location of its own, and every location's plugins answer when three open together, with the builds lock held",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // The scratch root `measure` runs in (and removes); the lock is taken in its HOME before the service starts.
          using temp = scratch("plugin-start-")
          const root = temp.path
          const release = yield* holdBuildsLock(`${root}/home`)
          check(yield* Effect.promise(() => measure({ launch: forkLaunch(externalInput(fork ?? ""), process.execPath), locations: 3, alone: 2, root, onSpawn: trackReaperChild })).pipe(Effect.ensuring(release)))
        }),
      ),
    hangGuard("installer"),
  )
})
