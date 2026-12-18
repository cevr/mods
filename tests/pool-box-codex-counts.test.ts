// @reads all
// @reads-reason subprocess reads at tests/pool-box-codex-counts.test.ts: const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath),
// A box's Codex requests are counted by the home pool as a local session's are (PoolCountsBoxSpend), read the way an
// operator reads them: the pool's kept spends (spends.db beside the limits file: its rows by provider) and the pool's
// status. A real scratch server (tests/pool-box/run-codex.ts: the fork's SDK host and the real pool plugin, the
// endpoint's real composition over its real ssh seams with a fake ssh and instabox) against a fake ChatGPT backend
// (tests/fake-chatgpt.ts: its usage meter and Codex Responses route) on loopback: nothing reaches chatgpt.com or a box.
// A local turn of the model keeps one spend, the count a box's must equal. Then the box's Responses requests: a streamed
// and a whole response each keep one spend with the same tokens (uncached input, cache reads, output) and account, and
// move the account's load by what the local turn moved it (the same Model.stepEnded, at the catalog price of the same
// model, OpenCode's own source; a ChatGPT login's catalog price is none, openai.ts:446/465, and both then move it by 0);
// a stream the box aborts before its end keeps none, as a local step that never finished keeps none; the backend's 429
// keeps none, and holds the model on the only login, so the next request is the pool's own 429 with a Retry-After, sent nowhere.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { Config, Console, Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { describe, expect, it } from "effect-bun-test"
import { ROOT } from "../scripts/agents.ts"
import { PRICE, USAGE } from "./pool-box/codex.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { forkRuns, localTestProcess } from "./scratch.ts"

const Asked = Schema.Struct({ status: Schema.Finite, retryAfter: Schema.NullOr(Schema.String), dataLines: Schema.Finite, completed: Schema.Finite, json: Schema.Boolean })
const Status = Schema.Struct({ openai: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ load: Schema.Finite })) }) })
const Seen = Schema.fromJsonString(Schema.Struct({
  local: Schema.String, opened: Schema.Struct({ ok: Schema.Boolean }),
  streamed: Asked, whole: Asked, aborted: Asked, refused: Asked, held: Asked,
  start: Status, afterLocal: Status, afterBox: Status, after: Status, closed: Schema.Struct({ ok: Schema.Boolean }),
  warnings: Schema.Array(Schema.String),
  received: Schema.Array(Schema.Struct({ own: Schema.Boolean, status: Schema.Finite, stream: Schema.Boolean, originator: Schema.NullOr(Schema.String) })),
}))
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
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

describe.skipIf(!forkRuns)("a box's Codex requests counted by the home pool", () => {
  it.live.layer(BunServices.layer)("streamed, whole, aborted, refused and held box Responses requests keep the spends and the cost a local Codex turn's would", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fork = yield* Config.String("OPENCODE_DEV")
      const search = yield* Config.String("PATH")
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "pool-box-codex-" })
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
      const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath), ["--tsconfig-override", settings, matchingInput("tests/pool-box/run-codex.ts")], {
        cwd: ROOT, extendEnv: false, forceKillAfter: "3 seconds",
        env: {
          PATH: `${bin}:${search}`, HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, TMPDIR: temp,
          OPENCODE_DISABLE_MODELS_FETCH: "1", POOL_FIXTURE_BASE: base,
          POOL_FIXTURE_PLUGIN: path.dirname(matchingInput("cmd/pool/package.json")),
          POOL_FIXTURE_RESULT: result, POOL_BOX_HOME: box,
        },
      }))
      const [stdout, stderr, code] = yield* Effect.all([out(child.stdout), out(child.stderr), child.exitCode], { concurrency: 3 })
      expect(Number(code), `${stdout}\n${stderr}`).toBe(0)
      const raw = yield* fs.readFileString(result)
      const seen = Schema.decodeUnknownSync(Seen)(raw)
      expect(raw).not.toContain("synthetic-access-")
      expect(seen.local, raw).toBe("session.execution.succeeded")
      expect(seen.opened.ok).toBe(true)
      expect(seen.streamed, raw).toMatchObject({ status: 200, completed: 1 })
      expect(seen.whole, raw).toMatchObject({ status: 200, json: true })
      expect(seen.aborted.status).toBe(200)
      expect(seen.aborted.dataLines).toBeGreaterThan(0)
      expect(seen.aborted.completed).toBe(0)
      // The backend's refusal reaches the box as its 429.
      expect(seen.refused.status, raw).toBe(429)
      // Held: the box is told when to come back, and nothing went upstream for it.
      expect(seen.held.status, raw).toBe(429)
      expect(Number(seen.held.retryAfter), raw).toBeGreaterThan(0)
      expect(seen.closed.ok).toBe(true)
      // What reached the fake, each signed with the one login (else it answers 401): the local turn's, then the box's
      // four, the box's shaped at home as the fork shapes a local one (originator); the held one never left.
      expect(seen.received.map((each) => [each.own, each.status, each.stream]), raw).toEqual([
        [true, 200, true], [true, 200, true], [true, 200, false], [true, 200, true], [true, 429, true],
      ])
      expect(seen.received.slice(1).map((each) => each.originator)).toEqual(["opencode", "opencode", "opencode", "opencode"])
      // The kept spends, after the host stopped: the local step's, then one per box response that ended, each with the
      // tokens the backend reported.
      const kept = keptSpends(path.join(base, "spends.db"))
      const cached = USAGE.input_tokens_details.cached_tokens
      const row = { input: USAGE.input_tokens - cached, cache_write: 0, cache_read: cached, output: USAGE.output_tokens }
      expect(kept.byProvider, raw).toEqual([{ provider: "chatgpt", n: 3 }])
      expect(kept.rows).toEqual([row, row, row])
      expect(kept.accounts).toBe(1)
      // The operator's status line: one local turn and one box response of the same model and usage move it alike, by the
      // catalog's price of that usage.
      const load = (status: typeof Status.Type) => status.openai.accounts.reduce((total, each) => total + each.load, 0)
      const moved = { byLocal: load(seen.afterLocal) - load(seen.start), byBox: load(seen.afterBox) - load(seen.afterLocal), byRest: load(seen.after) - load(seen.afterBox) }
      yield* Console.log(`openai: status load moved: ${toJson(moved)}; price ${PRICE}`)
      expect(moved.byLocal, toJson(moved)).toBeCloseTo(PRICE, 12)
      expect(moved.byBox, toJson(moved)).toBeCloseTo(moved.byLocal, 12)
      expect(moved.byRest, toJson(moved)).toBeCloseTo(moved.byLocal, 12)
    }).pipe(Effect.scoped))
})
