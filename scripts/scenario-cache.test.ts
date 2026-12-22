// The host's compiled-pair cache (scenarios/runner/cache.ts): a key names every input of what it holds in full, so a
// changed fork commit never answers with another commit's binary, nor a changed mods commit with another's tree; the
// cache folder follows the environment; one make runs at a time, and a lock whose owner is gone is taken.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Ref, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../tests/hang-guard.ts"
import { buildKey, cacheRoot, treeKey, withLock } from "../scenarios/runner/cache.ts"
import { defaultJobs, machOsUnder } from "../scenarios/runner/main.ts"

/** A seeded stream of 40-hex commits (a linear congruential generator): the same every run. */
const commits = (seed: number, count: number): ReadonlyArray<string> => {
  const out: Array<string> = []
  const state = { n: seed }
  const hex = () => {
    state.n = (state.n * 1_103_515_245 + 12_345) % 2_147_483_648
    return ((state.n >>> 16) % 16).toString(16)
  }
  for (let index = 0; index < count; index++) out.push(Array.from({ length: 40 }, hex).join(""))
  return out
}

const SAME = { bunVersion: "1.4.4", platform: "darwin", arch: "arm64" }

describe("the pair cache's keys", () => {
  it.effect("two fork commits never share a build key, nor two commit pairs a tree key; equal inputs share theirs", () =>
    Effect.sync(() => {
      const forks = commits(7, 400)
      const mods = commits(11, 400)
      // Commits that share their first 8, 12 and 39 characters: a key cut short would merge them.
      const near = [...forks.slice(0, 3).map((fork) => `${fork.slice(0, 39)}${Option.getOrElse(Option.liftPredicate("1", () => fork.at(-1) === "0"), () => "0")}`)]
      const all = [...forks, ...near]
      const builds = all.map((forkHead) => Option.getOrThrow(buildKey({ forkHead, ...SAME })))
      expect(new Set(builds).size).toBe(new Set(all).size)
      const trees = all.flatMap((forkHead) => mods.slice(0, 20).map((modsHead) => Option.getOrThrow(treeKey({ modsHead, forkHead, ...SAME }))))
      expect(new Set(trees).size).toBe(new Set(all).size * new Set(mods.slice(0, 20)).size)
      expect(buildKey({ forkHead: all[0] ?? "", ...SAME })).toEqual(buildKey({ forkHead: all[0] ?? "", ...SAME }))
      // Bun's version, the platform and the arch are each in the key.
      const one = { forkHead: all[0] ?? "", ...SAME }
      expect(new Set([one, { ...one, bunVersion: "1.4.5" }, { ...one, platform: "linux" }, { ...one, arch: "x64" }].map((each) => Option.getOrThrow(buildKey(each)))).size).toBe(4)
    }),
  )

  it.effect("a field that could blur into its neighbour (a dash, a slash, empty) gives no key", () =>
    Effect.sync(() => {
      expect(buildKey({ forkHead: "abc-def", ...SAME })).toEqual(Option.none())
      expect(treeKey({ modsHead: "a/b", forkHead: "abc", ...SAME })).toEqual(Option.none())
      expect(buildKey({ forkHead: "", ...SAME })).toEqual(Option.none())
    }),
  )

  it.effect("the cache folder: MODS_SCENARIOS_CACHE, else XDG_CACHE_HOME's, else the home's .cache", () =>
    Effect.sync(() => {
      expect(cacheRoot({ MODS_SCENARIOS_CACHE: "/nonexistent/loop-probe-x/c", XDG_CACHE_HOME: "/x", HOME: "/h" })).toBe("/nonexistent/loop-probe-x/c")
      expect(cacheRoot({ XDG_CACHE_HOME: "/nonexistent/loop-probe-x/x", HOME: "/h" })).toBe("/nonexistent/loop-probe-x/x/mods-scenarios")
      expect(cacheRoot({ HOME: "/nonexistent/loop-probe-x" })).toBe("/nonexistent/loop-probe-x/.cache/mods-scenarios")
    }),
  )
})

describe("the pair cache's lock", () => {
  it.live.layer(BunServices.layer)("makes run one at a time; the second starts on the first's release, not on a timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-cache-" })
      const inside = yield* Ref.make(0)
      const most = yield* Ref.make(0)
      const make = Effect.gen(function* () {
        const now = yield* Ref.updateAndGet(inside, (count) => count + 1)
        yield* Ref.update(most, (seen) => Math.max(seen, now))
        // Writing in the cache folder while holding the lock: no waiter may take it for that.
        yield* fs.writeFileString(`${root}/touch-${now}`, "")
        yield* Ref.update(inside, (count) => count - 1)
      })
      yield* Effect.all([withLock(root, make), withLock(root, make), withLock(root, make)], { concurrency: 3 })
      expect(yield* Ref.get(most)).toBe(1)
      // Let go by the last: the next takes it.
      expect(yield* withLock(root, Effect.succeed("made"))).toBe("made")
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )

  it.live.layer(BunServices.layer)("a lock whose owner is gone is taken", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-cache-" })
      const gone = yield* spawner.spawn(ChildProcess.make(process.execPath, ["scenarios/runner/hold-lock.ts", `${root}/make.flock`], { forceKillAfter: "1 second" }))
      expect(yield* gone.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)).toEqual(Option.some("held"))
      yield* gone.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore)
      expect(yield* withLock(root, Effect.succeed("made"))).toBe("made")
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})

describe("a run's new executables", () => {
  it.live.layer(BunServices.layer)("a copied build is found; a link to the cached one, a script and data are not", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "scenario-exec-" })
      yield* fs.makeDirectory(`${root}/a/bin`, { recursive: true })
      // A copy of a system binary, never run: the file a copied opencode would be.
      yield* fs.copyFile("/bin/echo", `${root}/a/bin/copied`)
      yield* fs.chmod(`${root}/a/bin/copied`, 0o755)
      yield* fs.symlink("/bin/echo", `${root}/a/bin/linked`)
      yield* fs.writeFileString(`${root}/a/bin/script`, "#!/bin/sh\nexit 0\n")
      yield* fs.chmod(`${root}/a/bin/script`, 0o755)
      yield* fs.writeFileString(`${root}/a/data.json`, "{}\n")
      expect(yield* machOsUnder(root)).toEqual([`${root}/a/bin/copied`])
      expect(yield* machOsUnder(`${root}/missing`)).toEqual([])
    }).pipe(Effect.scoped),
    hangGuard("local-fixture"),
  )
})

describe("the default --jobs", () => {
  it.effect("a quarter of the cores, at most 3, on macOS; every core on Linux; never 0", () =>
    Effect.sync(() => {
      expect([12, 8, 16, 2].map((cores) => defaultJobs("darwin", cores))).toEqual([3, 2, 3, 1])
      expect([12, 64, 1].map((cores) => defaultJobs("linux", cores))).toEqual([12, 64, 1])
    }),
  )
})
