// A subagent on OpenCode Go's swarm model (opencode-go/deepseek-v4.1-flash) on a host whose key's rolling 5-hour window
// is rate-limited is held by the pool, never failed, and runs by itself once the window reopens: no turn reaches the
// model before the reopening, and the child hands its reply back after it. The usage endpoint is the fake beside the
// scripted model (Server.go, tests/fake-go.ts): nothing reaches opencode.ai. The key is the test's own and appears in
// no log. The server is started again as the other scenarios have it after.
import { Clock, Effect, Option } from "effect"
import { meter, SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const WORD = "GO_FLASH_RAN"
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** How long the rolling window stays rate-limited once the key is signed in. */
const LIMITED_MS = 30_000

/** The scripted model's requests on the Flash model. */
const flashTurns = (bodies: ReadonlyArray<string>) => bodies.filter((body) => body.includes(`"model":"${GO_FLASH}"`)).length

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
    const reopenAt = began + LIMITED_MS
    const later = { weekly: meter(10, began + 3 * DAY), monthly: meter(5, began + 20 * DAY) }
    yield* server.go.set({ rolling: { status: "rate-limited", percent: 100, resetsAt: reopenAt }, ...later })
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
    const phase = Effect.map(
      cell(server, parent, printed("GOPHASE", `tools.subagent.handle(${quote(child)}).then((h) => h.refresh()).then((h) => [h.state, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" "))`), "GOPHASE"),
      (said) => Option.getOrElse(said, () => ""),
    )
    const during = yield* phase
    // Until just before the reopening, no turn of the child reaches the model: a Flash request ends the wait at once
    // (the step fails), else the instant 2 s before the reopening bounds it. A clock is no event (`until` reads on
    // changes), so each instant is its wait's bound, never a condition read.
    const left = (to: number) => Effect.map(Clock.currentTimeMillis, (now) => Math.max(0, to - now))
    const early = (yield* until(Effect.map(server.requests, flashTurns), (count) => count > 0, yield* left(reopenAt - 2_000))).value
    const heldAtEnd = yield* Clock.currentTimeMillis
    yield* until(Clock.currentTimeMillis, (now) => now >= reopenAt, yield* left(reopenAt))
    // The window reopens: the meter reads barely used from now on.
    yield* server.go.set({ rolling: meter(1, reopenAt + 5 * HOUR), ...later })
    const ran = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes(WORD), 120_000)
    const turns = flashTurns(yield* server.requests)
    const reads = yield* server.go.reads
    const logs = yield* server.logs
    yield* server.restart(DEFAULT_KNOBS)
    return outcomeOf([
      [signed === "ok", `the synthetic key signs in to opencode-go (${signed.slice(0, 200)})`],
      [child !== "" && !start.startsWith("ERR"), `a start on opencode-go/${GO_FLASH} answers with a session, not an error ("${start.slice(0, 240)}")`],
      [!/ERR|error|failed/i.test(during), `while the window is rate-limited the child is not failed ("${during.trim().slice(0, 240)}")`],
      [early === 0 && heldAtEnd < reopenAt, `no turn reaches the Flash model before the window reopens (${early} by ${reopenAt - heldAtEnd} ms before it)`],
      [ran.held && turns > 0, `once it reopens the child runs on the Flash model and hands its reply back (${turns} Flash turns)`],
      [reads.length > 0 && reads.length <= 12, `the pool read the fake endpoint, a handful of times (${reads.length})`],
      [!logs.includes(SYNTHETIC_KEY), "the key is in no log line"],
    ], [`note: start answered: ${start.slice(0, 400)}`, `note: phase while held: ${during.slice(0, 400)}`])
  }),
}
