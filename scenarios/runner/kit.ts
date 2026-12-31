// The verifier's harness as library code: the pieces every round used to rebuild by hand, each event-driven (it awaits the
// event that proves its step; a deadline only bounds the wait) and each with a self-test (scripts/scenario-kit.test.ts).
// A new adversarial scenario takes its scratch server from `Scratch.server` and composes these:
// - the pair and its delivery: `cachedPair` (pair.ts) makes the candidate's tree the way the update makes one and takes
//   the fork's build from the host's cache;
// - `stopAs`: a stop of a kind (clean, TERM, INT, KILL, past its deadline), timed by the server's own exit;
// - `termStop`: a SIGTERM to the server alone, judged by the server's own words on its shutdown deadline;
// - `ledgerFault`: the ledger's store unreadable or read-only (the binary missing or too old are the `ledger` knobs);
// - `secondServer`: another server on the same ledger store (its own home, project and ports);
// - `age` (session-retention.ts): a session tree made old in the stopped server's store;
// - `gate`: what an agent's cell or shell waits on until the scenario opens it, and the event that one asked;
// - `cpuOf`: the CPU time the server's process spends while an effect runs;
// - the refusing provider proxy: every start has one (`Server.proxied`; the runner fails a scenario that sent any);
// - `linesSince` / `countLines`: the server's log lines matching a pattern, past an offset;
// - `pageStore`: a ledger store query read page by page;
// - `exitOf`: processes the scenario did not start, awaited to their exit by the OS's own exit event.
import { Clock, Context, Deferred, Duration, Effect, FileSystem, Match, Option, Ref, Schema, SynchronizedRef } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { QueryAnswer } from "../../mods/orchestrate/ledger-store.ts"
import { ledgerQuery, ledgerStoreIn } from "../../tests/ledger.ts"
import { age, DAY_MS } from "./store.ts"
import { ScenarioFailed, Scratch } from "./scenario.ts"
import { listener, portOf, type Server } from "./server.ts"

export { age, DAY_MS }

/**
 * Retention's timer held off: the loop's first pass is a day after the start, so no pass comes by itself; a scenario fires
 * each one it needs (`firePass`, `publishIndex`) and reads its answer, the event that the pass or the write happened.
 * The lease lasts three periods (cmd/memory/retention.ts `LEASE_PASSES`): a period of 1 ms lets the copy fired, in
 * this server or the next, hold it, as the copy whose loop runs does in the shipped timing.
 */
export const TRIGGERED = { retentionEveryMs: 1, retentionStartQuietMs: DAY_MS } as const

// An RPC answers `{ output }`: the method's own answer.
const PassAnswer = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ line: Schema.String }) }))
const PublishAnswer = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ read: Schema.Boolean }) }))

/**
 * Runs one retention pass now in `location`'s memory copy (the project's by default) through its trigger
 * (cmd/memory/retention.ts `TRIGGER`); answers its summary line, `""` when it logged none.
 */
export const firePass = (server: Server, location: string = server.project) =>
  server.postAt(location, `/api/rpc/${PASS_TRIGGER}/pass`, { input: {} }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(PassAnswer)(text)),
    Effect.map((answer) => answer.output.line),
    Effect.mapError((cause) => new ScenarioFailed({ step: "retention pass", reason: reasonOf(cause) })),
  )

/**
 * Writes `location`'s retention index entry now through orchestrate's trigger (mods/orchestrate/retention-index.ts
 * `TRIGGER`); answers whether the ledger read.
 */
export const publishIndex = (server: Server, location: string = server.project) =>
  server.postAt(location, `/api/rpc/${INDEX_TRIGGER}/publish`, { input: {} }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(PublishAnswer)(text)),
    Effect.map((answer) => answer.output.read),
    Effect.mapError((cause) => new ScenarioFailed({ step: `index publish at ${location}`, reason: reasonOf(cause) })),
  )

/** A failure's reason as a person reads it: a scenario failure's own step and reason, else the error's text. */
const reasonOf = (cause: unknown) => Option.match(Option.liftPredicate(cause, (each): each is ScenarioFailed => each instanceof ScenarioFailed), { onSome: (failed) => `${failed.step}: ${failed.reason}`, onNone: () => String(cause) })

const PASS_TRIGGER = "dotfiles-opencode.memory.retention"
const INDEX_TRIGGER = "dotfiles-opencode.orchestrate.index-trigger"

/** The name a gate keeps "a holder asked for `tag`" under: no tag a url ends in holds a slash. */
const askedOf = (tag: string) => `asked/${tag}`

/**
 * A release gate: a loopback URL per tag that answers only once the scenario opens that tag. An agent's cell or shell
 * held "until the scenario says so" fetches it (`await fetch(url)`, `curl -s url`): the open is the event that ends
 * the hold, for every holder at once, whether it asked before or after. `asked` ends once a holder asked for the tag:
 * the event that a cell or a shell reached that line. It stops with the scenario, and answers whoever still waits then
 * on a tag nobody opened: the listener's stop waits for every request it took, so one unanswered would hold the run.
 */
export const gate = Effect.gen(function* () {
  const tags = yield* SynchronizedRef.make(new Map<string, Deferred.Deferred<true>>())
  const deferredOf = (tag: string) =>
    SynchronizedRef.modifyEffect(tags, (held) =>
      Option.match(Option.fromUndefinedOr(held.get(tag)), {
        onSome: (each) => Effect.succeed([each, held] as const),
        onNone: () => Effect.map(Deferred.make<true>(), (each) => [each, new Map([...held, [tag, each]])] as const),
      }),
    )
  const ended = yield* Deferred.make<true>()
  const held = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const tag = request.url.split("/").at(-1) ?? ""
    yield* Deferred.succeed(yield* deferredOf(askedOf(tag)), true)
    const opened = Effect.as(Deferred.await(yield* deferredOf(tag)), HttpServerResponse.text("released"))
    return yield* Effect.raceFirst(opened, Effect.as(Deferred.await(ended), HttpServerResponse.text("the scenario ended", { status: 503 })))
  })
  const services = yield* listener.pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "gate", reason: String(cause) })))
  yield* HttpServer.serveEffect(held).pipe(Effect.provideContext(services))
  // Added last, so it runs first: before the listener stops.
  yield* Effect.addFinalizer(() => Deferred.succeed(ended, true))
  const port = portOf(Context.get(services, HttpServer.HttpServer))
  return {
    url: (tag: string) => `http://127.0.0.1:${port}/release/${tag}`,
    open: (tag: string) => Effect.flatMap(deferredOf(tag), (each) => Deferred.succeed(each, true)).pipe(Effect.asVoid),
    asked: (tag: string) => Effect.flatMap(deferredOf(askedOf(tag)), Deferred.await).pipe(Effect.asVoid),
  }
})

/** How a server can be ended. */
export type StopKind = "clean" | "TERM" | "INT" | "KILL" | "past-deadline"

/** How a stop went: the signal sent first, how long the server took to exit, and whether it had to be killed. */
export interface Stopped {
  readonly signal: "TERM" | "INT" | "KILL"
  readonly ms: number
  readonly killed: boolean
}

/** The signal a stop kind sends first. */
export const firstSignal = (kind: StopKind): "TERM" | "INT" | "KILL" =>
  Match.value(kind).pipe(
    Match.when("INT", () => "INT" as const),
    Match.when("KILL", () => "KILL" as const),
    Match.orElse(() => "TERM" as const),
  )

/**
 * Ends `server` as `kind` does and times it by the server's own exit event: `clean` is a service stop (SIGTERM,
 * allowed `deadlineMs`), `past-deadline` the same with a SIGKILL once `deadlineMs` passed (killed: true then).
 */
export const stopAs = (server: Server, kind: StopKind, deadlineMs = 10_000) =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis
    const signal = firstSignal(kind)
    const pid = yield* server.pid
    yield* signal_(pid, signal)
    const went = yield* server.exited.pipe(Effect.timeoutOption(Duration.millis(deadlineMs)))
    const killed = Option.isNone(went) && kind === "past-deadline"
    if (killed) yield* server.kill("KILL")
    return { signal, ms: (yield* Clock.currentTimeMillis) - from, killed } satisfies Stopped
  })

/**
 * SIGTERM to the server alone, as a service stop sends it, to its own exit. The server judges its deadline (10 s) itself
 * and says so in its log: `began` is its "shutdown started", `inTime` that it exited without "shutdown deadline
 * exceeded". `ms` is for the evidence, never a law: the host's load is in it.
 */
export const termStop = (server: Server) =>
  Effect.gen(function* () {
    const said = (words: string) => Effect.map(server.logs, (logs) => logs.split(`message="${words}"`).length - 1)
    const begunBefore = yield* said("shutdown started")
    const lateBefore = yield* said("shutdown deadline exceeded")
    const from = yield* Clock.currentTimeMillis
    const exited = yield* server.kill("TERM").pipe(Effect.as(true), Effect.orElseSucceed(() => false))
    const ms = (yield* Clock.currentTimeMillis) - from
    const began = (yield* said("shutdown started")) > begunBefore
    const inTime = exited && (yield* said("shutdown deadline exceeded")) === lateBefore
    return { began, inTime, ms }
  })

const signal_ = (pid: number, signal: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner.exitCode(ChildProcess.make("/bin/kill", [`-${signal}`, String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.ignore)
  })

/** A fault of the ledger's store that the knobs do not give: its files unreadable (mode 000) or read-only (444). */
export type LedgerFault = "unreadable" | "read-only"

/** Puts `fault` on the store in `dir` (with its WAL and shared memory); answers the effect that undoes it. */
export const ledgerFault = (dir: string, fault: LedgerFault) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const store = ledgerStoreIn(dir)
    const files = [store, `${store}-wal`, `${store}-shm`]
    const mode = Match.value(fault).pipe(Match.when("unreadable", () => 0o000), Match.orElse(() => 0o444))
    yield* Effect.forEach(files, (file) => Effect.ignore(fs.chmod(file, mode)), { discard: true })
    return Effect.forEach(files, (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
  })

/**
 * A second server beside the scenario's, on the same ledger store: its own home, project and ports under the scenario's
 * folder (`second`), the store its first server's. It stops with the scenario.
 */
export const secondServer = Effect.gen(function* () {
  const scratch = yield* Scratch
  const first = yield* scratch.server
  return yield* scratch.another(first.ledgerDir)
})

/** A process's CPU time as `ps -o time=` says it (`[[dd-]hh:]mm:ss[.cc]`), in ms; none of a text that is no time. */
export const cpuTimeMs = (said: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(said.trim())), ([, days, hours, minutes, seconds]) =>
    Math.round((((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000))

/**
 * What `during` costs the server: the CPU time its process spends from before it to after it, in ms, with `during`'s
 * value. A computation that holds the event loop spends CPU all the while; a host that gives the process no time
 * spends none of it. So a law on the server's own work is judged on this, never on a clock the host's load runs down.
 */
export const cpuOf = <A, E, R>(server: Pick<Server, "pid">, during: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const spent = Effect.gen(function* () {
      const pid = yield* server.pid
      const said = yield* spawner.string(ChildProcess.make("/bin/ps", ["-o", "time=", "-p", String(pid)], { forceKillAfter: "2 seconds" })).pipe(Effect.orElseSucceed(() => ""))
      return yield* Effect.fromOption(cpuTimeMs(said)).pipe(Effect.mapError(() => new ScenarioFailed({ step: "cpu", reason: `ps names no CPU time of the server ${pid}: "${said.trim()}"` })))
    })
    const from = yield* spent
    const value = yield* during
    return { value, cpuMs: (yield* spent) - from }
  })

/** The log lines past `offset` (a length of `server.logs` read earlier) matching `pattern`. */
export const linesSince = (logs: string, offset: number, pattern: RegExp): ReadonlyArray<string> => logs.slice(offset).split("\n").filter((line) => pattern.test(line))

/** How many lines of the server's logs past `offset` match `pattern`. */
export const countLines = (server: Server, offset: number, pattern: RegExp) => Effect.map(server.logs, (logs) => linesSince(logs, offset, pattern).length)

/** A ledger store query (the store in `dir`) read page by page (`LIMIT`/`OFFSET`) through the binary: every row. */
export const pageStore = (dir: string, sql: string, pageSize = 200): QueryAnswer["rows"] => {
  const page = (offset: number): QueryAnswer["rows"] => {
    const found = ledgerQuery(dir, `${sql} LIMIT ${pageSize} OFFSET ${offset}`).rows
    return Option.match(Option.liftPredicate(found, (rows) => rows.length === pageSize), { onNone: () => found, onSome: () => [...found, ...page(offset + pageSize)] })
  }
  return page(0)
}

/**
 * Waits for each of `pids` to exit, by the OS's exit event (macOS `caffeinate -w`, a kqueue wait; elsewhere `tail
 * --pid`), at most `ms`; answers the pids still running then. A process already gone answers at once.
 */
export const exitOf = (pids: ReadonlyArray<number>, ms: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const waitFor = (pid: number) => {
      const [command, args] = Match.value(process.platform).pipe(
        Match.when("darwin", (): readonly [string, ReadonlyArray<string>] => ["/usr/bin/caffeinate", ["-w", String(pid)]]),
        Match.orElse((): readonly [string, ReadonlyArray<string>] => ["tail", [`--pid=${pid}`, "-f", "/dev/null"]]),
      )
      return ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })
    }
    const alive = (pid: number) => spawner.exitCode(ChildProcess.make("/bin/kill", ["-0", String(pid)], { stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" })).pipe(Effect.map((code) => Number(code) === 0), Effect.orElseSucceed(() => false))
    yield* Effect.forEach(pids, (pid) => spawner.exitCode(waitFor(pid)).pipe(Effect.ignore), { concurrency: Math.max(1, pids.length), discard: true }).pipe(Effect.timeoutOption(Duration.millis(ms)))
    return yield* Effect.filter(pids, alive)
  }).pipe(Effect.scoped)
