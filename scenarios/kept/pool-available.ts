// An orchestrator reads the pool before it starts a subagent: on a host whose OpenCode Go key's rolling 5-hour window is
// rate-limited, tools.pool_available says the Go model is held, with the same reopening a start of it then gets, and a
// second call inside the minute is the same answer (built once). The answer is short, names no key, and the tool's entry
// in the tool list is small. The usage endpoint is the fake beside the scripted model (tests/fake-go.ts).
// Then agy, on the fake agy with one cold login (width 4, as agy-width has it): four starts run, and pool_available,
// asked as the fifth would start, says agy is held (the acp-agent plugin's own decision, not the pool's gate alone),
// with the until the fifth start then gets, and never the login's label. The server is started again as the other
// scenarios have it after.
import { Clock, DateTime, Effect, FileSystem, Option } from "effect"
import { formatNotificationTime } from "../../decider/notification-time.ts"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { meter, SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { cell, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH } from "../runner/server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = `opencode-go/${GO_FLASH}`
/** The fake agy's usage sample with its reset times moved into the future: a cold login, read and under its line. */
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))
/** A login label planted to be looked for: the answer must never carry it. */
const LABEL = "owner-login-7f3e9c"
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
    const logs = goLogs + (yield* server.logs)
    yield* server.restart({ ...DEFAULT_KNOBS }, fs.remove(agyParent, { recursive: true, force: true }).pipe(Effect.ignore))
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
    ], [`note: agy answer: ${agyAnswer.slice(0, 1_500)}`, `note: fifth agy start: ${fifth.slice(0, 300)}`, `note: answer: ${answer.slice(0, 1_500)}`, `note: first start: ${first.slice(0, 300)}`, `note: second start's phase: ${second.slice(0, 300)}`, `note: tools.docs size: ${cost}`])
  }),
}
