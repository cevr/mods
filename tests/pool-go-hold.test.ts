// @reads all
// @reads-reason subprocess reads at tests/pool-go-hold.test.ts: const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath),
// A subagent on opencode-go/deepseek-v4.1-flash on a real scratch server (tests/pool-go/run.ts: the fork's SDK host,
// the real pool plugin, a fake OpenCode Go usage and model endpoint on loopback; nothing reaches opencode.ai): the
// key's rolling window is rate-limited, so the pool holds the child's turn with nothing sent, and the turn goes out by
// itself once the window resets and ends well. The status shows the key's three meters; the key is in no output.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { describe, expect, it } from "effect-bun-test"
import { ROOT } from "../scripts/agents.ts"
import { hangGuard } from "./hang-guard.ts"
import { SYNTHETIC_KEY as KEY } from "./fake-go.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { forkRuns, localTestProcess } from "./scratch.ts"

const Seen = Schema.fromJsonString(Schema.Struct({
  began: Schema.Finite, reopenAt: Schema.Finite, sent: Schema.Array(Schema.Finite), reads: Schema.Array(Schema.Finite),
  deferred: Schema.Array(Schema.Struct({ at: Schema.Finite, message: Schema.String })),
  during: Schema.Json, after: Schema.Json, status: Schema.Json, warnings: Schema.Array(Schema.String),
  outcome: Schema.String, message: Schema.String,
}))
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const out = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

describe.skipIf(!forkRuns)("OpenCode Go held at its rolling window on native OpenCode", () => {
  it.live.layer(BunServices.layer)("a subagent on opencode-go/deepseek-v4.1-flash is held while the window is rate-limited and resumes by itself", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fork = yield* Config.String("OPENCODE_DEV")
      const search = yield* Config.String("PATH")
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "pool-go-hold-" })
      const folder = (name: string) => fs.makeDirectory(path.join(base, name)).pipe(Effect.as(path.join(base, name)))
      const [home, config, data, state, cache, temp] = yield* Effect.forEach(["home", "config", "data", "state", "cache", "temp"], folder)
      const settings = scratchInput(path.join(base, "fixture-tsconfig.json"))
      const result = scratchInput(path.join(base, "result.json"))
      yield* fs.writeFileString(settings, toJson({ compilerOptions: { paths: {
        "pool-fixture-sdk": [externalInput(path.join(fork, "packages/sdk/src/effect/index.ts"))],
      } } }))
      const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath), ["--tsconfig-override", settings, matchingInput("tests/pool-go/run.ts")], {
        cwd: ROOT, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds",
        env: {
          PATH: search, HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, TMPDIR: temp,
          OPENCODE_DISABLE_MODELS_FETCH: "1", POOL_FIXTURE_BASE: base, POOL_FIXTURE_PLUGIN: path.dirname(matchingInput("cmd/pool/package.json")),
          POOL_FIXTURE_RESULT: result,
        },
      }))
      const [stdout, stderr, code] = yield* Effect.all([out(child.stdout), out(child.stderr), child.exitCode], { concurrency: 3 })
      expect(Number(code), `${stdout}\n${stderr}`).toBe(0)
      const raw = yield* fs.readFileString(result)
      const seen = Schema.decodeUnknownSync(Seen)(raw)
      // Held, never an error: the turn ended well, and nothing went out before the window reopened.
      expect(seen.outcome, raw).toBe("session.execution.succeeded")
      expect(seen.sent.filter((at) => at < seen.reopenAt)).toEqual([])
      expect(seen.sent.length).toBeGreaterThanOrEqual(1)
      expect(seen.deferred.length, raw).toBeGreaterThanOrEqual(1)
      expect(seen.deferred[0]?.message).toContain("held by the pool until")
      expect(seen.during).toMatchObject({ state: "held", hold: { providerID: "opencode-go" } })
      expect(seen.after).toEqual({})
      // The status names the key's three meters, read from the fake endpoint, a handful of reads in all.
      expect(seen.status).toMatchObject({ "opencode-go": { accounts: [{ reading: { windows: [{ name: "5h" }, { name: "7d" }, { name: "1mo" }] } }] } })
      expect(seen.reads.length).toBeLessThanOrEqual(6)
      // The key is in no output: not the status, the hold, the log lines, the process's own output.
      expect(`${raw}\n${stdout}\n${stderr}`).not.toContain(KEY)
    }).pipe(Effect.scoped), hangGuard("fork-turn"))
})
