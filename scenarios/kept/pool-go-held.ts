// A subagent on OpenCode Go's swarm model (opencode-go/deepseek-v4.1-flash) on a host whose key's rolling 5-hour window
// is rate-limited is held by the pool, never failed, and runs by itself once the window reopens: no turn reaches the
// model before the reopening, and the child hands its reply back after it. The usage endpoint is the fake beside the
// scripted model (Server.go, tests/fake-go.ts): nothing reaches opencode.ai. The key is the test's own and appears in
// no log. The server is started again as the other scenarios have it after.
import { Array as Arr, Clock, Effect, Option } from "effect"
import { LIMITED_STEP_MS, limitedUntilSet, meter, SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const WORD = "GO_FLASH_RAN"
const HOUR = 3_600_000
const DAY = 24 * HOUR

export const poolGoHeld: Scenario = {
  name: "pool-go-held",
  covers: ["mods/pool/", "cmd/pool/", "tests/fake-go.ts"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    yield* server.restart({ ...DEFAULT_KNOBS, goUsage: server.go.url })
    const began = yield* Clock.currentTimeMillis
    const later = { weekly: meter(10, began + 3 * DAY), monthly: meter(5, began + 20 * DAY) }
    yield* server.go.set(limitedUntilSet(later))
    const signed = yield* server.post("/api/credential", { integrationID: "opencode-go", activate: true, value: { type: "key", key: SYNTHETIC_KEY } }).pipe(
      Effect.map(() => "ok"),
      Effect.catch((failure) => Effect.succeed(`ERR ${failure.reason}`)),
    )
    const parent = yield* session(server)
    const start = Option.getOrElse(
      yield* cell(server, parent, printed("GOSTART", `tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "Flash worker (lane: ${server.project})", prompt: "verify: say ${WORD}" }).then((h) => [h.sessionID, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" "))`), "GOSTART"),
      () => "no answer",
    )
    const child = Option.getOrElse(Option.fromNullishOr(/ses_[A-Za-z0-9]+/.exec(start)?.[0]), () => "")
    let asked = 0
    const phase = Effect.suspend(() => { const mark = `GOPHASE_${++asked}`; return Effect.map(
      cell(server, parent, printed(mark, `tools.subagent.handle(${quote(child)}).then((h) => h.refresh()).then((h) => [h.state, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" "))`), mark),
      (said) => Option.getOrElse(said, () => ""),
    ) })
    const during = (yield* until(phase, (said) => /Latched|Held/.test(said), 60_000)).value
    // The window stays rate-limited until the scenario opens it, however long the steps above took. It opens once the
    // pool read it again past an end it was told while the child was held: the hold outlasted its own end, on a new read.
    const readsHeld = (yield* server.go.reads).length
    const again = yield* until(server.go.reads, (reads) => reads.length > readsHeld, 60_000)
    const early = (yield* server.go.turns).length
    const openedAt = yield* Clock.currentTimeMillis
    // The window reopens: the meter reads barely used from now on.
    yield* server.go.set({ rolling: meter(1, openedAt + 5 * HOUR), ...later })
    const ran = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes(WORD), 120_000)
    const turns = yield* server.go.turns
    const reads = yield* server.go.reads
    const gaps = reads.slice(1).map((at, i) => at - Option.getOrElse(Arr.get(reads, i), () => at))
    const logs = yield* server.logs
    yield* server.restart(DEFAULT_KNOBS)
    return outcomeOf([
      [signed === "ok", `the synthetic key signs in to opencode-go (${signed.slice(0, 200)})`],
      [child !== "" && !start.startsWith("ERR"), `a start on opencode-go/${GO_FLASH} answers with a session, not an error ("${start.slice(0, 240)}")`],
      [/Latched|Held/.test(during) && !/ERR|error|failed/i.test(during), `while the window is rate-limited the child is held, not failed ("${during.trim().slice(0, 240)}")`],
      [again.held && early === 0 && turns.every((turn) => turn.at >= openedAt), `no turn reaches the Flash model before the window reopens, a told end passed and read again (${early} before it; reads ${reads.filter((at) => at < openedAt).length}; turns, ms after it: ${turns.map((turn) => turn.at - openedAt).join(", ")})`],
      [ran.held && turns.length > 0, `once it reopens the child runs on the Flash model and hands its reply back (${turns.length} Flash turns)`],
      [reads.length > 0 && gaps.every((gap) => gap >= LIMITED_STEP_MS), `the pool reads the endpoint again no sooner than the end it was told (reads apart by ${gaps.join(", ")} ms)`],
      [!logs.includes(SYNTHETIC_KEY), "the key is in no log line"],
    ], [`note: start answered: ${start.slice(0, 400)}`, `note: phase while held: ${during.slice(0, 400)}`])
  }),
}
