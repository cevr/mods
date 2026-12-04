// However the server ends, no usage read of agy it began outlives it. For each ending, a fresh server whose agy usage
// read hangs starts an agy child (its turn and its admit wait on the read of the one login, the turn first, as the
// host runs them); then the server is ended:
// - a service stop: `opencode service stop`'s own steps (client/src/effect/service.ts `terminate`): SIGTERM, up to
//   5 s for the process to go, then SIGKILL;
// - a service restart: the same, after the persistent terminals' hand-off (POST /api/experimental/persistent-pty/handoff,
//   what `service restart` asks first);
// - SIGTERM alone, left to the server's own shutdown deadline;
// - SIGKILL.
// Within 5 s of the server's end no process of the read is left. The evidence keeps, for each ending, how long the
// server took, whether it was killed, the server's own lines from "shutdown started" on, and what became of the agy
// worker (`agy acp`), which is reported, not judged.
import { Clock, Duration, Effect, Fiber, FileSystem, Match, Option } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { readFakeAgyLog } from "../fake-agy-log.ts"
import { cell, printed, session, until } from "../runner/drive.ts"
import { exitOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"

const START = `tools.subagent({ agent: "agy", description: "worker agy ends (lane: /nonexistent/loop-probe-x/ends)", prompt: "say hi" }).then((h) => "started " + h.sessionID, (e) => "error " + e.message)`

/** Whether process `pid` runs (`kill -0`). */
const alive = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return Number(yield* spawner.exitCode(ChildProcess.make("/bin/kill", ["-0", String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.orElseSucceed(() => 1))) === 0
  })

const signal = (pid: number, name: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner.exitCode(ChildProcess.make("/bin/kill", [`-${name}`, String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.ignore)
  })

/** Whether the server's process exits within `ms`: its own exit event, awaited. */
const goneWithin = (server: Server, ms: number) => Effect.map(server.exited.pipe(Effect.timeoutOption(Duration.millis(ms))), Option.isSome)

/** The processes whose command line holds `marker`, as `pid ppid command` lines. */
const processesWith = (marker: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const all = yield* spawner.string(ChildProcess.make("/bin/ps", ["-axo", "pid=,ppid=,command="], { forceKillAfter: "2 seconds" })).pipe(Effect.orElseSucceed(() => ""))
    return all.split("\n").filter((line) => line.includes(marker) && !line.includes("/bin/ps"))
  })

/** The fake agy's starts so far: each usage read's pid and each worker's (`agy acp`). */
const starts = (server: Server) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lines = readFakeAgyLog(yield* fs.readFileString(`${server.home}/fake-agy.log`).pipe(Effect.orElseSucceed(() => "")))
    const pids = (first: string) => lines.flatMap((line) => Option.toArray(Option.filter(Option.fromUndefinedOr(line.pid), () => line.argv?.[0] === first)))
    return { reads: pids("usage"), workers: pids("acp") }
  })

type Ending = "service stop" | "service restart" | "SIGTERM" | "SIGKILL"

/** End the server as `ending` does; how long it took to go and whether it was killed. */
const end = (server: Server, ending: Ending) =>
  Effect.gen(function* () {
    const pid = yield* server.pid
    const from = yield* Clock.currentTimeMillis
    if (ending === "service restart") yield* server.post("/api/experimental/persistent-pty/handoff", {}).pipe(Effect.ignore)
    const first = Match.value(ending).pipe(Match.when("SIGKILL", () => "KILL"), Match.orElse(() => "TERM"))
    yield* signal(pid, first)
    // SIGTERM alone is left to the server's own deadline (10 s), with room.
    const graceMs = Match.value(ending).pipe(Match.when("SIGTERM", () => 20_000), Match.orElse(() => 5_000))
    const went = yield* goneWithin(server, graceMs)
    const killed = !went && ending !== "SIGTERM"
    if (killed) yield* signal(pid, "KILL")
    const gone = went || (yield* goneWithin(server, 5_000))
    return { pid, ms: (yield* Clock.currentTimeMillis) - from, killed, gone }
  })

/** The scenario for `endings` (two at most, so each runs inside the runner's limit of 4 minutes). */
const endsScenario = (name: string, endings: ReadonlyArray<Ending>): Scenario => ({
  name,
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    for (const ending of endings) {
      yield* server.restart({ ...DEFAULT_KNOBS, usage: "hangs" })
      const before = yield* starts(server)
      const id = yield* session(server)
      // The start's cell runs on while its read hangs; the run looks at the fake agy's own starts, not at its answer.
      const asked = yield* Effect.forkChild(cell(server, id, printed("E1", START), "E1", 90_000))
      // The read the start began, and the worker its turn runs on.
      const begun = yield* until(Effect.map(starts(server), (now) => ({ reads: now.reads.filter((pid) => !before.reads.includes(pid)), workers: now.workers.filter((pid) => !before.workers.includes(pid)) })), (now) => now.reads.length > 0 && now.workers.length > 0, 60_000)
      const reads = begun.value.reads
      const workers = begun.value.workers
      const readsUp = yield* Effect.forEach(reads, alive)
      const logsBefore = (yield* server.logs).length
      const ended = yield* end(server, ending)
      // Within 5 s of the server's end: no read process (the fake agy, its shell and its watch carry the log's path,
      // or its pid) is left.
      // The reads' own exits, awaited (kit.ts `exitOf`); then the shells that carried them, by the same exit event.
      yield* exitOf(reads, 5_000)
      const shellPids = (yield* processesWith(`${server.home}/fake-agy.log`)).filter((line) => line.includes("usage --json")).map((line) => Number(line.trim().split(/\s+/)[0]))
      yield* exitOf(shellPids, 5_000)
      const settled = yield* until(
        Effect.gen(function* () {
          const left = yield* Effect.filter(reads, alive)
          const shells = (yield* processesWith(`${server.home}/fake-agy.log`)).filter((line) => line.includes("usage --json"))
          return { left, shells }
        }),
        (now) => now.left.length === 0 && now.shells.length === 0,
        5_000,
      )
      const workersLeft = yield* Effect.filter(workers, alive)
      const after = (yield* server.logs).slice(logsBefore)
      const told = after.split("\n").filter((line) => /shutdown|deadline|Still pending|releasing|scope closes|worker .* ended/i.test(line)).slice(0, 40)
      yield* Fiber.interrupt(asked)
      checks.push([begun.held && readsUp.length > 0 && readsUp.every(Boolean), `${ending}: the start ran its worker (${workers.join(",")}) while its usage read hung (reads ${reads.join(",")}, up ${readsUp.join(",")})`])
      checks.push([ended.gone, `${ending}: the server (pid ${ended.pid}) ended in ${ended.ms} ms${Match.value(ended.killed).pipe(Match.when(true, () => ", by SIGKILL after 5 s"), Match.orElse(() => ""))}`])
      checks.push([settled.held, `${ending}: within 5 s of the server's end no usage read process is left (left: ${settled.value.left.join(",") || "none"}; shells: ${settled.value.shells.join(" | ").slice(0, 300) || "none"})`])
      notes.push(`${ending}: worker pids ${workers.join(",")}; still running 5 s after the server's end: ${workersLeft.join(",") || "none"}`)
      notes.push(`${ending}: server lines after the signal: ${told.join(" || ").slice(0, 3000)}`)
      // What this ending left (the workers, a read the check above found) ends here, so the next ending starts clean.
      yield* Effect.forEach([...workersLeft, ...settled.value.left], (pid) => signal(pid, "KILL"), { discard: true })
    }
    return outcomeOf(checks, notes)
  }),
})

export const agyEndsStop = endsScenario("agy-ends-stop", ["service stop", "service restart"])
export const agyEndsSignal = endsScenario("agy-ends-signal", ["SIGTERM", "SIGKILL"])
