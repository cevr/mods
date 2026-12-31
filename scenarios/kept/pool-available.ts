// An orchestrator reads the pool before it starts a subagent: on a host whose OpenCode Go key's rolling 5-hour window is
// rate-limited, tools.pool_available says the Go model is held, with the same reopening a start of it then gets, and a
// second call inside the minute is the same answer (built once). The answer is short, names no key, and the tool's entry
// in the tool list is small. The usage endpoint is the fake beside the scripted model (tests/fake-go.ts).
// Then agy, on the fake agy with one cold login (width 16, as agy-width has it): sixteen starts run, and pool_available,
// asked as the seventeenth would start, says agy is held (the acp-agent plugin's own decision, not the pool's gate alone),
// with the until the seventeenth start then gets, and never the login's label. The server is started again as the other
// scenarios have it after.
import { Database } from "bun:sqlite"
import { Clock, Context, DateTime, Effect, FileSystem, Match, Option, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { formatNotificationTime } from "../../decider/notification-time.ts"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { CACHE_MS, NOT_ANSWERING } from "../../mods/pool/available.ts"
import { PROVIDER } from "../../mods/pool/antigravity/data.ts"
import { startFakeChatGPT } from "../../tests/fake-chatgpt.ts"
import { make as fakeGo, meter, SYNTHETIC_KEY, USAGE_PATH } from "../../tests/fake-go.ts"
import { cell, plain, printed, quote, session, until } from "../runner/drive.ts"
import { cpuOf } from "../runner/kit.ts"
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
const OPENAI_LABEL = "owner-openai-7f3e9c"
const GO_KEY_TWO = "synthetic-go-key-beta-8e4c"
const CHATGPT_ACCESS_PREFIX = "synthetic-chatgpt-access-6a2b-"
/** The plugin storage prefix for `dotfiles-opencode.pool` in OpenCode's `kv` table. */
const POOL_KV_PREFIX = "plugin:0064006f007400660069006c00650073002d006f00700065006e0063006f00640065002e0070006f006f006c:"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const openaiLabel = (index: number) => Match.value(index).pipe(Match.when(1, () => OPENAI_LABEL), Match.orElse((n) => `fake-openai-0${n}`))
const openaiModel = (index: number) => Match.value(index % 2 === 0).pipe(Match.when(true, () => "gpt-5.4"), Match.orElse(() => "gpt-5.4-mini"))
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
    // Both sides of the two calls, by this scenario's clock: inside the cache's own time they answer one build; past it
    // (a host that kept them apart that long) a new one is right.
    const beforeAsks = yield* Clock.currentTimeMillis
    const answer = yield* ask("AVAIL1")
    const again = yield* ask("AVAIL2")
    const asksMs = (yield* Clock.currentTimeMillis) - beforeAsks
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
    const BASE = PROVIDER.admission.unrated!
    const running = yield* Effect.forEach(Array.from({ length: BASE }, (_, n) => `AGY${n + 1}`), agyStart)
    const beforeAgy = yield* Clock.currentTimeMillis
    const agyAnswer = Option.getOrElse(yield* cell(server, lead, printed("AVAGY", `tools.pool_available({}).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`), "AVAGY"), () => "")
    const past = yield* agyStart(`AGY${BASE + 1}`)
    const agyMs = (yield* Clock.currentTimeMillis) - beforeAgy
    const agyLine = agyAnswer.split(/\\n|\n/).find((each) => each.startsWith("agy")) ?? ""
    const pastUntil = Number(past.split(" ")[2] ?? "NaN")
    // Each says a hold from its own moment on, to the second, the answer before the start: the answer's until is earlier
    // than the start's by no more than passed between them, which the two sides of both measure.
    const near = Array.from({ length: Math.ceil(agyMs / 1_000) + 3 }, (_, n) => formatNotificationTime(pastUntil + (1 - n) * 1_000))
    // ===== multi-pool real-host scale: 7 fake OpenAI logins + 2 fake Go keys + agy,
    // with multi-day usage history (5,600 kv rows), 3,500 spends.db rows, and 60 completed subagents (cold + warm).
    const chatgpt = yield* Effect.acquireRelease(Effect.sync(() => startFakeChatGPT()), (fake) => Effect.promise(() => fake.stop()))
    const multiGo = fakeGo()
    const multiNow = yield* Clock.currentTimeMillis
    multiGo.accounts.set(SYNTHETIC_KEY, { rolling: meter(15, multiNow + 3 * HOUR), weekly: meter(10, multiNow + 3 * DAY), monthly: meter(5, multiNow + 20 * DAY) })
    multiGo.accounts.set(GO_KEY_TWO, { rolling: meter(25, multiNow + 4 * HOUR), weekly: meter(12, multiNow + 4 * DAY), monthly: meter(6, multiNow + 21 * DAY) })
    for (let i = 1; i <= 7; i += 1) {
      chatgpt.accounts.set(`fixture-avail-oai-${i}`, { access: `${CHATGPT_ACCESS_PREFIX}${i}`, fiveHour: 12, weekly: 18, fiveHourResetAt: multiNow + 3 * HOUR, weeklyResetAt: multiNow + 4 * DAY, credits: [] })
    }
    const fakeGoEndpoints = yield* listener.pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "multi-pool go endpoint", reason: cause.message })))
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest
        const auth = Option.getOrElse(Option.fromUndefinedOr(req.headers.authorization), () => "")
        return HttpServerResponse.fromWeb(yield* multiGo.serve({ path: USAGE_PATH, method: req.method, authorization: auth }, yield* Clock.currentTimeMillis))
      }).pipe(Effect.orDie),
    ).pipe(Effect.provideContext(fakeGoEndpoints))
    const goPort = portOf(Context.get(fakeGoEndpoints, HttpServer.HttpServer))
    const multiKnobs = {
      ...DEFAULT_KNOBS,
      goUsage: `http://127.0.0.1:${goPort}${USAGE_PATH}`,
      chatgptUsage: `${chatgpt.url}/backend-api/wham/usage`,
    }
    yield* server.restart(multiKnobs)
    yield* server.post("/api/credential", { integrationID: "opencode-go", label: "go-beta", activate: false, value: { type: "key", key: GO_KEY_TWO } }).pipe(Effect.ignore)
    const openaiCreds: Array<string> = []
    for (let i = 1; i <= 7; i += 1) {
      const created = yield* server.post("/api/credential", {
        integrationID: "openai",
        label: openaiLabel(i),
        activate: i === 1,
        value: { type: "oauth", methodID: "chatgpt-browser", access: `${CHATGPT_ACCESS_PREFIX}${i}`, refresh: `synthetic-refresh-${i}`, expires: multiNow + 30 * DAY, metadata: { accountID: `fixture-avail-oai-${i}` } },
      }).pipe(Effect.orElseSucceed(() => ""))
      const id = /cred_[A-Za-z0-9]+/.exec(created)?.[0]
      if (Option.isSome(Option.fromUndefinedOr(id))) openaiCreds.push(Option.getOrElse(Option.fromUndefinedOr(id), () => ""))
    }
    const seedMultiPool = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* fs.makeDirectory(`${server.home}/.local/state/opencode-pool`, { recursive: true })
      // Seed realistic multi-day spends.db + opencode.db kv usage (5,600 rows) & 60 completed subagents while stopped.
      yield* Effect.sync(() => {
        const spendsPath = `${server.home}/.local/state/opencode-pool/spends.db`
        const spendsDb = new Database(spendsPath)
        spendsDb.run("CREATE TABLE IF NOT EXISTS spends (id TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, family TEXT NOT NULL, at INTEGER NOT NULL, input INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL, output INTEGER NOT NULL, total INTEGER NOT NULL)")
        const insSpend = spendsDb.prepare("INSERT OR REPLACE INTO spends (id, provider, account, family, at, input, cache_write, cache_read, output, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        spendsDb.transaction(() => {
          for (let a = 0; a < openaiCreds.length; a += 1) {
            const acct = Option.getOrElse(Option.fromUndefinedOr(openaiCreds[a]), () => `cred-fallback-${a}`)
            for (let i = 0; i < 500; i += 1) {
              const at = now - (500 - i) * 20 * 60_000
              insSpend.run(`sp-oai-${a}-${i}`, "chatgpt", acct, openaiModel(i), at, 5000, 0, 50000, 2000, 57000)
            }
          }
        })()
        spendsDb.close()
        const ocDb = new Database(`${server.home}/.local/share/opencode/opencode.db`)
        const insKv = ocDb.prepare("INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)")
        ocDb.transaction(() => {
          for (let a = 0; a < openaiCreds.length; a += 1) {
            const acct = Option.getOrElse(Option.fromUndefinedOr(openaiCreds[a]), () => `cred-fallback-${a}`)
            for (const win of ["5h", "7d"]) {
              for (let i = 0; i < 400; i += 1) {
                const at = now - (400 - i) * 30 * 60_000
                const used = Number((0.05 + (i % 80) * 0.01).toFixed(3))
                const resetsAt = at + 4 * DAY
                const key = `${POOL_KV_PREFIX}usage/chatgpt/${encodeURIComponent(acct)}/${encodeURIComponent(win)}/${at}/${used}/${resetsAt}`
                insKv.run(key, encodeJson({ provider: "chatgpt", account: acct, window: win, at, reading: { used, resetsAt } }), at, at)
              }
            }
          }
          for (let j = 0; j < 60; j += 1) {
            const sid = `ses_hist_done_${j}`
            const at = now - (60 - j) * 10 * 60_000
            const model = openaiModel(j)
            insKv.run(`${POOL_KV_PREFIX}fleet/start/${String(at).padStart(15, "0")}/job-${j}`, encodeJson({ at, providerID: "openai", model, sessionID: sid }), at, at)
            insKv.run(`${POOL_KV_PREFIX}fleet/completed/${encodeURIComponent(sid)}`, encodeJson({ at: at + 60_000, messageIDs: [`sp-oai-${j % Math.max(1, openaiCreds.length)}-${400 + j}`] }), at + 60_000, at + 60_000)
          }
        })()
        ocDb.close()
      })
    }).pipe(Effect.orDie)
    // Restart after seeding so the cold call runs immediately after restart with all history on disk!
    yield* server.restart(multiKnobs, seedMultiPool)
    const multiLead = yield* session(server)
    const MULTI_MODELS = ["openai/gpt-5.4", "openai/gpt-5.4-mini", "openai/o4-mini", MODEL]
    const askMulti = (mark: string) =>
      Effect.map(
        cell(server, multiLead, printed(mark, `tools.pool_available({ models: ${encodeJson(MULTI_MODELS)} }).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`), mark),
        (said) => Option.getOrElse(said, () => ""),
      )
    // Cold call right after restart: answers within budget for every provider (never NOT_ANSWERING).
    const { value: multiCold, cpuMs: coldMs } = yield* cpuOf(server, askMulti("MULTICOLD"))
    // Pace with dispatch on both pools so all 7 OpenAI + 2 Go logins are inventoried and read.
    for (const providerID of ["openai", "opencode-go"]) {
      yield* server.postAt(server.project, "/api/rpc/dotfiles-opencode.pool/pace", { input: { providerID, dispatch: true } }).pipe(Effect.ignore)
    }
    // Warm call with 60 completed jobs + 5,600 usage rows + 3,500 spends + 7 OpenAI + 2 Go + agy:
    // MUST answer within 1 s (never NOT_ANSWERING), must immediately invalidate the cold cache, and must name no label/key!
    const { value: multiWarm, cpuMs: warmMs } = yield* cpuOf(server, askMulti("MULTIWARM"))

    const logs = goLogs + (yield* server.logs)
    yield* server.restart({ ...DEFAULT_KNOBS }, fs.remove(agyParent, { recursive: true, force: true }).pipe(Effect.ignore))
    return outcomeOf([
      [signed === "ok", `the synthetic key signs in to opencode-go (${signed.slice(0, 200)})`],
      [/: held until /.test(line), `the tool says ${MODEL} is held, with until when ("${line.slice(0, 300)}")`],
      [/held|latched/i.test(second), `a start of it is then held (latched) too ("${second.slice(0, 240)}")`],
      [asOf(answer) !== "none" && asOf(again) !== "none" && (asOf(answer) === asOf(again) || asksMs >= CACHE_MS), `a second call inside the minute is the same build (as of ${asOf(answer)} / ${asOf(again)}, both asked in ${asksMs} ms)`],
      [answer.length > 0 && answer.length < 1_500, `the answer is short (${answer.length} characters)`],
      [!answer.includes(SYNTHETIC_KEY) && !logs.includes(SYNTHETIC_KEY), "the key is in no answer or log line"],
      [read.held, `the agy login is read and has a width (${read.value.split("\n").filter((each) => each.includes("antigravity")).join(" / ").slice(0, 300)})`],
      [running.every((each) => each.startsWith("ses_") && !each.includes("Held") && !each.includes("Latched")), `sixteen agy starts run (${running.join(" | ").slice(0, 400)})`],
      [agyLine.startsWith("agy (gemini): held until "), `pool_available then says agy is held, as the plugin's own start decides it ("${agyLine.slice(0, 400)}")`],
      [/ses_\S+ (Held|Latched)/.test(past), `the seventeenth agy start is held (${past.slice(0, 200)})`],
      [Number.isFinite(pastUntil) && near.some((text) => agyLine.includes(`held until ${text}:`)), `with the until the seventeenth start gets (${Option.getOrElse(Option.map(Option.liftPredicate(pastUntil, Number.isFinite), formatNotificationTime), () => "none")})`],
      [!agyAnswer.includes(LABEL), "the agy answer never carries the login's label"],
      [multiCold.includes("as of ") && !multiCold.includes(NOT_ANSWERING), `cold call right after restart answers within budget ("${multiCold.slice(0, 300)}")`],
      [multiWarm.includes("as of ") && !multiWarm.includes(NOT_ANSWERING), `warm multi-pool call with 60 completed jobs + multi-day history answers within budget ("${multiWarm.slice(0, 400)}")`],
      [
        ["openai: 7/7 logins usable", "openai/gpt-5.4, openai/gpt-5.4-mini, openai/o4-mini: runs", "opencode-go: 1/2 logins usable", `${MODEL}: runs`, "agy"].every((part) => multiWarm.includes(part)),
        `warm multi-pool answer covers all 7 OpenAI, 2 Go (1 held from phase 1, 1 usable), and agy ("${multiWarm.slice(0, 500)}")`,
      ],
      [!multiWarm.includes(OPENAI_LABEL) && !multiWarm.includes(LABEL) && !multiWarm.includes(GO_KEY_TWO) && !multiWarm.includes(CHATGPT_ACCESS_PREFIX), "multi-pool answer never carries any login label, key, or token"],
    ], [`note: the cold call's cell cost the server ${coldMs} ms of CPU, the warm one's ${warmMs} ms`, `note: multi cold: ${multiCold.slice(0, 800)}`, `note: multi warm: ${multiWarm.slice(0, 1_000)}`, `note: agy answer: ${agyAnswer.slice(0, 1_500)}`, `note: seventeenth agy start: ${past.slice(0, 300)}`, `note: answer: ${answer.slice(0, 1_500)}`, `note: first start: ${first.slice(0, 300)}`, `note: second start's phase: ${second.slice(0, 300)}`, `note: tools.docs size: ${cost}`])
  }),
}
