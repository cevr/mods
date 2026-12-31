// The host's ledger over Ergo's `orchestrate` binary: one long-lived `orchestrate mcp` child per server process,
// newline-framed JSON-RPC on its stdin and stdout (a call costs well under a millisecond there, where a process per
// call costs about ten). The child starts on the first use and again after it went away. Nothing here fails a caller:
// writes are queued and applied in order by one fiber, a write the ledger cannot take now waits and is tried again,
// and a read answers `LedgerUnavailable` with the reason. A binary that is missing, one too old for the tools the
// plugin writes with, a store at a schema the plugin does not take (ledger-store.ts `schemaTaken`), or a store the
// binary refuses (`incompatible sqlite user_version`) is the reason, tried again after `retryMs`. Each plugin's own
// commands go through `call` (ledger-calls.ts `LedgerCalls`), on this same child.
//
// The store is always named to the binary (`--store`): the caller's, else the host's one ledger where the binary keeps
// it (`storeOf`). A call naming none would have the binary open, and migrate, its default store, `--help` included.
// Under `bun test` (`NODE_ENV=test`) a ledger that names no store never starts a child: no test opens the host's.
//
// One child per server process (`shared`): every plugin and location that names the same binary and store reaches one
// client, held by each of them, so one location's disposal never ends it while another holds it; the last holder's end
// closes it. The child's life is the server's, by its stdin pipe: when the server ends (a stop, SIGTERM, SIGKILL, a
// crash: no finalizer need run) the kernel closes the pipe's write end, and the child reads its end and exits.
import { Array as Arr, type Cause, Clock, Config as EffectConfig, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Queue, Ref, Schedule, Schema, Scope, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ALREADY, callOf, commandOf, isById, isFault, LedgerRefused, type LedgerWrite, NEEDED_TOOLS, numberAt, PAGE, PAGES, paged, type PlanStep, planStepsOf, plansSql, QueryAnswer, Refusal, refusalLine, SCHEMA, schemaTaken, type SessionFilter, type SessionRow, sessionRowsOf, sessionsSql, newestRoots, stepRootsOf, stepRootsSql, stepStartOf, type StepRoot, type UnitRow, unitRowsOf, unitsSql } from "../ledger-store.ts"
import { LedgerCalls } from "../ledger-calls.ts"
import { LedgerStore, LedgerUnavailable } from "../service.ts"
import * as LedgerJournal from "./ledger-journal.ts"
import * as StopSignal from "./stop-signal.ts"

/** Where the binary is, the store it opens (none: its default), and how long a call and a pause after a failure last. */
export interface Config {
  readonly binary: string
  readonly store: Option.Option<string>
  readonly retryMs: number
  readonly callMs: number
  /** The journal of kept writes (ledger-journal.ts); none keeps them in memory only. */
  readonly journal: Option.Option<string>
}

export const DEFAULTS = { retryMs: 30_000, callMs: 10_000 } as const

/** A store another process holds while it opens it: SQLite's busy answer, tried again every `BUSY_PAUSE_MS`, `BUSY_TRIES` times. */
const BUSY = /SQLITE_BUSY|database is locked/
const BUSY_PAUSE_MS = 200
const BUSY_TRIES = 25

/**
 * The ledger a plugin's options name, its `ledgerStore` (none: the binary's default) and its `ledgerBinary`, as the
 * checkout at `directory` sees it: the server process's one client, its project the one the binary resolves there.
 * `retryMs` (test only, a plugin's `ledgerRetryMs`): how soon a ledger that failed is tried again; default 30 s.
 */
export const fromOptions = (store: Option.Option<string>, binary: string, directory: string, journal: Option.Option<string> = Option.none(), retryMs: Option.Option<number> = Option.none()) =>
  Layer.unwrap(Effect.map(journalOf(store, journal), (kept) => shared({ binary, store, journal: kept, ...DEFAULTS, retryMs: Option.getOrElse(retryMs, () => DEFAULTS.retryMs) }, directory)))

/**
 * Where the kept writes are journaled: the file a plugin names (`ledgerJournal`); else, for a store it names (a test's
 * scratch one), a file beside that store; else the plugin's own state, `$XDG_STATE_HOME` (or `~/.local/state`)
 * `/opencode-orchestrate/ledger-journal.jsonl`. A test that names no store keeps no journal, as it opens no ledger.
 */
export const journalOf = (store: Option.Option<string>, journal: Option.Option<string>): Effect.Effect<Option.Option<string>> =>
  Effect.gen(function* () {
    if (Option.isSome(journal)) return journal
    if (Option.isSome(store)) return Option.some(`${store.value.replace(/[^/]*$/, "")}opencode-orchestrate-journal.jsonl`)
    const underTest = (yield* EffectConfig.String("NODE_ENV").pipe(EffectConfig.withDefault(""), Effect.orElseSucceed(() => ""))) === "test"
    if (underTest) return Option.none()
    const state = yield* EffectConfig.String("XDG_STATE_HOME").pipe(EffectConfig.withDefault(""), Effect.orElseSucceed(() => ""))
    const home = yield* EffectConfig.String("HOME").pipe(EffectConfig.withDefault("."), Effect.orElseSucceed(() => "."))
    return Option.some(`${Option.getOrElse(Option.liftPredicate(state, (dir) => dir !== ""), () => `${home}/.local/state`)}/opencode-orchestrate/ledger-journal.jsonl`)
  })

const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Finite, message: Schema.String })),
})
type Message = typeof Message.Type
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Message))
const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const ToolAnswer = Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })), isError: Schema.optionalKey(Schema.Boolean) })
const decodeToolAnswer = Schema.decodeUnknownOption(ToolAnswer)
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))
const decodeQuery = Schema.decodeUnknownOption(Schema.fromJsonString(QueryAnswer))
const ToolList = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
const decodeToolList = Schema.decodeUnknownOption(ToolList)
const decodeKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/**
 * The host's one client, each call made as a checkout sees it (`cwd`): the binary resolves the project from that
 * checkout's git origin, every write is made under it and every read shows only its rows. A checkout in no known
 * project (`NoProject`) has nothing written and reads answer `LedgerUnavailable` with `noProject`.
 */
export interface Client {
  readonly write: (cwd: string, writes: ReadonlyArray<LedgerWrite>) => Effect.Effect<void>
  readonly settled: Effect.Effect<void>
  readonly sessions: (cwd: string, filter: SessionFilter) => Effect.Effect<ReadonlyArray<SessionRow>, LedgerUnavailable>
  readonly units: (cwd: string) => Effect.Effect<ReadonlyArray<UnitRow>, LedgerUnavailable>
  readonly plans: (cwd: string, key: { readonly run: string; readonly unit: string }) => Effect.Effect<ReadonlyArray<PlanStep>, LedgerUnavailable>
  readonly down: (cwd: string) => Effect.Effect<Option.Option<string>>
  readonly costs: Effect.Effect<string>
  readonly hostSessions: (cwd: string, filter: SessionFilter) => Effect.Effect<ReadonlyArray<SessionRow>, LedgerUnavailable>
  readonly stepRoots: (cwd: string) => Effect.Effect<ReadonlyArray<StepRoot>, LedgerUnavailable>
  readonly lead: Effect.Effect<void, never, Scope.Scope>
  /** One command of the binary's, made as the checkout at `cwd`: its answer parsed, or the binary's refusal. */
  readonly call: (cwd: string, tool: string, args: Readonly<Record<string, Schema.Json>>) => Effect.Effect<Schema.Json, LedgerRefused | LedgerUnavailable>
  /** Whether the binary offers every one of `tools`: one it lacks fails naming it, and puts nothing else down. */
  readonly needs: (tools: ReadonlyArray<string>) => Effect.Effect<void, LedgerUnavailable>
}

/** The ledger as the checkout at `cwd` sees it: `units` reads its project's, whatever name a caller passes. */
export const at = (client: Client, cwd: string): LedgerStore["Service"] =>
  LedgerStore.of({
    write: (writes) => client.write(cwd, writes),
    settled: client.settled,
    sessions: (filter) => client.sessions(cwd, filter),
    units: () => client.units(cwd),
    plans: (key) => client.plans(cwd, key),
    down: client.down(cwd),
    costs: client.costs,
    hostSessions: (filter) => client.hostSessions(cwd, filter),
    stepRoots: client.stepRoots(cwd),
    lead: client.lead,
  })

/** A write kept until it lands, and the signal its writer waits on. */
interface Pending {
  readonly kept: LedgerJournal.Kept
  readonly done: Deferred.Deferred<void>
}

/** A command the binary refused: the write is dropped, a read gives way to it. */
class Refused extends Schema.TaggedError<Refused>()("Refused", { refusal: Refusal }) {}

/** One child: its requests, the tools it offers, and the scope that ends it (failing in-flight requests with why). */
interface Child {
  readonly call: (tool: string, args: Readonly<Record<string, Schema.Json>>) => Effect.Effect<string, LedgerUnavailable | Refused>
  readonly close: (reason: string) => Effect.Effect<void>
  readonly offered: ReadonlyArray<string>
  readonly scope: Scope.Closeable
}

const unavailable = (reason: string) => new LedgerUnavailable({ reason })

/**
 * The store a client opens, always named to the binary: the one its config names, else the host's one ledger where the
 * binary keeps it (`$XDG_STATE_HOME/orchestrate/ledger.db`, else `~/.local/state/orchestrate/ledger.db`).
 */
export const storeOf = (store: Option.Option<string>) =>
  Option.match(store, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.gen(function* () {
        const state = yield* EffectConfig.String("XDG_STATE_HOME").pipe(EffectConfig.withDefault(""), Effect.orElseSucceed(() => ""))
        if (state !== "") return `${state}/orchestrate/ledger.db`
        const home = yield* EffectConfig.String("HOME").pipe(EffectConfig.withDefault("."), Effect.orElseSucceed(() => "."))
        return `${home}/.local/state/orchestrate/ledger.db`
      }),
  })

/** The ledger at `config` as the checkout at `cwd` sees it, a client of its own. */
export const layer = (config: Config, cwd: string) => Layer.effect(LedgerStore, Effect.map(client(config), (made) => at(made, cwd)))

/** A client of the binary at `config`, its child ended with the scope. */
export const client = (config: Config) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const home = yield* Effect.scope
      const underTest = (yield* EffectConfig.String("NODE_ENV").pipe(EffectConfig.withDefault(""), Effect.orElseSucceed(() => ""))) === "test"
      const child = yield* Ref.make(Option.none<Child>())
      const downSince = yield* Ref.make(Option.none<{ readonly reason: string; readonly at: number }>())
      const one = yield* Semaphore.make(1)

      const wentDown = (reason: string) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(downSince, Option.some({ reason, at }))).pipe(
          Effect.andThen(Ref.getAndSet(child, Option.none())),
          Effect.flatMap((was) => Effect.forEach(Option.toArray(was), (gone) => gone.close(reason), { discard: true })),
        )

      /** A child started, initialized and checked: it offers schema 8's tools and opens its store at schema 8 or later. */
      const start = Effect.fn("LedgerStore.start")(function* () {
        if (underTest && Option.isNone(config.store)) return yield* unavailable("a test names no ledger store, so none is opened")
        const scope = yield* Scope.fork(home)
        const started = Effect.gen(function* () {
          // Its stdin: ended as the child's scope closes, so the child reads its end and exits before any kill.
          const outbox = yield* Queue.unbounded<string, Cause.Done>()
          // Always `--store`: the binary opens (and migrates) its default store on any call that names none.
          const args = ["mcp", "--store", yield* storeOf(config.store)]
          const command = ChildProcess.make(config.binary, args, { extendEnv: true, stdin: Stream.fromQueue(outbox).pipe(Stream.encodeText), forceKillAfter: "1 second" })
          const process = yield* spawner.spawn(command).pipe(Effect.mapError((error) => unavailable(`no orchestrate binary runs at ${config.binary}: ${error.message}`)))
          yield* Effect.addFinalizer(() => Queue.end(outbox))
          const pending = yield* Ref.make(new Map<string, Deferred.Deferred<Message, LedgerUnavailable>>())
          const closed = yield* Ref.make(Option.none<string>())
          const lastErr = yield* Ref.make("")
          const nextId = yield* Ref.make(1)
          const removePending = (key: string) =>
            Ref.update(pending, (map) => {
              const next = new Map(map)
              next.delete(key)
              return next
            })
          const failPending = (reason: string) =>
            Ref.modify(closed, (was) => {
              const why = Option.getOrElse(was, () => reason)
              return [why, Option.some(why)] as const
            }).pipe(
              Effect.flatMap((why) =>
                Ref.getAndSet(pending, new Map()).pipe(
                  Effect.flatMap((waiting) => Effect.forEach(waiting.values(), (deferred) => Deferred.fail(deferred, unavailable(why)), { discard: true })),
                ),
              ),
            )
          const exitReason = Effect.map(Ref.get(lastErr), (said) =>
            Option.match(Option.liftPredicate(said, (line) => line !== ""), { onNone: () => "the ledger's process ended", onSome: (line) => line.replace(/^orchestrate: /, "") }),
          )
          // Any close of the child's scope fails every in-flight request at once so none waits out `callMs` for a closing child.
          yield* Effect.addFinalizer(() => Effect.flatMap(exitReason, failPending))
          const request = Effect.fn("LedgerStore.request")(function* (method: string, params: Schema.Json) {
            const id = yield* Ref.getAndUpdate(nextId, (n) => n + 1)
            const key = String(id)
            const reply = yield* Deferred.make<Message, LedgerUnavailable>()
            yield* Ref.update(pending, (map) => new Map(map).set(key, reply))
            const already = yield* Ref.get(closed)
            if (Option.isSome(already)) {
              yield* removePending(key)
              return yield* unavailable(already.value)
            }
            const offered = yield* Queue.offer(outbox, `${encodeLine({ jsonrpc: "2.0", id, method, params })}\n`)
            if (!offered) {
              const why = Option.getOrElse(yield* Ref.get(closed), () => "the ledger's process ended")
              yield* removePending(key)
              return yield* unavailable(why)
            }
            const answer = yield* Deferred.await(reply).pipe(
              Effect.timeoutOption(Duration.millis(config.callMs)),
              Effect.ensuring(removePending(key)),
              Effect.flatMap(Option.match({ onNone: () => Effect.fail(unavailable(`the ledger did not answer ${method} in ${config.callMs} ms`)), onSome: Effect.succeed })),
            )
            return yield* Option.match(Option.fromUndefinedOr(answer.error), { onNone: () => Effect.succeed(answer.result), onSome: (error) => Effect.fail(unavailable(`the ledger answered ${method} with an error: ${error.message}`)) })
          })
          const onMessage = (message: Message) =>
            Option.match(Option.fromUndefinedOr(message.id), {
              onNone: () => Effect.void,
              onSome: (id) =>
                Ref.modify(pending, (map) => {
                  const next = new Map(map)
                  next.delete(String(id))
                  return [Option.fromUndefinedOr(map.get(String(id))), next] as const
                }).pipe(Effect.flatMap((reply) => Effect.forEach(Option.toArray(reply), (deferred) => Deferred.succeed(deferred, message), { discard: true }))),
            })
          const gone = Effect.gen(function* () {
            const reason = yield* exitReason
            yield* failPending(reason)
            // Only the running child's end puts the ledger down: a child that ended while it started fails its start instead.
            const current = Option.exists(yield* Ref.get(child), (running) => running.scope === scope)
            if (current) yield* wentDown(reason)
          })
          // stderr is read first, so the words of a child that refuses its store are kept before its stdout closes.
          const errors = yield* process.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => Effect.when(Ref.set(lastErr, line.slice(0, 300)), Effect.succeed(line.trim() !== ""))),
            Effect.ignore,
            Effect.forkIn(scope),
          )
          yield* process.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => Option.match(decodeLine(line), { onNone: () => Effect.void, onSome: onMessage })),
            Effect.ignore,
            Effect.andThen(Fiber.await(errors).pipe(Effect.timeoutOption("1 second"))),
            Effect.andThen(gone),
            Effect.forkIn(scope),
          )
          const call = (tool: string, args: Readonly<Record<string, Schema.Json>>) =>
            request("tools/call", { name: tool, arguments: args }).pipe(
              Effect.flatMap((result) =>
                Option.match(decodeToolAnswer(result), {
                  onNone: () => Effect.fail(unavailable(`the ledger's ${tool} answer did not read`)),
                  onSome: (answer) => {
                    const text = answer.content.map((part) => part.text ?? "").join("")
                    if (answer.isError !== true) return Effect.succeed(text)
                    // A fault of the store or the host (ledger-store.ts `REFUSALS`) is the ledger unavailable: the write waits.
                    return Effect.fail(
                      Option.match(decodeRefusal(text), {
                        onNone: () => unavailable(`the ledger failed ${tool}: ${text.slice(0, 200)}`),
                        onSome: (refusal): LedgerUnavailable | Refused => {
                          if (isFault(refusal)) return unavailable(`the ledger failed ${tool}: ${refusalLine(refusal)}`)
                          return new Refused({ refusal })
                        },
                      }),
                    )
                  },
                }),
              ),
            )
          yield* request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-orchestrate", version: "1" } })
          yield* Queue.offer(outbox, `${encodeLine({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
          const offered = Option.match(decodeToolList(yield* request("tools/list", {})), { onNone: (): ReadonlyArray<string> => [], onSome: (list) => list.tools.map((tool) => tool.name) })
          const missing = NEEDED_TOOLS.filter((tool) => !offered.includes(tool))
          if (missing.length > 0) return yield* unavailable(`the orchestrate binary at ${config.binary} is too old: it has no ${missing.join(", ")} (schema ${SCHEMA} needed)`)
          const schema = yield* call("query", { sql: "SELECT schema_version FROM schema_meta" }).pipe(
            Effect.map((text) => Option.flatMap(Option.flatMap(decodeQuery(text), (answer) => Arr.head(answer.rows)), (row) => numberAt(row, 0))),
            Effect.catchTag("Refused", (refused) => Effect.fail(unavailable(`the ledger refused to read its schema: ${refusalLine(refused.refusal)}`))),
          )
          const refused = schemaTaken(Option.getOrElse(schema, () => 0))
          if (Option.isSome(refused)) return yield* unavailable(refused.value)
          return { call, close: (reason) => failPending(reason).pipe(Effect.andThen(Scope.close(scope, Exit.void))), offered, scope } satisfies Child
        })
        return yield* started.pipe(Effect.tapError(() => Scope.close(scope, Exit.void)), Effect.provideService(Scope.Scope, scope))
      })

      const attempt = yield* Ref.make(Option.none<Fiber.Fiber<Child, LedgerUnavailable>>())
      /**
       * One start at a time, in a fiber of the client's own scope: a caller that is interrupted while it waits (a read's
       * timeout, a request's end) leaves the start running, and the next caller waits on that same start, so no second
       * child opens the store while the first still opens it. A store another process is opening at the same moment
       * answers busy: tried again, briefly, before the ledger is down.
       */
      const attempted = start().pipe(
        Effect.retry({ while: (error) => BUSY.test(error.reason), schedule: Schedule.spaced(Duration.millis(BUSY_PAUSE_MS)), times: BUSY_TRIES }),
        Effect.tap((made) => Ref.set(child, Option.some(made)).pipe(Effect.andThen(Ref.set(downSince, Option.none())))),
        Effect.tapError((error) => wentDown(error.reason)),
        Effect.ensuring(Ref.set(attempt, Option.none())),
      )

      /** The child now: the one running, else the start under way, else a new one unless the last failure is newer than `retryMs`. */
      const connected = one.withPermits(1)(
        Effect.gen(function* () {
          const running = yield* Ref.get(child)
          if (Option.isSome(running)) return Effect.succeed(running.value)
          const under = yield* Ref.get(attempt)
          if (Option.isSome(under)) return Fiber.join(under.value)
          const now = yield* Clock.currentTimeMillis
          const down = Option.filter(yield* Ref.get(downSince), (was) => now - was.at < config.retryMs)
          if (Option.isSome(down)) return Effect.fail(unavailable(down.value.reason))
          const fiber = yield* Effect.forkIn(attempted, home)
          yield* Ref.set(attempt, Option.some(fiber))
          return Fiber.join(fiber)
        }),
      ).pipe(Effect.flatten)

      const callAs = (tool: string, args: Readonly<Record<string, Schema.Json>>, onDown: (reason: string) => Effect.Effect<void>) =>
        Effect.flatMap(connected, (each) => each.call(tool, args).pipe(Effect.tapErrorTag("LedgerUnavailable", (error) => onDown(error.reason).pipe(Effect.andThen(wentDown(error.reason))))))
      const call = (tool: string, args: Readonly<Record<string, Schema.Json>>) => callAs(tool, args, () => Effect.void)
      /**
       * Whether the child now offers `tool`. A caller's own command (a `Call`) is asked first and never sent when it does
       * not: the binary answers an unknown tool with a protocol error, which would put the whole ledger down for one
       * caller's newer command.
       */
      const offering = (tool: string) => Effect.map(connected, (each) => each.offered.includes(tool))
      const lacking = (tool: string) => `the orchestrate binary at ${config.binary} has no ${tool}`

      // ── Projects: each checkout's, as the binary resolves it from the checkout's git origin ──
      const keys = yield* Ref.make(new Map<string, string>())
      const homeless = yield* Ref.make(new Map<string, string>())
      /**
       * The binary's answer for the checkout at `cwd`: its project, kept once named; none while it is in no project. The
       * first such answer for a checkout is logged, once.
       */
      const resolved = (cwd: string): Effect.Effect<Option.Option<string>, LedgerUnavailable> =>
        Effect.gen(function* () {
          const known = Option.fromUndefinedOr((yield* Ref.get(keys)).get(cwd))
          if (Option.isSome(known)) return known
          return yield* call("project-resolve", { cwd }).pipe(
            Effect.flatMap((text) => Option.match(decodeKey(text), { onNone: () => Effect.fail(unavailable(`the ledger's project answer did not read: ${text.slice(0, 120)}`)), onSome: Effect.succeed })),
            Effect.tap((key) => Ref.update(keys, (map) => new Map(map).set(cwd, key)).pipe(Effect.andThen(Ref.update(homeless, (map) => {
              const next = new Map(map)
              next.delete(cwd)
              return next
            })))),
            Effect.map(Option.some),
            Effect.catchTag("Refused", (refused) => {
              if (refused.refusal._tag !== "NoProject") return Effect.fail(unavailable(`the ledger refused to resolve a project: ${refusalLine(refused.refusal)}`))
              const why = Option.getOrElse(Option.fromUndefinedOr(refused.refusal.why), () => "it is in no known project")
              return Ref.modify(homeless, (map) => [map.has(cwd), new Map(map).set(cwd, why)] as const).pipe(
                Effect.tap((told) => Effect.when(Effect.logWarning("orchestrate: a checkout is in no ledger project; nothing is written for it").pipe(Effect.annotateLogs({ cwd, why })), Effect.succeed(!told))),
                Effect.as(Option.none<string>()),
              )
            }),
          )
        })
      /** Each checkout asked about: its turn (one ask at a time), and the ask that waits for it, which every caller now shares. */
      const asks = yield* Ref.make(new Map<string, { readonly turn: Semaphore.Semaphore; readonly next: Option.Option<Deferred.Deferred<Option.Option<string>, LedgerUnavailable>> }>())
      /**
       * The project of the checkout at `cwd`, none while it is in no project: that answer is not kept, so a project set
       * meanwhile is found by the next call and no write after it is lost. Each ask costs the binary a `git` of its own
       * (tens of milliseconds) and it answers one call at a time, so a call each would queue until the last waited out
       * `callMs` and put the whole ledger down. So callers share: all who come while one ask is under way wait on the one
       * after it (never on that one, which may have looked before they came), at most two for a checkout however many
       * call. An ask runs in the client's own scope: a caller that goes neither ends it for the others nor leaves its own.
       */
      const projectOf = (cwd: string): Effect.Effect<Option.Option<string>, LedgerUnavailable> =>
        Effect.flatMap(Ref.get(keys), (map) =>
          Option.match(Option.fromUndefinedOr(map.get(cwd)), {
            onSome: (key) => Effect.succeedSome(key),
            onNone: () =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const reply = Deferred.makeUnsafe<Option.Option<string>, LedgerUnavailable>()
                  const shared = yield* Ref.modify(asks, (all) => {
                    const known = Option.fromUndefinedOr(all.get(cwd))
                    const waits = Option.flatMap(known, (each) => each.next)
                    if (Option.isSome(waits)) return [{ reply: waits.value, start: Option.none<Semaphore.Semaphore>() }, all] as const
                    const turn = Option.match(known, { onNone: () => Semaphore.makeUnsafe(1), onSome: (each) => each.turn })
                    return [{ reply, start: Option.some(turn) }, new Map(all).set(cwd, { turn, next: Option.some(reply) })] as const
                  })
                  yield* Effect.forEach(Option.toArray(shared.start), (turn) =>
                    Ref.update(asks, (all) => new Map(all).set(cwd, { turn, next: Option.none() })).pipe(
                      Effect.andThen(resolved(cwd)),
                      turn.withPermits(1),
                      Effect.interruptible,
                      // The client ended first: its callers are told, none is left waiting.
                      Effect.onExit((exit) => Deferred.done(reply, Option.match(Option.liftPredicate(exit, Exit.hasInterrupts), { onSome: () => Exit.fail(unavailable("the ledger's client ended")), onNone: () => exit }))),
                      Effect.forkIn(home, { startImmediately: true }),
                    ),
                  )
                  return shared.reply
                }),
              ).pipe(Effect.flatMap(Deferred.await)),
          }),
        )
      /** Why the checkout at `cwd` has no project, as a read answers it. */
      const noProject = (cwd: string) =>
        Effect.flatMap(Ref.get(homeless), (map) => Effect.fail(new LedgerUnavailable({ reason: Option.getOrElse(Option.fromUndefinedOr(map.get(cwd)), () => "it is in no known project"), noProject: true })))

      /** The host-wide reconcile's one leader among this client's callers. */
      const leader = yield* Semaphore.make(1)

      // ── Writes: kept in order (in memory, and in the journal on disk), one fiber applies them ──
      /** Why the oldest write waits, while one does: the ledger answered it unavailable. */
      const held = yield* Ref.make(Option.none<string>())
      const journal = yield* Option.match(config.journal, { onNone: () => Effect.succeed(LedgerJournal.none), onSome: LedgerJournal.at })
      /** The writes not yet landed, oldest first: the journal's on disk, as this process holds them. */
      const pending = yield* Ref.make<ReadonlyArray<Pending>>([])
      const wake = yield* Queue.dropping<boolean>(1)
      /** The journal's file and `pending` change together, one change at a time. */
      const journalLock = yield* Semaphore.make(1)
      const last = yield* Ref.make(Option.none<Deferred.Deferred<void>>())
      const journalFile = Option.getOrElse(config.journal, () => "")
      /** How many kept writes were dropped past the cap while the ledger has not taken one: the episode's count. */
      const dropped = yield* Ref.make(0)
      /** The kept writes the journal could not take (the newest, in order), held in memory only, and why. */
      const offDisk = yield* Ref.make<ReadonlyArray<Pending>>([])
      const unwritable = yield* Ref.make(Option.none<string>())
      const pendingOf = (kept: LedgerJournal.Kept) => Effect.map(Deferred.make<void>(), (done): Pending => ({ kept, done }))
      // What the last process kept and never landed goes first, in its order.
      const loaded = yield* journal.load
      yield* Effect.when(
        Effect.logWarning(`orchestrate: ${loaded.bad} ledger journal lines did not read; kept aside in ${journalFile}.bad`),
        Effect.succeed(loaded.bad > 0),
      )
      const replayed = yield* Effect.forEach(loaded.pending, pendingOf)
      yield* Ref.set(pending, replayed)
      yield* Effect.when(Effect.logInfo("orchestrate: ledger writes kept by the last start are written again").pipe(Effect.annotateLogs({ writes: replayed.length })), Effect.succeed(replayed.length > 0))
      /** What a stop leaves: the kept writes on disk for the next start, and those the journal could not take, lost. */
      const stopLines = Effect.gen(function* () {
        const left = (yield* Ref.get(pending)).length
        const lost = (yield* Ref.get(offDisk)).length
        yield* Effect.when(Effect.logWarning(`orchestrate: ${left - lost} ledger writes kept for the next start`), Effect.succeed(left - lost > 0))
        yield* Effect.when(Effect.logWarning(`orchestrate: ${lost} ledger writes lost: journal unwritable`), Effect.succeed(lost > 0))
      })
      // Said as the stop begins (the process's stop signal), so a teardown past its deadline costs nothing: every kept
      // write is on disk already, appended before it was held. A stop with no signal (a plugin's scope) says it at its end.
      const stopSaid = yield* Ref.make(false)
      const sayStop = Effect.flatMap(Ref.getAndSet(stopSaid, true), (said) => Effect.when(stopLines, Effect.succeed(!said)))
      yield* StopSignal.onStop(sayStop)
      yield* Effect.addFinalizer(() => sayStop)
      /** A write made under its checkout's project (its `repo` the key the binary resolved, never a name of the plugin's); none written in no project. */
      /**
       * A write's command, made as the checkout at `cwd`. A write of the plugin's own kinds is made under the project the
       * binary resolved there (none made in no project); a row's end by its id (`byId`, the host-wide reconcile's)
       * leaves the row's project as it is, whichever checkout makes it. A generic `Call` names what its caller named:
       * the binary resolves its project from the checkout, or refuses it.
       */
      // Set `held` before `wentDown` closes the child, so a read starting a fresh child under a small `retryMs` never
      // clears `downSince` while `held` is still none.
      const holdDown = (reason: string) => Ref.set(held, Option.some(reason))
      const made = (write: LedgerWrite, cwd: string): Effect.Effect<unknown, LedgerUnavailable | Refused> => {
        const { tool, args } = callOf(write)
        if (write._tag === "Call")
          return Effect.flatMap(offering(tool), (has) => {
            if (has) return Effect.asVoid(callAs(tool, { cwd, ...args }, holdDown))
            // No retry gives an older binary the tool: logged and dropped, as a refusal is, so later writes go on.
            return Effect.logWarning("orchestrate: the ledger has no tool for a write").pipe(Effect.annotateLogs({ command: commandOf(write), why: lacking(tool) }))
          })
        return Effect.flatMap(
          projectOf(cwd),
          Option.match({
            onNone: () => Effect.void,
            onSome: (key) => callAs(tool, { ...args, ...Option.match(Option.liftPredicate(key, () => !isById(write)), { onNone: () => ({}), onSome: (repo) => ({ repo }) }), cwd }, holdDown),
          }),
        )
      }
      const applied = (write: LedgerWrite, cwd: string, kept: Effect.Effect<boolean> = Effect.succeed(true)): Effect.Effect<void> =>
        made(write, cwd).pipe(
          Effect.asVoid,
          Effect.catchTag("Refused", (refused) =>
            Effect.when(
              Effect.logWarning("orchestrate: the ledger refused a write").pipe(Effect.annotateLogs({ command: commandOf(write), refusal: refusalLine(refused.refusal) })),
              Effect.succeed(!ALREADY.includes(refused.refusal._tag)),
            ),
          ),
          // Kept and tried again after `retryMs`, whatever put the ledger down (no binary, a store fault): the reason is the
          // ledger's (`down`) until a write lands again.
          Effect.catchTag("LedgerUnavailable", (error) =>
            Ref.set(held, Option.some(error.reason)).pipe(
              Effect.andThen(Effect.sleep(Duration.millis(config.retryMs))),
              // Tried again while it is still kept: one dropped past the cap meanwhile is given up.
              Effect.andThen(Effect.flatMap(kept, (still) => Effect.when(Effect.suspend(() => applied(write, cwd, kept)), Effect.succeed(still)))),
              Effect.asVoid,
            ),
          ),
        )
      /** The oldest write not landed, waited for while there is none. */
      const next: Effect.Effect<Pending> = Effect.flatMap(Ref.get(pending), (now) =>
        Option.match(Arr.head(now), { onSome: Effect.succeed, onNone: () => Queue.take(wake).pipe(Effect.andThen(Effect.suspend(() => next))) }),
      )
      /** A write gone from what is kept: landed (or dropped), off the journal and done. */
      /** How many lines the journal took since it was last written whole: past `COMPACT_AT`, it is written again. */
      const lines = yield* Ref.make(0)
      /**
       * Writes gone from what is kept (landed, or dropped past the cap), each once: off the journal and done. Run under
       * `journalLock`. The last one gone empties the file; else a mark per write, and a file past `COMPACT_AT` lines is
       * written again with only the writes that wait (and are on it), so a long fault keeps it near the cap.
       */
      const goneNow = (each: ReadonlyArray<Pending>, wasDropped: boolean) =>
        Effect.gen(function* () {
          const now = yield* Ref.get(pending)
          const leaving = each.filter((kept) => now.includes(kept))
          const left = now.filter((kept) => !leaving.includes(kept))
          yield* Ref.set(pending, left)
          const behind = (yield* Ref.get(offDisk)).filter((kept) => !leaving.includes(kept))
          yield* Ref.set(offDisk, behind)
          if (left.length === 0) yield* journal.clear.pipe(Effect.andThen(Ref.set(lines, 0)))
          else if ((yield* Ref.updateAndGet(lines, (n) => n + leaving.length)) > LedgerJournal.COMPACT_AT) {
            const onDisk = left.filter((kept) => !behind.includes(kept))
            yield* journal.rewrite(onDisk.map((kept) => kept.kept)).pipe(Effect.andThen(Ref.set(lines, onDisk.length)))
          } else yield* journal.landed(leaving.map((kept) => kept.kept.id), wasDropped)
          yield* Effect.forEach(leaving, (kept) => Deferred.done(kept.done, Exit.void), { discard: true })
          return leaving.length
        })
      const gone = (each: ReadonlyArray<Pending>, wasDropped: boolean) => goneNow(each, wasDropped).pipe(journalLock.withPermit)
      /**
       * Kept: on disk first (with any the journal could not take before, which come after every write on it), then held,
       * as one step, so a write that lands meanwhile never empties the file under it. A journal that cannot be written
       * leaves them in memory only (still tried while the process lives), said once by a log line and by `down`.
       */
      const keepAll = (made: ReadonlyArray<Pending>) =>
        Effect.gen(function* () {
          const behind = yield* Ref.get(offDisk)
          const failed = yield* journal.keep([...behind, ...made].map((each) => each.kept)).pipe(
            Effect.as(Option.none<string>()),
            Effect.catchTag("JournalUnwritable", (error) => Effect.succeed(Option.some(error.reason))),
          )
          const was = yield* Ref.getAndSet(unwritable, failed)
          yield* Effect.when(
            Effect.logWarning(`orchestrate: the ledger's journal ${journalFile} cannot be written: ${Option.getOrElse(failed, () => "")}; kept writes are held in memory only`),
            Effect.succeed(Option.isSome(failed) && Option.isNone(was)),
          )
          yield* Ref.set(offDisk, Option.match(failed, { onNone: () => [], onSome: () => [...behind, ...made] }))
          yield* Ref.update(lines, (n) => n + Option.match(failed, { onNone: () => behind.length + made.length, onSome: () => 0 }))
          yield* Ref.update(pending, (now) => [...now, ...made])
          yield* capped
        }).pipe(journalLock.withPermit)
      /**
       * Past the cap the oldest are dropped, in the same step that kept the newest, so each write is dropped (and
       * counted) once: one line at the episode's first drop, and its count of writes when the ledger takes one again.
       */
      const capped = Effect.gen(function* () {
        const all = yield* Ref.get(pending)
        // A step's start is never dropped (retention reads it as its root's protection): the oldest of the rest go, so
        // the journal outgrows its cap only by step starts, which come at the pace of steps.
        const droppable = all.filter((each) => Option.isNone(stepStartOf(each.kept.write)))
        const count = yield* goneNow(droppable.slice(0, Math.max(0, all.length - LedgerJournal.JOURNAL_CAP)), true)
        if (count === 0) return
        const before = yield* Ref.getAndUpdate(dropped, (n) => n + count)
        yield* Effect.when(
          Effect.logWarning(`orchestrate: kept ledger writes are past the journal's cap of ${LedgerJournal.JOURNAL_CAP}: the oldest are dropped until the ledger takes writes again`),
          Effect.succeed(before === 0),
        )
      })

      // A journal a start read back past the cap: the oldest dropped before the writer starts, and `settled` waits on
      // the oldest remaining replayed write to land or put the ledger down before any read claims the ledger is up.
      yield* Ref.set(lines, replayed.length)
      yield* capped.pipe(journalLock.withPermit)
      yield* Effect.flatMap(Ref.get(pending), (left) =>
        Option.match(Arr.head(left), { onNone: () => Effect.void, onSome: (first) => Ref.set(last, Option.some(first.done)) }),
      )
      yield* next.pipe(
        Effect.flatMap((oldest) => {
          const stillKept = Effect.map(Ref.get(pending), (now) => now.includes(oldest))
          const landed = Ref.set(held, Option.none()).pipe(
            Effect.andThen(gone([oldest], false)),
            // The ledger takes writes again: the episode's drops, if any, counted in one line.
            Effect.andThen(Effect.flatMap(Ref.getAndSet(dropped, 0), (count) => Effect.when(Effect.logWarning(`orchestrate: ${count} kept ledger writes were dropped, the oldest past the journal's cap of ${LedgerJournal.JOURNAL_CAP}`), Effect.succeed(count > 0)))),
          )
          // One given up as it was dropped past the cap landed nothing: the ledger still waits.
          return applied(oldest.kept.write, oldest.kept.cwd, stillKept).pipe(Effect.andThen(Effect.flatMap(stillKept, (still) => Effect.when(landed, Effect.succeed(still)))))
        }),
        Effect.forever,
        Effect.forkIn(home),
      )

      const write = Effect.fn("LedgerStore.write")(function* (cwd: string, writes: ReadonlyArray<LedgerWrite>) {
        const made = yield* Effect.forEach(writes, (each) => pendingOf({ k: "kept", id: commandOf(each), cwd, write: each }))
        yield* Option.match(Arr.last(made), { onNone: () => Effect.void, onSome: (newest) => Ref.set(last, Option.some(newest.done)) })
        yield* keepAll(made)
        yield* Queue.offer(wake, true)
      })

      const isDown = Effect.map(Effect.all([Ref.get(downSince), Ref.get(held)]), ([process, waits]) => Option.isSome(process) || Option.isSome(waits))
      /** The writes queued so far applied, or the ledger down: whichever comes first, within one call's time. */
      const settled = Effect.gen(function* () {
        const waiting = yield* Ref.get(last)
        if (Option.isNone(waiting) || (yield* isDown)) return
        const downs = isDown.pipe(Effect.repeat({ until: (down) => down, schedule: Schedule.spaced("50 millis") }), Effect.asVoid)
        yield* Effect.raceFirst(Deferred.await(waiting.value), downs).pipe(Effect.timeoutOption(Duration.millis(config.callMs)), Effect.asVoid)
      })

      const page = (cwd: string, sql: string, n: number) =>
        call("query", { sql: paged(sql, n), limit: PAGE, cwd }).pipe(
          Effect.catchTag("Refused", (refused) => Effect.fail(unavailable(`the ledger refused a read: ${refusalLine(refused.refusal)}`))),
          Effect.flatMap((text) => Option.match(decodeQuery(text), { onNone: () => Effect.fail(unavailable("the ledger's query answer did not read")), onSome: Effect.succeed })),
        )
      /** Every row of `sql`, a page at a time, at most `PAGES` of them (`truncated` past them). */
      const readPages = (cwd: string, sql: string): Effect.Effect<QueryAnswer, LedgerUnavailable> =>
        Effect.gen(function* () {
          const rows: Array<QueryAnswer["rows"][number]> = []
          for (let n = 0; n < PAGES; n++) {
            const answer = yield* page(cwd, sql, n)
            rows.push(...answer.rows)
            if (answer.rows.length < PAGE) return { ...answer, rows }
          }
          return { columns: [], rows, truncated: true }
        })
      /** Every row of the checkout's project's `sql`, a page at a time, at most `PAGES` of them. */
      const read = (cwd: string, sql: (project: string) => string): Effect.Effect<QueryAnswer, LedgerUnavailable> =>
        Effect.andThen(
          settled,
          Effect.flatMap(
            projectOf(cwd),
            Option.match({
              onNone: () => noProject(cwd),
              onSome: (project) => readPages(cwd, sql(project)),
            }),
          ),
        )

      /**
       * What the ledger being down costs the kept writes, as a clause for its cause (`; …`, or none): a journal that
       * cannot take them, the oldest dropped past its cap. Every reason the status gives (a read's failure as much as a
       * held write's) carries it, so it is said whatever the store's own cause is, and for as long as it is true.
       */
      const costs = Effect.gen(function* () {
        const journalWhy = Option.map(yield* Ref.get(unwritable), (reason) => `; its journal ${journalFile} cannot be written: ${reason}`)
        const dropping = Option.map(Option.liftPredicate(yield* Ref.get(dropped), (n) => n > 0), () => `; the oldest kept writes are dropped past the journal's cap of ${LedgerJournal.JOURNAL_CAP}`)
        return `${Option.getOrElse(journalWhy, () => "")}${Option.getOrElse(dropping, () => "")}`
      })

      return {
        write,
        costs,
        settled,
        sessions: (cwd, filter) => Effect.map(read(cwd, (project) => sessionsSql({ ...filter, repo: Option.some(project) })), sessionRowsOf),
        units: (cwd) => Effect.map(read(cwd, unitsSql), unitRowsOf),
        // The checkout's project's plans of the unit, as `units` reads its project's rows whatever name a caller passes.
        plans: (cwd, key) => Effect.map(read(cwd, (project) => plansSql({ repo: project, run: key.run, unit: key.unit })), planStepsOf),
        // Every project's rows: the binary's `query` reads the whole store; the checkout only names who asks.
        hostSessions: (cwd, filter) => Effect.map(read(cwd, () => sessionsSql(filter)), sessionRowsOf),
        // Every project's step roots, whatever project the checkout is in (none included): the query names no project.
        // With them the step starts still journaled (kept, not landed yet): a start is protected from its journal line.
        stepRoots: (cwd) =>
          Effect.andThen(settled, readPages(cwd, stepRootsSql())).pipe(
            Effect.filterOrFail((answer) => !answer.truncated, () => unavailable(`the ledger holds more step roots than one read takes (${PAGE * PAGES})`)),
            Effect.flatMap((answer) => Effect.map(Ref.get(pending), (now) => newestRoots([...stepRootsOf(answer), ...now.flatMap((each) => Option.toArray(stepStartOf(each.kept.write)))]))),
          ),
        lead: Effect.acquireRelease(leader.take(1), () => leader.release(1)).pipe(Effect.asVoid),
        // The caller's own command, at once: its answer as JSON, a refusal of the command typed by the binary's kind, a
        // tool the binary lacks unavailable (and nothing else down). A fault of the store or the host puts the ledger
        // down for its reason, as any call does.
        call: (cwd, tool, args) =>
          Effect.flatMap(offering(tool), (has): Effect.Effect<string, LedgerUnavailable | Refused> => {
            if (has) return call(tool, { cwd, ...args })
            return Effect.fail(unavailable(lacking(tool)))
          }).pipe(
            Effect.catchTag("Refused", (refused) => Effect.fail(new LedgerRefused({ refusal: refused.refusal }))),
            Effect.flatMap((text) =>
              Option.match(decodeJson(text), {
                onNone: () => Effect.fail(unavailable(`the ledger's ${tool} answer did not read: ${text.slice(0, 120)}`)),
                onSome: Effect.succeed,
              }),
            ),
          ),
        // Asked of the child the ledger runs now (started if none): a tool it lacks downs only the caller that needs it.
        needs: (tools) =>
          Effect.flatMap(connected, (running) => {
            const missing = tools.filter((tool) => !running.offered.includes(tool))
            if (missing.length === 0) return Effect.void
            return Effect.fail(unavailable(lacking(missing.join(", "))))
          }),
        down: (cwd) =>
          Effect.gen(function* () {
            // Why the ledger waits, with what that costs the kept writes: a journal that cannot take them, the oldest
            // dropped past its cap. Each a cause of its own, said once.
            const waits = yield* Ref.get(held)
            const cause = Option.orElse(Option.map(yield* Ref.get(downSince), (was) => was.reason), () => waits)
            const cost = yield* costs
            if (Option.isSome(cause)) return Option.some(`${cause.value}${cost}`)
            // A journal that cannot be written is a cause of its own while it lasts, the store answering or not: what
            // the process holds is lost at a stop.
            if (Option.isSome(yield* Ref.get(unwritable))) return Option.some(`kept writes are held in memory only${cost}`)
            return Option.map(Option.fromUndefinedOr((yield* Ref.get(homeless)).get(cwd)), (why) => `no project: ${why}`)
          }),
      } satisfies Client
    })

/**
 * The server process's ledgers, one per binary and store, each with the callers holding it. Every plugin's entry
 * re-exports its source, so the server imports this file once and every plugin and location sees this one map. A
 * key's first caller puts its entry in the map before anything yields, so callers loading at once (two plugins, many
 * locations) all await the one client.
 */
interface Shared {
  readonly made: Deferred.Deferred<Client>
  readonly scope: Scope.Closeable
  readonly holders: Ref.Ref<number>
}
const SHARED = new Map<string, Shared>()

/**
 * The client at `config`, one per server process for its binary and store, held by every caller that takes it. A
 * caller's end (a plugin's or location's disposal, a server's clean stop) waits for the writes queued so far, within one
 * call's time, so a stop right after a write keeps it; the child goes on while any other caller holds it, and the last
 * caller's end closes it, so a process whose work is done is not kept alive by its ledger.
 */
export const sharedClient = (config: Config) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const key = `${config.binary}\u0000${Option.getOrElse(config.store, () => "")}`
    const found = Option.fromUndefinedOr(SHARED.get(key))
    const entry = Option.getOrElse(found, () => ({ made: Deferred.makeUnsafe<Client>(), scope: Scope.makeUnsafe(), holders: Ref.makeUnsafe(0) }))
    yield* Ref.update(entry.holders, (n) => n + 1)
    if (Option.isNone(found)) {
      SHARED.set(key, entry)
      // The client's scope is the holders', not any one caller's: no single plugin's or location's end ends the child.
      const made = yield* client(config).pipe(Effect.provideService(Scope.Scope, entry.scope), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.uninterruptible)
      yield* Deferred.succeed(entry.made, made)
    }
    const held = yield* Deferred.await(entry.made)
    yield* Effect.addFinalizer(() =>
      held.settled.pipe(
        Effect.andThen(Ref.updateAndGet(entry.holders, (n) => n - 1)),
        Effect.flatMap((left) => {
          if (left > 0) return Effect.void
          // The last holder: a caller after this one starts a new client.
          if (SHARED.get(key) === entry) SHARED.delete(key)
          return Scope.close(entry.scope, Exit.void)
        }),
      ),
    )
    return held
  })

/** The ledger's client as the checkout at `cwd` calls it (ledger-calls.ts `LedgerCalls`). */
export const callsAt = (client: Client, cwd: string): LedgerCalls["Service"] => LedgerCalls.of({ call: (tool, args) => client.call(cwd, tool, args), needs: client.needs })

/**
 * The seam each plugin's adapter calls the ledger through: the server process's one client at `binary` and `store`
 * (none: the host's one ledger), called as the checkout at `directory`, the same client (and child) every plugin
 * holding that binary and store holds. `journal` and `retryMs` as `fromOptions` takes them.
 */
export const callsLayer = (input: {
  readonly binary: string
  readonly store: Option.Option<string>
  readonly directory: string
  readonly journal?: Option.Option<string>
  readonly retryMs?: Option.Option<number>
}) =>
  Layer.effect(
    LedgerCalls,
    Effect.gen(function* () {
      const kept = yield* journalOf(input.store, Option.getOrElse(Option.fromUndefinedOr(input.journal), () => Option.none<string>()))
      const retryMs = Option.getOrElse(Option.flatten(Option.fromUndefinedOr(input.retryMs)), () => DEFAULTS.retryMs)
      return callsAt(yield* sharedClient({ binary: input.binary, store: input.store, journal: kept, ...DEFAULTS, retryMs }), input.directory)
    }),
  )

/** The server process's one ledger at `config`, as the checkout at `cwd` sees it. */
export const shared = (config: Config, cwd: string) => Layer.effect(LedgerStore, Effect.map(sharedClient(config), (held) => at(held, cwd)))
