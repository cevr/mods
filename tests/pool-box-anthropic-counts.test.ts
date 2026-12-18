// @reads all
// @reads-reason subprocess reads at tests/pool-box-anthropic-counts.test.ts: const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath),
// A box's Anthropic requests are counted by the home pool as a local session's are (PoolCountsBoxSpend), read the way an
// operator reads them: the pool's kept spends (spends.db beside the limits file: its rows by provider) and the pool's
// status. A real scratch server (tests/pool-box/run-anthropic.ts: the fork's SDK host, the real Anthropic auth plugin
// and pool plugin, the endpoint's real composition over its real ssh seams with a fake ssh and instabox) against the
// fake Anthropic API (tests/fake-anthropic.ts) on loopback: nothing reaches Anthropic or a box. A local turn of Opus
// keeps one spend, the count a box's must equal. Then the box's Messages requests: a streamed and a whole message each
// keep one spend with the same tokens (uncached input, cache reads, cache writes, output) and account, and move the
// account's load by what the local turn moved it (the same Model.stepEnded, at the catalog price of the same model: a
// Claude login reports no charge); a stream the box aborts before its end keeps none, as a local step that never
// finished keeps none; a plan limit's 429 keeps none, and holds the only login, so the next request is the pool's own
// 429 with a Retry-After, sent nowhere.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { Clock, Config, Console, Effect, FileSystem, Match, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { describe, expect, it } from "effect-bun-test"
import { ROOT } from "../scripts/agents.ts"
import { fakeAccount, startFakeAnthropic, type FakeRequestInfo } from "./fake-anthropic.ts"
import { REFUSE, SLOW, USAGE } from "./pool-box/anthropic.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { forkRuns, localTestProcess } from "./scratch.ts"

const HOUR = 3_600_000
const Asked = Schema.Struct({ status: Schema.Finite, retryAfter: Schema.NullOr(Schema.String), dataLines: Schema.Finite, messageStops: Schema.Finite, json: Schema.Boolean })
const Status = Schema.Struct({ anthropic: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ load: Schema.Finite })) }) })
const Seen = Schema.fromJsonString(Schema.Struct({
  local: Schema.String, opened: Schema.Struct({ ok: Schema.Boolean }),
  streamed: Asked, whole: Asked, aborted: Asked, refused: Asked, held: Asked,
  start: Status, afterLocal: Status, afterBox: Status, after: Status, closed: Schema.Struct({ ok: Schema.Boolean }),
  warnings: Schema.Array(Schema.String),
}))
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const bodyText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const out = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** The operator's read of the kept spends: rows by provider, and each row's tokens (spends.db, read only). */
const keptSpends = (file: string) => {
  const db = new Database(file, { readonly: true })
  const byProvider = db.query<{ provider: string; n: number }, []>("SELECT provider, count(*) AS n FROM spends GROUP BY provider").all()
  const rows = db.query<{ input: number; cache_write: number; cache_read: number; output: number }, []>("SELECT input, cache_write, cache_read, output FROM spends ORDER BY at").all()
  const accounts = db.query<{ account: string }, []>("SELECT DISTINCT account FROM spends").all()
  db.close()
  return { byProvider, rows, accounts: accounts.length }
}

/**
 * What one step of the fake's usage (100 uncached in, 20 cache reads, 40 cache writes, 10 out) costs a local turn of
 * claude-opus-4-8 at the built-in catalog's price (USD per million: input 5, cache read 0.5, cache write 6.25, output 25).
 */
const PRICE = (100 * 5 + 20 * 0.5 + 40 * 6.25 + 10 * 25) / 1_000_000

describe.skipIf(!forkRuns)("a box's Anthropic requests counted by the home pool", () => {
  it.live.layer(BunServices.layer)("streamed, whole, aborted, refused and held box Messages requests keep the spends and the cost a local Opus turn's would", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fork = yield* Config.String("OPENCODE_DEV")
      const search = yield* Config.String("PATH")
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "pool-box-anthropic-" })
      const folder = (name: string) => fs.makeDirectory(path.join(base, name)).pipe(Effect.as(path.join(base, name)))
      const home = yield* folder("home")
      const config = yield* folder("config")
      const data = yield* folder("data")
      const state = yield* folder("state")
      const cache = yield* folder("cache")
      const temp = yield* folder("temp")
      const bin = yield* folder("bin")
      const box = yield* folder("box")
      for (const [name, script] of [["ssh", "tests/pool-box/ssh.ts"], ["instabox", "tests/pool-box/instabox.ts"]] as const) {
        yield* fs.writeFileString(path.join(bin, name), `#!/bin/sh\nexec ${externalInput(localTestProcess.execPath)} ${matchingInput(script)} "$@"\n`)
        yield* fs.chmod(path.join(bin, name), 0o755)
      }
      const settings = scratchInput(path.join(base, "fixture-tsconfig.json"))
      const result = scratchInput(path.join(base, "result.json"))
      yield* fs.writeFileString(settings, toJson({ compilerOptions: { paths: {
        "pool-fixture-sdk": [externalInput(path.join(fork, "packages/sdk/src/effect/index.ts"))],
      } } }))
      const account = fakeAccount()
      const resetAt = (yield* Clock.currentTimeMillis) + 3 * HOUR
      const asks = (request: FakeRequestInfo, words: string) => bodyText(request.body).includes(words)
      const fake = yield* Effect.acquireRelease(
        Effect.sync(() => startFakeAnthropic({
          accounts: { first: account },
          script: (request) => Match.value(asks(request, REFUSE)).pipe(
            Match.when(true, () => ({ kind: "usage-429" as const, claim: "five_hour" as const, resetAt })),
            Match.orElse(() => ({ kind: "ok" as const, text: "ok", usage: USAGE })),
          ),
          stalls: (request) => asks(request, SLOW),
        })),
        (started) => Effect.promise(() => started.stop()),
      )
      const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath), ["--tsconfig-override", settings, matchingInput("tests/pool-box/run-anthropic.ts")], {
        cwd: ROOT, extendEnv: false, forceKillAfter: "3 seconds",
        // The login's tokens go in on stdin, never in argv or a file.
        stdin: Stream.make(new TextEncoder().encode(toJson({ access: account.access, refresh: account.refresh }))),
        env: {
          PATH: `${bin}:${search}`, HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, TMPDIR: temp,
          OPENCODE_DISABLE_MODELS_FETCH: "1", ANTHROPIC_BASE_URL: fake.url, POOL_FIXTURE_BASE: base,
          POOL_FIXTURE_PLUGIN: path.dirname(matchingInput("cmd/pool/package.json")), POOL_FIXTURE_AUTH: path.dirname(matchingInput("cmd/anthropic-auth/package.json")),
          POOL_FIXTURE_RESULT: result, POOL_BOX_HOME: box,
        },
      }))
      const [stdout, stderr, code] = yield* Effect.all([out(child.stdout), out(child.stderr), child.exitCode], { concurrency: 3 })
      expect(Number(code), `${stdout}\n${stderr}`).toBe(0)
      const raw = yield* fs.readFileString(result)
      const seen = Schema.decodeUnknownSync(Seen)(raw)
      for (const token of [account.access, account.refresh]) {
        expect(raw).not.toContain(token)
        expect(stdout + stderr).not.toContain(token)
      }
      expect(seen.local).toBe("session.execution.succeeded")
      expect(seen.opened.ok).toBe(true)
      expect(seen.streamed, raw).toMatchObject({ status: 200, messageStops: 1 })
      expect(seen.whole, raw).toMatchObject({ status: 200, json: true })
      expect(seen.aborted.status).toBe(200)
      expect(seen.aborted.dataLines).toBeGreaterThan(0)
      expect(seen.aborted.messageStops).toBe(0)
      // The plan limit's refusal reaches the box as the provider's 429.
      expect(seen.refused.status, raw).toBe(429)
      // Held: the box is told when to come back, and nothing went upstream for it.
      expect(seen.held.status, raw).toBe(429)
      expect(Number(seen.held.retryAfter), raw).toBeGreaterThan(0)
      expect(seen.closed.ok).toBe(true)
      // What reached the fake: the local turn's (it offers tools), then the box's four, each on the one login; the held
      // one never left.
      const turns = fake.received.filter((request) => request.path === "/v1/messages")
      expect(turns.map((request) => [request.account, request.status, request.tools > 0]), toJson(turns.map((request) => request.status))).toEqual([
        ["first", 200, true], ["first", 200, false], ["first", 200, false], ["first", 200, false], ["first", 429, false],
      ])
      // The kept spends, after the host stopped: the local step's, then one per box message that ended, each with the
      // tokens the provider reported.
      const kept = keptSpends(path.join(base, "spends.db"))
      const row = { input: USAGE.input, cache_write: USAGE.write, cache_read: USAGE.read, output: 10 }
      expect(kept.byProvider, raw).toEqual([{ provider: "anthropic", n: 3 }])
      expect(kept.rows).toEqual([row, row, row])
      expect(kept.accounts).toBe(1)
      // The operator's status line: one local turn and one box message of the same model and usage move it alike, by the
      // catalog's price of that usage.
      const load = (status: typeof Status.Type) => status.anthropic.accounts.reduce((total, each) => total + each.load, 0)
      // The rest (the whole message, the aborted stream, the refusal, the hold) move it by the one message that ended:
      // each step is counted once, and one that never ended or never went is counted as nothing.
      const moved = { byLocal: load(seen.afterLocal) - load(seen.start), byBox: load(seen.afterBox) - load(seen.afterLocal), byRest: load(seen.after) - load(seen.afterBox) }
      yield* Console.log(`anthropic: status load moved: ${toJson(moved)}; price ${PRICE}`)
      expect(moved.byLocal, toJson(moved)).toBeCloseTo(PRICE, 12)
      expect(moved.byBox, toJson(moved)).toBeCloseTo(moved.byLocal, 12)
      expect(moved.byRest, toJson(moved)).toBeCloseTo(moved.byLocal, 12)
    }).pipe(Effect.scoped))
})
