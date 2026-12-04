// Retention across restarts on the built pair (mods/memory opencode/retention.ts, cmd/memory/retention.ts), the
// verifier's sequence (batch-mods-17d5a0e): a root 40 days quiet that holds an open commitment (orchestrate's record),
// and two quiet roots beside it, with retention on, a pass every 300 ms and no quiet after a start, so readiness alone
// guards. Ten times: a pass runs, then the server is stopped (SIGTERM, as a service stop) just after a pass line while
// requests keep arriving, and started again. The commitment root stays through all ten, the quiet roots go, and no
// server run logs a pass line after its "shutdown started".
import { Array as Arr, Clock, Effect, Fiber, FileSystem, Option, Path } from "effect"
import { cell, printed, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"
import { projectOrigin } from "./project-origin.ts"
import { afterShutdown, age, DAY_MS, exists, linesOf, storeOf } from "./session-retention.ts"

const RESTARTS = 10
const KNOBS = { ...DEFAULT_KNOBS, retention: true, retentionEveryMs: 300, retentionStartQuietMs: 0 }
const COMMIT = 'tools.commitments({ action: "add", source_kind: "bug", source_ref: "plan.md:1", parts: [{ id: "keep-probe-1", title: "retention probe commitment" }] }).then((r) => JSON.stringify(r).slice(0, 200), (e) => "ERR " + e.message)'

export const retentionRestarts: Scenario = {
  name: "retention-restarts",
  covers: ["mods/memory/", "cmd/memory/", "cmd/orchestrate/", "cmd/wake/", "cmd/questions/", "cmd/queue/"],
  always: false,
  server: true,
  limitMinutes: 9,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) => effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
    const now = yield* Clock.currentTimeMillis

    // The project is in a ledger project, as the owner's checkouts are: one in none keeps every tree (no-project).
    yield* projectOrigin(server)
    const held = yield* session(server)
    const promised = Option.getOrElse(yield* cell(server, held, printed("COMMIT", COMMIT), "COMMIT"), () => "none")
    const quiet = yield* Effect.forEach([1, 2], () => session(server))
    const file = yield* local(storeOf(server.home))
    yield* server.restart({ ...DEFAULT_KNOBS, retention: false }, local(age(file, [held, ...quiet], now - 40 * DAY_MS)))

    // Each round: a start with retention on, a pass line, and a stop right after it while requests keep coming.
    const passes = Effect.map(server.logs, (logs) => linesOf(logs).length)
    yield* server.restart(KNOBS)
    const kept = yield* Effect.forEach(Arr.range(1, RESTARTS), (round) =>
      Effect.gen(function* () {
        const seen = yield* passes
        // The next pass line: its log write is the event (drive.ts `until`).
        yield* until(passes, (count) => count > seen, 60_000)
        // Requests keep arriving through the stop: each sent the moment the last answered.
        const asking = yield* Effect.forkChild(Effect.forever(exists(server, held)))
        // The last stop starts the server with retention off, so nothing goes after the count.
        yield* server.restart({ ...KNOBS, retention: round < RESTARTS }, Fiber.interrupt(asking))
        return yield* exists(server, held)
      }),
    )
    const gone = yield* Effect.forEach(quiet, (id) => Effect.map(exists(server, id), (found) => !found))
    const logs = yield* server.logs
    const late = afterShutdown(logs)
    return outcomeOf([
      [promised.includes("keep-probe-1") || promised.startsWith("{"), `the root holds an open commitment (${promised.slice(0, 160)})`],
      [kept.length === RESTARTS && kept.every(Boolean), `the 40-day-old commitment root stayed through ${kept.filter(Boolean).length} of ${RESTARTS} restarts (${kept.join(", ")})`],
      [gone.every(Boolean), `the quiet roots beside it went (${gone.join(", ")}), so passes ran: ${linesOf(logs).length} pass lines`],
      [late === 0, `no server run logged a pass line after its "shutdown started" (the most in one run: ${late})`],
    ])
  }),
}
