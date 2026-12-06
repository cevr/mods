// An orchestrator reads the pool before it starts a subagent: on a host whose OpenCode Go key's rolling 5-hour window is
// rate-limited, tools.pool_available says the Go model is held, with the same reopening a start of it then gets, and a
// second call inside the minute is the same answer (built once). The answer is short, names no key, and the tool's entry
// in the tool list is small. The usage endpoint is the fake beside the scripted model (tests/fake-go.ts). The server is
// started again as the other scenarios have it after.
import { Clock, Effect, Option } from "effect"
import { meter, SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { cell, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH } from "../runner/server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = `opencode-go/${GO_FLASH}`
const ASK = `tools.pool_available({ models: [${quote(MODEL)}] }).then((answer) => typeof answer === "string" ? answer : JSON.stringify(answer))`

export const poolAvailable: Scenario = {
  name: "pool-available",
  covers: ["mods/pool/", "cmd/pool/", "tests/fake-go.ts"],
  always: false,
  server: true,
  limitMinutes: 4,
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
    const logs = yield* server.logs
    yield* server.restart(DEFAULT_KNOBS)
    return outcomeOf([
      [signed === "ok", `the synthetic key signs in to opencode-go (${signed.slice(0, 200)})`],
      [/: held until /.test(line), `the tool says ${MODEL} is held, with until when ("${line.slice(0, 300)}")`],
      [/held|latched/i.test(second), `a start of it is then held (latched) too ("${second.slice(0, 240)}")`],
      [asOf(answer) !== "none" && asOf(answer) === asOf(again), `a second call inside the minute is the same build (as of ${asOf(answer)} / ${asOf(again)})`],
      [answer.length > 0 && answer.length < 1_500, `the answer is short (${answer.length} characters)`],
      [!answer.includes(SYNTHETIC_KEY) && !logs.includes(SYNTHETIC_KEY), "the key is in no answer or log line"],
    ], [`note: answer: ${answer.slice(0, 1_500)}`, `note: first start: ${first.slice(0, 300)}`, `note: second start's phase: ${second.slice(0, 300)}`, `note: tools.docs size: ${cost}`])
  }),
}
