// @reads all
// @reads-reason subprocess reads at tests/pool-box-counts.test.ts: const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath),
// A box's requests are counted by the home pool as a local session's are (PoolCountsBoxSpend), read the way an operator
// reads them: the pool's kept spends (spends.db beside the limits file: its rows by provider) and the pool's status.
// A real scratch server (tests/pool-box/run.ts: the fork's SDK host, the real pool plugin, the endpoint's real
// composition over its real ssh seams with a fake ssh and instabox; a fake OpenCode Go on loopback; nothing reaches
// opencode.ai or a box). While the key's window is spent the box's request is held (the pool's 429 with a Retry-After,
// nothing sent, no spend) as a local turn is; the local turn's step, once the window resets, keeps one spend, the
// count a box's must equal. Then the box's: a streamed and a non-streamed completion each keep one spend with the same
// tokens and account (the same Model.stepEnded keeps both); a stream the box aborts before its usage arrives keeps
// none, as a local step whose tokens never arrived keeps none; a completion the provider refuses (429) keeps none.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { Config, Console, Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { describe, expect, it } from "effect-bun-test"
import { ROOT } from "../scripts/agents.ts"
import { SYNTHETIC_KEY as KEY } from "./fake-go.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { forkRuns, localTestProcess } from "./scratch.ts"

const Asked = Schema.Struct({ status: Schema.Finite, retryAfter: Schema.NullOr(Schema.String), dataLines: Schema.Finite, json: Schema.Boolean })
const Account = Schema.Struct({ load: Schema.Finite })
const Status = Schema.Struct({ "opencode-go": Schema.Struct({ accounts: Schema.Array(Account) }) })
const Seen = Schema.fromJsonString(Schema.Struct({
  residentTurn: Schema.String, local: Schema.String, opened: Schema.Struct({ ok: Schema.Boolean }),
  streamed: Asked, whole: Asked, aborted: Asked, refused: Asked, held: Asked, sentBeforeHeld: Schema.Finite, sentAfterHeld: Schema.Finite,
  start: Schema.Struct({ here: Status, resident: Status }), afterLocal: Schema.Struct({ here: Status, resident: Status }),
  afterBox: Schema.Struct({ here: Status, resident: Status }), after: Status, closed: Schema.Struct({ ok: Schema.Boolean }),
  upstream: Schema.Array(Schema.Struct({ stream: Schema.Boolean, session: Schema.String })), warnings: Schema.Array(Schema.String),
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

/**
 * Each pricing pricing of tests/pool-box/run.ts (`PRICINGS`), with what one step of the fixture's usage (100 input, 20 read
 * from the cache, 30 out) costs a local turn there: the catalog's 0, the endpoint's reported 0, and the catalog row's price.
 */
const PRICED = (100 * 0.15 + 20 * 0.003 + 30 * 0.6) / 1_000_000
/**
 * The box's first request arrives while the key's window is spent however late it is: the last case sends it this long
 * after the box opens, longer than the fixture's limited window by the wall clock, as on a loaded host.
 */
const LATE_MS = 6_000
const CASES = [
  { pricing: "catalog-zero", price: 0, late: 0 }, { pricing: "reported-zero", price: 0, late: 0 },
  { pricing: "priced", price: PRICED, late: 0 }, { pricing: "priced", price: PRICED, late: LATE_MS },
] as const

describe.skipIf(!forkRuns)("a box's requests counted by the home pool", () => {
  for (const { pricing, price, late } of CASES) it.live.layer(BunServices.layer)(`held, streamed, whole and aborted box requests keep the spends and the cost a local session's would (${pricing}, the first sent ${late} ms late)`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fork = yield* Config.String("OPENCODE_DEV")
      const search = yield* Config.String("PATH")
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "pool-box-counts-" })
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
      const child = yield* spawner.spawn(ChildProcess.make(externalInput(localTestProcess.execPath), ["--tsconfig-override", settings, matchingInput("tests/pool-box/run.ts")], {
        cwd: ROOT, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds",
        env: {
          PATH: `${bin}:${search}`, HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: data, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, TMPDIR: temp,
          OPENCODE_DISABLE_MODELS_FETCH: "1", POOL_FIXTURE_BASE: base, POOL_FIXTURE_PLUGIN: path.dirname(matchingInput("cmd/pool/package.json")),
          POOL_FIXTURE_RESULT: result, POOL_BOX_HOME: box, POOL_BOX_PRICING: pricing, POOL_BOX_LATE_MS: String(late),
        },
      }))
      const [stdout, stderr, code] = yield* Effect.all([out(child.stdout), out(child.stderr), child.exitCode], { concurrency: 3 })
      expect(Number(code), `${stdout}\n${stderr}`).toBe(0)
      const raw = yield* fs.readFileString(result)
      const seen = Schema.decodeUnknownSync(Seen)(raw)
      expect(raw).not.toContain(KEY)
      expect(seen.residentTurn).toBe("session.execution.succeeded")
      expect(seen.local).toBe("session.execution.succeeded")
      expect(seen.opened.ok).toBe(true)
      expect(seen.streamed).toMatchObject({ status: 200, dataLines: 3 })
      expect(seen.whole).toMatchObject({ status: 200, json: true })
      expect(seen.aborted.status).toBe(200)
      expect(seen.aborted.dataLines).toBeGreaterThan(0)
      expect(seen.refused.status).toBe(429)
      // Held: the box is told when to come back, and nothing went upstream for it.
      expect(seen.held.status, raw).toBe(429)
      expect(Number(seen.held.retryAfter), raw).toBeGreaterThan(0)
      expect(seen.sentAfterHeld).toBe(seen.sentBeforeHeld)
      expect(seen.upstream.slice(-4).map((each) => each.stream)).toEqual([true, false, true, true])
      expect(seen.closed.ok).toBe(true)
      // The kept spends, after the host stopped: the local step's, then one per box completion whose usage arrived,
      // each with the tokens the provider reported.
      const kept = keptSpends(path.join(base, "spends.db"))
      const row = { input: 100, cache_write: 0, cache_read: 20, output: 30 }
      expect(kept.byProvider, raw).toEqual([{ provider: "go", n: 4 }])
      expect(kept.rows).toEqual([row, row, row, row])
      expect(kept.accounts).toBe(1)
      // The operator's status line (the pool's status RPC, the account's load): one local turn and one box completion of
      // the same model and usage move it alike, each by the cost a local step of that model and usage carries.
      const load = (status: typeof Status.Type) => status["opencode-go"].accounts.reduce((total, account) => total + account.load, 0)
      // Where the work ran, each moves it by its step's price. At the resident location (the read the verifier made) neither
      // does: the load is the copy's own, each location's pool copy sums the steps it recorded (mods/pool/accounts.ts).
      const moved = (at: "here" | "resident") => ({
        byLocal: load(seen.afterLocal[at]) - load(seen.start[at]),
        byBox: load(seen.afterBox[at]) - load(seen.afterLocal[at]),
      })
      yield* Console.log(`${pricing}: status load moved: ${toJson({ here: moved("here"), resident: moved("resident") })}`)
      expect(moved("here").byLocal, toJson(moved("here"))).toBeCloseTo(price, 12)
      expect(moved("here").byBox, toJson(moved("here"))).toBeCloseTo(moved("here").byLocal, 12)
      expect(moved("resident"), toJson(moved("resident"))).toEqual({ byLocal: 0, byBox: 0 })
    }).pipe(Effect.scoped))
})
