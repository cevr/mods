// ledger-children: one `orchestrate mcp` child per server process, however many plugins and locations use the ledger,
// and none once the server has ended. At three locations (the project and two more repositories) the orchestrate
// plugin's dock RPC and the status plugin's RPC each read the ledger; the server then has exactly one child on the
// run's scratch store, its own. Ended by SIGTERM alone, then by SIGKILL alone (no plugin finalizer runs in either in
// time), its child is gone within seconds: it reads its stdin's end, which the kernel closes with the server. After
// the runner's stop of a live server and a start, the one child on the store is the new server's.
import { Effect, Exit } from "effect"
import { DOCK } from "../../decider/dock-record.ts"
import { STATUS } from "../../mods/status/status.ts"
import { ledgerStoreIn } from "../../tests/ledger.ts"
import { DEFAULT_KNOBS, exec, type Server } from "../runner/server.ts"
import { until } from "../runner/drive.ts"
import { exitOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"

/** The `orchestrate mcp` processes on `store`, each with its parent: every one this run's servers started. */
const childrenOn = (store: string) =>
  Effect.map(exec("ps", "/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { cwd: "/", env: {} }), (out) =>
    out
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((words) => words.includes("mcp") && words.includes(store))
      .map((words) => ({ pid: Number(words[0]), parent: Number(words[1]) })),
  )

/** The ledger read at each of `locations` by both plugins that use it: asked again on each change while a new location's plugins load. */
const readAt = (server: Server, locations: ReadonlyArray<string>) =>
  Effect.forEach(
    locations,
    (location) =>
      Effect.gen(function* () {
        const both = Effect.exit(Effect.all([
          server.postAt(location, `/api/rpc/${DOCK.id}/units`, { input: { sessionID: "ses_ledger_children" } }),
          server.postAt(location, `/api/rpc/${STATUS.id}/status`, { input: {} }),
        ], { concurrency: 2 }))
        const read = yield* until(both, Exit.isSuccess, 60_000)
        if (!read.held) return yield* new ScenarioFailed({ step: "read", reason: `the ledger was not read at ${location}: ${String(read.value)}` })
      }),
    { concurrency: 3, discard: true },
  )

export const ledgerChildren: Scenario = {
  name: "ledger-children",
  covers: ["mods/orchestrate/process/ledger-store.ts", "cmd/orchestrate/server.ts", "cmd/status/server.ts", "scenarios/kept/ledger-children.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const store = ledgerStoreIn(server.ledgerDir)
    const locations = [server.project, `${server.ledgerDir}/location-a`, `${server.ledgerDir}/location-b`]
    for (const location of locations.slice(1)) yield* exec("location", "/bin/sh", ["-c", `mkdir -p "$1" && cd "$1" && git init -q`, "sh", location], { cwd: "/", env: { PATH: "/usr/bin:/bin" } })
    const checks: Array<readonly [boolean, string]> = []
    const one = (when: string) =>
      Effect.gen(function* () {
        yield* readAt(server, locations)
        yield* readAt(server, locations)
        const pid = yield* server.pid
        const found = yield* childrenOn(store)
        checks.push([found.length === 1 && found.every((child) => child.parent === pid), `${when}: one ledger child, the server's (${pid}): [${found.map((child) => `${child.pid}<-${child.parent}`).join(", ")}]`])
      })
    const gone = (when: string, children: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        // The children's own exits, awaited (kit.ts `exitOf`), then the table read once.
        yield* exitOf(children, 10_000)
        const left = yield* childrenOn(store)
        checks.push([left.length === 0, `${when}: no ledger child is left: [${left.map((child) => `${child.pid}<-${child.parent}`).join(", ")}]`])
      })
    const knobs = yield* server.knobs
    yield* one("three locations, orchestrate and status at each")
    const first = (yield* childrenOn(store)).map((child) => child.pid)
    yield* server.kill("TERM")
    yield* gone("after SIGTERM to the server alone", first)
    yield* server.restart(knobs)
    yield* one("started again")
    const second = (yield* childrenOn(store)).map((child) => child.pid)
    yield* server.kill("KILL")
    yield* gone("after SIGKILL to the server alone", second)
    yield* server.restart(knobs)
    yield* one("started again")
    // The runner's stop of a live server, then a start: the one child on the store is the new server's.
    yield* server.restart(DEFAULT_KNOBS)
    yield* one("after the runner's stop and a start")
    return outcomeOf(checks)
  }).pipe(Effect.catchTag("ScenarioFailed", (failure) => Effect.succeed(outcomeOf([[false, `${failure.step}: ${failure.reason}`]])))),
}
