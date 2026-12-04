// The host's SpendStore in its SQLite file keeps the SpendStore laws, and a
// process stopped in the middle of a write loses that write alone and never
// counts a spend twice.
import { Database } from "bun:sqlite"
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Effect, FileSystem, Layer, Path } from "effect"
import { expect, it } from "effect-bun-test"
import { AccountId, ProviderId, type Spend, USAGE_RETAIN_MS } from "../provider/domain.ts"
import { type SpendProbe, spendStoreLaws } from "../provider/laws.ts"
import { SpendStore } from "../provider/service.ts"
import * as HostSpends from "./spend-store.ts"

/** A directory of the test's own, removed when its scope closes. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "pool-spend-store-" })
})

/** The store in a file of its own; spoiled, a directory stands where its file was, so it cannot be opened. */
const probe = (): SpendProbe => {
  const at = { path: "" }
  return {
    layer: Layer.unwrap(
      Effect.gen(function* () {
        at.path = (yield* Path.Path).join(yield* scratch, HostSpends.FILE)
        return HostSpends.layer(at.path)
      }),
    ).pipe(Layer.orDie, Layer.provide(BunServices.layer)),
    spoil: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      if (yield* fs.exists(at.path)) yield* fs.rename(at.path, `${at.path}.away`)
      yield* fs.makeDirectory(at.path)
    }).pipe(Effect.provide(BunServices.layer), Effect.orDie),
    mend: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(at.path, { recursive: true })
      if (yield* fs.exists(`${at.path}.away`)) yield* fs.rename(`${at.path}.away`, at.path)
    }).pipe(Effect.provide(BunServices.layer), Effect.orDie),
  }
}

spendStoreLaws("the host's SpendStore in its SQLite file", probe)

const P = ProviderId.make("law-provider")
const A = AccountId.make("law-account")
const T0 = 10 * USAGE_RETAIN_MS
const spend = (id: string, at: number, input: number): Spend => ({ id, provider: P, account: A, family: "law", at, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } })
const held = (path: string) => Effect.provide(SpendStore.use((store) => store.since(P, 0)), HostSpends.layer(path))
const record = (path: string, spends: ReadonlyArray<Spend>) => Effect.provide(SpendStore.use((store) => store.record(spends)), HostSpends.layer(path))
const recordBeside = (limitsFile: string, spends: ReadonlyArray<Spend>) => Effect.provide(SpendStore.use((store) => store.record(spends)), HostSpends.beside(limitsFile))

describe("the host's SpendStore across a restart", () => {
  it.scoped("a process stopped in the middle of a write loses that write alone; written again, the turn counts once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* scratch
      const path = paths.join(dir, HostSpends.FILE)
      const kept = [spend("kept-1", T0, 10), spend("kept-2", T0 + 1, 20)]
      yield* record(path, kept)
      // Another process begins a write and stops before it commits: the file and its log as they lie on disk then,
      // the log holding pages of the open write (a one-page cache spills them before the commit).
      const writer = new Database(path, { strict: true })
      writer.run("PRAGMA cache_size = 1")
      writer.run("BEGIN IMMEDIATE")
      const insert = writer.prepare("INSERT INTO spends (id, provider, account, family, at, input, cache_write, cache_read, output, total) VALUES ($id, $provider, $account, 'law', $at, 1, 0, 0, 0, 1)")
      for (const index of Array.from({ length: 2_000 }, (_, each) => each)) insert.run({ id: `torn-${index}`, provider: P, account: A, at: T0 + 2 })
      const stopped = paths.join(dir, "stopped")
      yield* fs.makeDirectory(stopped)
      yield* Effect.forEach(["", "-wal", "-shm"], (suffix) =>
        Effect.flatMap(fs.exists(`${path}${suffix}`), (there) => Effect.when(fs.copyFile(`${path}${suffix}`, paths.join(stopped, `${HostSpends.FILE}${suffix}`)), Effect.succeed(there))), { discard: true })
      writer.run("ROLLBACK")
      writer.close()
      const restarted = paths.join(stopped, HostSpends.FILE)
      expect(yield* fs.exists(`${restarted}-wal`)).toBe(true)
      expect(yield* held(restarted)).toEqual(kept)
      // The turn the stopped process was writing, and one it wrote before, are recorded again on the restart.
      const torn = spend("torn-0", T0 + 2, 1)
      yield* record(restarted, [torn, kept[1]])
      yield* record(restarted, [torn])
      expect(yield* held(restarted)).toEqual([...kept, torn])
    }).pipe(Effect.provide(BunServices.layer)))

  it.scoped("what a process kept is read by the next one on the file, and a copy with fewer tokens recorded later changes nothing", () =>
    Effect.gen(function* () {
      const path = (yield* Path.Path).join(yield* scratch, HostSpends.FILE)
      yield* record(path, [spend("one", T0, 30)])
      yield* record(path, [spend("one", T0, 5)])
      expect(yield* held(path)).toEqual([spend("one", T0, 30)])
    }).pipe(Effect.provide(BunServices.layer)))

  it.effect("a file that cannot be made fails UsageStoreUnavailable and names the file", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(record("/nonexistent/loop-probe-x/spends.db", [spend("one", T0, 1)]))
      expect([failure._tag, failure.message.includes("/nonexistent/loop-probe-x/spends.db")]).toEqual(["UsageStoreUnavailable", true])
    }).pipe(Effect.provide(BunServices.layer)))

  it.effect("a host that gives the plugin no file system has no store to read or write: each call fails UsageStoreUnavailable and says so", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.all([Effect.flip(record("/nonexistent/loop-probe-x/spends.db", [spend("one", T0, 1)])), Effect.flip(held("/nonexistent/loop-probe-x/spends.db"))])
      expect(failures.map((failure) => [failure._tag, failure.message.includes("no file system")])).toEqual([["UsageStoreUnavailable", true], ["UsageStoreUnavailable", true]])
    }))

  it.effect("the host's store is the file beside the limit tally's", () =>
    Effect.gen(function* () {
      const dir = (yield* Path.Path).join(yield* scratch, "opencode-pool")
      yield* recordBeside(`${dir}/limits.json`, [spend("one", T0, 1)])
      expect(yield* held(`${dir}/spends.db`)).toEqual([spend("one", T0, 1)])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})
