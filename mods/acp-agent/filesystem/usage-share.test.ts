// The logins' `/usage` reads across instances of the plugin: two instances on one state folder (the installed server
// loads the plugin twice, resident and project) share each login's last reading, so agy is read at most once every
// five minutes per login, whoever asks; and the share's claim lets one instance read at a time.
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { layer as doubles, makeSeen } from "../memory/doubles.ts"
import * as Model from "../model.ts"
import { UsageRead, UsageShare } from "../service.ts"
import * as FilesystemUsageShare from "./usage-share.ts"
import { processes } from "@dotfiles/opencode-wake/process/handle-processes"
import { SELF } from "@dotfiles/opencode-wake/process/supervise"

/** The processes as a host sees them once the server that wrote to the share has stopped and its pid went to another. */
const reused = { find: (pid: number) => Effect.succeed(Option.some({ start: "another start", group: pid })), signal: () => Effect.void }

/** Look at `ready` on the real clock (the instances' reads touch real files) every 20 ms until it holds, for up to 10 s. */
const until = <R>(ready: Effect.Effect<boolean, never, R>) =>
  TestClock.withLive(
    ready.pipe(
      Effect.flatMap((held) => Effect.when(Effect.fail("pending"), Effect.succeed(!held))),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(20)), times: 500 }),
      Effect.orDie,
    ),
  )

describe("the logins' usage, shared by every instance on the host", () => {
  platformTest(
    "two instances on one state folder read each login at most once every five minutes: 12 minutes, at most 3 reads a login",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "acp-usage-share-" }), "usage")
      yield* TestClock.setTime(Date.parse("2026-12-02T17:00:00Z"))
      const instance = Effect.gen(function* () {
        const seen = yield* makeSeen
        yield* Ref.set(seen.logins, ["main", "out"])
        yield* Ref.set(seen.usage, new Map<string, UsageRead>([["main", UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "5h", used: 0.1 }] })], ["out", UsageRead.cases.SignedOut.make({})]]))
        const services = yield* Layer.build(Layer.provide(Model.layer(), Layer.merge(doubles(seen, []), FilesystemUsageShare.layer(dir, ["agy"], processes, SELF))))
        return { workers: Context.get(services, Model.Workers), seen }
      })
      const one = yield* instance
      const two = yield* instance
      for (let minute = 0; minute <= 12; minute += 1) {
        yield* one.workers.lines
        yield* two.workers.lines
        // Settled: no read under way (no claim in the share) and the reads' count the same at five looks in a row.
        const stable = yield* Ref.make({ count: -1, looks: 0 })
        yield* until(
          Effect.gen(function* () {
            const count = (yield* Ref.get(one.seen.reads)).length + (yield* Ref.get(two.seen.reads)).length
            const claims = (yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter((name) => name.endsWith(".claim"))
            const was = yield* Ref.get(stable)
            const looks = Option.getOrElse(Option.liftPredicate(was.looks + 1, () => was.count === count && claims.length === 0), () => 0)
            yield* Ref.set(stable, { count, looks })
            return looks >= 5
          }),
        )
        yield* TestClock.adjust(Duration.minutes(1))
      }
      const reads = [...(yield* Ref.get(one.seen.reads)), ...(yield* Ref.get(two.seen.reads))]
      expect(reads.filter((label) => label === "main").length).toBeLessThanOrEqual(3)
      expect(reads.filter((label) => label === "out").length).toBeLessThanOrEqual(3)
      // Both instances know the login's windows, though one of them read it.
      expect((yield* one.workers.accounts).length).toBe(2)
      expect(reads.filter((label) => label === "main").length).toBeGreaterThanOrEqual(2)
    }).pipe(Effect.provide(TestClock.layer())),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a process check that fails while the holder lives (ps could not run) is unknown, not gone: its reading is used and its claim held",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "acp-usage-share-" }), "usage")
      const holder = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], processes, SELF)), UsageShare)
      // Another instance whose every process check fails: ps did not answer, though this very process (the holder) runs.
      const blind = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], { find: () => Effect.succeed(Option.none()), signal: () => Effect.void }, SELF)), UsageShare)
      expect(yield* holder.claim("main", 1_000)).toBe(true)
      // Its claim is not taken over: a second read of the login would start.
      expect(yield* blind.claim("main", 1_000)).toBe(false)
      yield* holder.publish("main", { at: 2_000, read: UsageRead.cases.SignedOut.make({}) })
      // Its reading is used: one read as from a stopped server would be read anew.
      expect(Option.map(yield* blind.last("main"), (one) => one.at)).toEqual(Option.some(2_000))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "one claim at a time: a second claim waits until the reading is published or the claim released; a claim older than the stale bound is taken over; another agy's or a stopped server's reading is not used",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "acp-usage-share-" }), "usage")
      const a = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], processes, SELF)), UsageShare)
      const b = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], processes, SELF)), UsageShare)
      expect([yield* a.claim("main", 1_000), yield* b.claim("main", 1_000)]).toEqual([true, false])
      // A release by another instance leaves the claim; its own ends it, and the next claim is granted.
      yield* b.release("main")
      expect(yield* b.claim("main", 1_000)).toBe(false)
      yield* a.release("main")
      expect(yield* b.claim("main", 1_000)).toBe(true)
      yield* b.release("main")
      expect(yield* a.claim("main", 1_000)).toBe(true)
      yield* a.publish("main", { at: 2_000, read: UsageRead.cases.SignedOut.make({}) })
      expect(Option.getOrUndefined(yield* b.last("main"))?.at).toBe(2_000)
      // A reading from another agy command line is not used.
      const other = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["bun", "fake-agy.ts"], processes, SELF)), UsageShare)
      expect(Option.isNone(yield* other.last("main"))).toBe(true)
      // Nor one a server that has stopped took (its pid now another process's, started at another time).
      const after = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], reused, SELF)), UsageShare)
      expect(Option.isNone(yield* after.last("main"))).toBe(true)
      expect(yield* b.claim("main", 3_000)).toBe(true)
      expect(yield* a.claim("main", 3_000 + FilesystemUsageShare.CLAIM_STALE_MS + 1)).toBe(true)
      expect(yield* b.claim("main", 3_000 + FilesystemUsageShare.CLAIM_STALE_MS + 2)).toBe(false)
      // A claim whose process is gone (a server stopped mid-read) is taken over at once, though it is young.
      const gone = Context.get(yield* Layer.build(FilesystemUsageShare.layer(dir, ["agy"], reused, SELF)), UsageShare)
      expect(yield* gone.claim("main", 3_000 + FilesystemUsageShare.CLAIM_STALE_MS + 3)).toBe(true)
    }),
    hangGuard("process-fixture"),
  )
})
