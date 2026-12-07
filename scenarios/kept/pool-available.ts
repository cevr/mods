// An orchestrator reads the pool before it starts a subagent: on a host whose OpenCode Go key's rolling 5-hour window is
// rate-limited, tools.pool_available says the Go model is held, with the same reopening a start of it then gets, and a
// second call inside the minute is the same answer (built once). The answer is short, names no key, and the tool's entry
// in the tool list is small. The usage endpoint is the fake beside the scripted model (tests/fake-go.ts).
// Then agy, on the fake agy with one cold login (width 4, as agy-width has it): four starts run, and pool_available,
// asked as the fifth would start, says agy is held (the acp-agent plugin's own decision, not the pool's gate alone),
// with the until the fifth start then gets, and never the login's label. The server is started again as the other
// scenarios have it after.
import { Database } from "bun:sqlite"
import { Clock, Context, DateTime, Effect, FileSystem, Match, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { formatNotificationTime } from "../../decider/notification-time.ts"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { NOT_ANSWERING } from "../../mods/pool/available.ts"
import { startFakeChatGPT } from "../../tests/fake-chatgpt.ts"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../../tests/fake-go.ts"
import { cell, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH, listener, portOf } from "../runner/server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = `opencode-go/${GO_FLASH}`
/** The fake agy's usage sample with its reset times moved into the future: a cold login, read and under its line. */
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))
/** Login labels and synthetic credentials planted to be looked for: the answer must never carry any of them. */
const LABEL = "owner-login-7f3e9c"
const CLAUDE_LABEL = "owner-claude-7f3e9c"
const GO_KEY_TWO = "synthetic-go-key-beta-8e4c"
const CHATGPT_ACCESS = "synthetic-chatgpt-access-6a2b"
const CHATGPT_ACCOUNT = "fixture-avail-openai"
/** The plugin storage prefix for `dotfiles-opencode.pool` in OpenCode's `kv` table. */
const POOL_KV_PREFIX = "plugin:0064006f007400660069006c00650073002d006f00700065006e0063006f00640065002e0070006f006f006c:"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const StoreOauth = Schema.TaggedStruct("Oauth", {
  type: Schema.Literal("oauth"),
  access: Schema.String,
  refresh: Schema.String,
  expires: Schema.Finite,
  metadata: Schema.Struct({ owner: Schema.Literal("store") }),
})
const encodeStoreOauth = Schema.encodeSync(Schema.fromJsonString(StoreOauth))
const claudeName = (index: number) => Match.value(index).pipe(Match.when(1, () => CLAUDE_LABEL), Match.orElse((n) => `fake-claude-0${n}`))
const claudeModel = (index: number) => Match.value(index % 2 === 0).pipe(Match.when(true, () => "claude-opus-4-6"), Match.orElse(() => "claude-sonnet-4-6"))
const ASK = `tools.pool_available({ models: [${quote(MODEL)}] }).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`

export const poolAvailable: Scenario = {
  name: "pool-available",
  covers: ["mods/pool/", "cmd/pool/", "tests/fake-go.ts"],
  always: false,
  server: true,
  limitMinutes: 10,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    yield* server.restart({ ...DEFAULT_KNOBS, goUsage: server.go.url })
    const began = yield* Clock.currentTimeMillis
    const reopenAt = began + 20 * 60_000
    yield* server.go.set({ rolling: { status: "rate-limited", percent: 100, resetsAt: reopenAt }, weekly: meter(10, began + 3 * DAY), monthly: meter(5, began + 20 * DAY) })
    const signed = yield* server.post("/api/credential", { integrationID: "opencode-go", activate: true, value: { type: "key", key: SYNTHETIC_KEY } }).pipe(
      Effect.map(() => "ok"),
      Effect.catch((failure) => Effect.succeed(`ERR ${failure.reason}`)),
    )
    const parent = yield* session(server)
    // A start reads the meter first (the tool never does): one start, then the tool, then the start it describes.
    const start = (mark: string) => Effect.map(
      cell(server, parent, printed(mark, `tools.subagent({ agent: "worker", model: ${quote(MODEL)}, description: "Go worker (lane: ${server.project})", prompt: "say hi" }).then((h) => h.sessionID, (e) => "ERR " + e.message)`), mark),
      (said) => Option.getOrElse(said, () => "no answer"),
    )
    const first = yield* start("GO1")
    const ask = (mark: string) => Effect.map(cell(server, parent, printed(mark, ASK), mark), (said) => Option.getOrElse(said, () => ""))
    const answer = yield* ask("AVAIL1")
    const again = yield* ask("AVAIL2")
    const child = yield* start("GO2")
    // A start the pace holds is latched (orchestrate tool-call.ts: the Sabbath or the pace holds a new subagent as a latch).
    const phase = Effect.map(
      cell(server, parent, printed("GOPHASE", `tools.subagent.handle(${quote(child)}).then((h) => h.refresh()).then((h) => [h.state, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" "))`), "GOPHASE"),
      (said) => Option.getOrElse(said, () => ""),
    )
    const second = (yield* until(phase, (text) => /held|latched/i.test(text), 60_000)).value
    const cost = Option.getOrElse(yield* cell(server, parent, printed("DOCS", 'Promise.resolve(tools.docs("pool_available")).then((d) => (typeof d === "string" ? d : JSON.stringify(d)).length)'), "DOCS"), () => "")
    const line = answer.split(/\\n|\n/).find((each) => each.includes(`${MODEL}:`)) ?? ""
    const asOf = (text: string) => /as of ([^(]*)\(/.exec(text)?.[1] ?? "none"
    const goLogs = yield* server.logs

    // ===== agy: one cold login on the fake agy
    const fs = yield* FileSystem.FileSystem
    const root = server.home.replace(/\/home$/, "")
    const logins = root + "/agy-logins"
    const agyParent = server.home + "/.local/state/opencode-agy"
    const bun = process.execPath
    const wire = Effect.gen(function* () {
      yield* fs.makeDirectory(root + "/bin", { recursive: true })
      yield* fs.writeFileString(root + "/usage.json", usageAt(began) + "\n")
      yield* fs.writeFileString(root + "/bin/agy", `#!/bin/sh\nif [ "$1" = usage ]; then if [ -e "$HOME/.gemini/antigravity-cli/fake-agy-signed-in" ]; then cat '${root}/usage.json'; exit 0; fi; echo "Error: Please sign in to view account usage." >&2; exit 1; fi\nexec '${bun}' '${server.tree}/opencode/scenarios/fake-agy.ts' "$@"\n`)
      yield* fs.chmod(root + "/bin/agy", 0o755)
      yield* fs.makeDirectory(server.home + "/.local/state", { recursive: true })
      yield* fs.remove(agyParent, { recursive: true, force: true })
      yield* fs.symlink(logins, agyParent)
      yield* fs.makeDirectory(`${logins}/${LABEL}/.gemini/antigravity-cli`, { recursive: true })
      yield* fs.writeFileString(`${logins}/${LABEL}/.gemini/antigravity-cli/fake-agy-signed-in`, "")
    }).pipe(Effect.orDie)
    yield* server.restart({ ...DEFAULT_KNOBS }, wire)
    const lead = yield* session(server)
    let reads = 0
    const status = Effect.suspend(() => { const each = `ST_${++reads}`; return Effect.map(cell(server, lead, printed(each, 'tools.pool_push({ action: "status" })'), each, 60_000), (said) => plain(Option.getOrElse(said, () => ""))) })
    const read = yield* until(status, (text) => /antigravity · width [1-9]/.test(text), 90_000)
    const agyStart = (mark: string) => Effect.map(
      cell(server, lead, printed(mark, `tools.subagent({ agent: "agy", description: "${mark} (lane: /nonexistent/loop-probe-x/agy)", prompt: "HANG ${mark}" }).then((h) => [h.sessionID, h.observation?.phase?._tag ?? "none", h.observation?.phase?.until ?? h.observation?.phase?.retryAt ?? ""].join(" "), (e) => "ERR " + e.message)`), mark, 120_000),
      (said) => Option.getOrElse(said, () => ""),
    )
    const four = yield* Effect.forEach(["AGY1", "AGY2", "AGY3", "AGY4"], agyStart)
    const agyAnswer = Option.getOrElse(yield* cell(server, lead, printed("AVAGY", `tools.pool_available({}).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`), "AVAGY"), () => "")
    const fifth = yield* agyStart("AGY5")
    const agyLine = agyAnswer.split(/\\n|\n/).find((each) => each.startsWith("agy")) ?? ""
    const fifthUntil = Number(fifth.split(" ")[2] ?? "NaN")
    // The answer says its time to the second, built a moment before the fifth start: the same until within 5 s.
    const near = Array.from({ length: 11 }, (_, n) => formatNotificationTime(fifthUntil + (n - 5) * 1_000))
    // ===== multi-pool real-host scale: 7 fake Claude store logins + 1 fake OpenAI + 2 fake Go keys + agy,
    // with multi-day usage history, spends.db rows, and 60 completed subagents (cold right after restart AND warm).
    const chatgpt = yield* Effect.acquireRelease(Effect.sync(() => startFakeChatGPT()), (fake) => Effect.promise(() => fake.stop()))
    const multiGo = fakeGo()
    const multiNow = yield* Clock.currentTimeMillis
    multiGo.accounts.set(SYNTHETIC_KEY, { rolling: meter(15, multiNow + 3 * HOUR), weekly: meter(10, multiNow + 3 * DAY), monthly: meter(5, multiNow + 20 * DAY) })
    multiGo.accounts.set(GO_KEY_TWO, { rolling: meter(25, multiNow + 4 * HOUR), weekly: meter(12, multiNow + 4 * DAY), monthly: meter(6, multiNow + 21 * DAY) })
    chatgpt.accounts.set(CHATGPT_ACCOUNT, { access: CHATGPT_ACCESS, fiveHour: 12, weekly: 18, fiveHourResetAt: multiNow + 3 * HOUR, weeklyResetAt: multiNow + 4 * DAY, credits: [] })
    const fakeEndpoints = yield* listener.pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "multi-pool fake endpoints", reason: cause.message })))
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest
        if (req.url.startsWith(USAGE_PATH)) {
          const auth = Option.getOrElse(Option.fromUndefinedOr(req.headers.authorization), () => "")
          return HttpServerResponse.fromWeb(yield* multiGo.serve({ path: USAGE_PATH, method: req.method, authorization: auth }, yield* Clock.currentTimeMillis))
        }
        if (req.url.includes("/api/oauth/usage")) {
          const now = yield* Clock.currentTimeMillis
          return yield* HttpServerResponse.json({
            five_hour: { utilization: 18, resets_at: isoAt(now + 3 * HOUR) },
            seven_day: { utilization: 32, resets_at: isoAt(now + 4 * DAY) },
            seven_day_sonnet: { utilization: 20, resets_at: isoAt(now + 4 * DAY) },
            seven_day_opus: { utilization: 25, resets_at: isoAt(now + 4 * DAY) },
          })
        }
        return yield* HttpServerResponse.json({ access_token: "synthetic-claude-refreshed", refresh_token: "synthetic-claude-refresh", expires_in: 8 * 3600 })
      }).pipe(Effect.orDie),
    ).pipe(Effect.provideContext(fakeEndpoints))
    const epPort = portOf(Context.get(fakeEndpoints, HttpServer.HttpServer))
    const claudeDir = `${server.home}/.local/share/opencode-prime/pool-auth`
    const claudeSlots = `${claudeDir}/.slots/anthropic`
    const multiKnobs = {
      ...DEFAULT_KNOBS,
      goUsage: `http://127.0.0.1:${epPort}${USAGE_PATH}`,
      chatgptUsage: `${chatgpt.url}/backend-api/wham/usage`,
      claudeStore: { dir: claudeDir, tokenURL: `http://127.0.0.1:${epPort}/v1/oauth/token`, baseUrl: `http://127.0.0.1:${epPort}` },
    }
    const seedMultiPool = Effect.gen(function* () {
      yield* fs.makeDirectory(claudeSlots, { recursive: true })
      const now = yield* Clock.currentTimeMillis
      for (let i = 1; i <= 7; i += 1) {
        const name = claudeName(i)
        yield* fs.writeFileString(
          `${claudeSlots}/${name}`,
          encodeStoreOauth(StoreOauth.make({ type: "oauth", access: `synthetic-claude-access-${i}`, refresh: `synthetic-claude-refresh-${i}`, expires: now + 8 * HOUR, metadata: { owner: "store" } })),
        )
      }
      yield* fs.makeDirectory(`${server.home}/.local/state/opencode-pool`, { recursive: true })
      // Seed realistic multi-day spends.db + opencode.db kv usage & 60 completed subagents while server is stopped.
      yield* Effect.sync(() => {
        const spendsPath = `${server.home}/.local/state/opencode-pool/spends.db`
        const spendsDb = new Database(spendsPath)
        spendsDb.run("CREATE TABLE IF NOT EXISTS spends (id TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, family TEXT NOT NULL, at INTEGER NOT NULL, input INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL)")
        const insSpend = spendsDb.prepare("INSERT OR REPLACE INTO spends (id, provider, account, family, at, input, cache_write, cache_read, output, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        spendsDb.transaction(() => {
          for (let a = 1; a <= 7; a += 1) {
            const acct = `store:${claudeName(a)}`
            for (let i = 0; i < 500; i += 1) {
              const at = now - (500 - i) * 20 * 60_000
              insSpend.run(`sp-anth-${a}-${i}`, "anthropic", acct, claudeModel(i), at, 5000, 10000, 50000, 2000, 67000)
            }
          }
        })()
        spendsDb.close()
        const ocDb = new Database(`${server.home}/.local/share/opencode/opencode.db`)
        const insKv = ocDb.prepare("INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)")
        ocDb.transaction(() => {
          for (let a = 1; a <= 7; a += 1) {
            const acct = `store:${claudeName(a)}`
            for (const win of ["5h", "7d"]) {
              for (let i = 0; i < 400; i += 1) {
                const at = now - (400 - i) * 30 * 60_000
                const used = Number((0.05 + (i % 80) * 0.01).toFixed(3))
                const resetsAt = at + 4 * DAY
                const key = `${POOL_KV_PREFIX}usage/anthropic/${encodeURIComponent(acct)}/${encodeURIComponent(win)}/${at}/${used}/${resetsAt}`
                insKv.run(key, encodeJson({ provider: "anthropic", account: acct, window: win, at, reading: { used, resetsAt } }), at, at)
              }
            }
          }
          for (let j = 0; j < 60; j += 1) {
            const sid = `ses_hist_done_${j}`
            const at = now - (60 - j) * 10 * 60_000
            const model = claudeModel(j)
            insKv.run(`${POOL_KV_PREFIX}fleet/start/${String(at).padStart(15, "0")}/job-${j}`, encodeJson({ at, providerID: "anthropic", model, sessionID: sid }), at, at)
            insKv.run(`${POOL_KV_PREFIX}fleet/completed/${encodeURIComponent(sid)}`, encodeJson({ at: at + 60_000, messageIDs: [`sp-anth-${(j % 7) + 1}-${400 + j}`] }), at + 60_000, at + 60_000)
          }
        })()
        ocDb.close()
      })
    }).pipe(Effect.orDie)
    yield* server.restart(multiKnobs, seedMultiPool)
    yield* server.post("/api/credential", { integrationID: "opencode-go", label: "go-beta", activate: false, value: { type: "key", key: GO_KEY_TWO } }).pipe(Effect.ignore)
    yield* server.post("/api/credential", { integrationID: "openai", label: "openai-main", activate: true, value: { type: "oauth", methodID: "chatgpt-browser", access: CHATGPT_ACCESS, refresh: "synthetic-refresh", expires: multiNow + 30 * DAY, metadata: { accountID: CHATGPT_ACCOUNT } } }).pipe(Effect.ignore)
    // Restart once more so the cold call sees all 4 providers already configured on disk!
    yield* server.restart(multiKnobs)
    const multiLead = yield* session(server)
    const MULTI_MODELS = ["anthropic/claude-opus-4-6", "anthropic/claude-sonnet-4-6", "anthropic/claude-haiku-4-5", "openai/gpt-5.4", MODEL]
    const askMulti = (mark: string) =>
      Effect.map(
        cell(server, multiLead, printed(mark, `tools.pool_available({ models: ${encodeJson(MULTI_MODELS)} }).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`), mark),
        (said) => Option.getOrElse(said, () => ""),
      )
    // Cold call right after restart: answers within budget for every provider (never NOT_ANSWERING).
    const multiCold = yield* askMulti("MULTICOLD")
    // Pace with dispatch on all 3 pools so all 7 Claude + 1 OpenAI + 2 Go logins are inventoried and read.
    for (const providerID of ["anthropic", "openai", "opencode-go"]) {
      yield* server.postAt(server.project, "/api/rpc/dotfiles-opencode.pool/pace", { input: { providerID, dispatch: true } }).pipe(Effect.ignore)
    }
    // Warm call with 60 completed jobs + 5,600 usage rows + 3,500 spends + 7 Claude + 1 OpenAI + 2 Go + agy:
    // MUST answer within 1 s (never NOT_ANSWERING), must immediately invalidate the cold cache, and must name no label/key!
    const multiWarm = yield* askMulti("MULTIWARM")

    const logs = goLogs + (yield* server.logs)
    const cleanupMulti = Effect.gen(function* () {
      yield* fs.remove(agyParent, { recursive: true, force: true }).pipe(Effect.ignore)
      yield* fs.remove(claudeDir, { recursive: true, force: true }).pipe(Effect.ignore)
    })
    yield* server.restart({ ...DEFAULT_KNOBS }, cleanupMulti)
    return outcomeOf([
      [signed === "ok", `the synthetic key signs in to opencode-go (${signed.slice(0, 200)})`],
      [/: held until /.test(line), `the tool says ${MODEL} is held, with until when ("${line.slice(0, 300)}")`],
      [/held|latched/i.test(second), `a start of it is then held (latched) too ("${second.slice(0, 240)}")`],
      [asOf(answer) !== "none" && asOf(answer) === asOf(again), `a second call inside the minute is the same build (as of ${asOf(answer)} / ${asOf(again)})`],
      [answer.length > 0 && answer.length < 1_500, `the answer is short (${answer.length} characters)`],
      [!answer.includes(SYNTHETIC_KEY) && !logs.includes(SYNTHETIC_KEY), "the key is in no answer or log line"],
      [read.held, `the agy login is read and has a width (${read.value.split("\n").filter((each) => each.includes("antigravity")).join(" / ").slice(0, 300)})`],
      [four.every((each) => each.startsWith("ses_") && !each.includes("Held") && !each.includes("Latched")), `four agy starts run (${four.join(" | ").slice(0, 400)})`],
      [agyLine.startsWith("agy (gemini): held until "), `pool_available then says agy is held, as the plugin's own start decides it ("${agyLine.slice(0, 400)}")`],
      [/ses_\S+ (Held|Latched)/.test(fifth), `the fifth agy start is held (${fifth.slice(0, 200)})`],
      [Number.isFinite(fifthUntil) && near.some((text) => agyLine.includes(`held until ${text}:`)), `with the until the fifth start gets (${Option.getOrElse(Option.map(Option.liftPredicate(fifthUntil, Number.isFinite), formatNotificationTime), () => "none")})`],
      [!agyAnswer.includes(LABEL), "the agy answer never carries the login's label"],
      [multiCold.includes("as of ") && !multiCold.includes(NOT_ANSWERING), `cold call right after restart answers within budget ("${multiCold.slice(0, 300)}")`],
      [multiWarm.includes("as of ") && !multiWarm.includes(NOT_ANSWERING), `warm multi-pool call with 60 completed jobs + multi-day history answers within budget ("${multiWarm.slice(0, 400)}")`],
      [multiWarm.includes("anthropic: 7/7 logins usable") && multiWarm.includes("openai: 1/1 logins usable") && multiWarm.includes("opencode-go: 2/2 logins usable") && multiWarm.includes("agy"), `warm multi-pool answer covers all 7 Claude, 1 OpenAI, 2 Go, and agy ("${multiWarm.slice(0, 500)}")`],
      [!multiWarm.includes(CLAUDE_LABEL) && !multiWarm.includes(LABEL) && !multiWarm.includes(GO_KEY_TWO) && !multiWarm.includes(CHATGPT_ACCESS), "multi-pool answer never carries any login label, key, or token"],
    ], [`note: multi cold: ${multiCold.slice(0, 800)}`, `note: multi warm: ${multiWarm.slice(0, 1_000)}`, `note: agy answer: ${agyAnswer.slice(0, 1_500)}`, `note: fifth agy start: ${fifth.slice(0, 300)}`, `note: answer: ${answer.slice(0, 1_500)}`, `note: first start: ${first.slice(0, 300)}`, `note: second start's phase: ${second.slice(0, 300)}`, `note: tools.docs size: ${cost}`])
  }),
}
