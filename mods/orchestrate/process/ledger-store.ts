// The host's ledger over Ergo's `orchestrate` binary: one long-lived `orchestrate mcp` child per server process,
// newline-framed JSON-RPC on its stdin and stdout (a call costs well under a millisecond there, where a process per
// call costs about ten). The child starts on the first use and again after it went away. Nothing here fails a caller:
// writes are queued and applied in order by one fiber, a write the ledger cannot take now waits and is tried again,
// and a read answers `LedgerUnavailable` with the reason. A binary that is missing, one too old for schema 8, or a
// store it refuses (`incompatible sqlite user_version`) is the reason, tried again after `retryMs`.
//
// The store is the caller's: `--store <path>` when it names one, else the binary's default (one ledger per host).
// Under `bun test` (`NODE_ENV=test`) a ledger that names no store never starts a child: no test opens the host's.
//
// One child per server process (`shared`): every plugin and location that names the same binary and store reaches one
// client, held by each of them, so one location's disposal never ends it while another holds it; the last holder's end
// closes it. The child's life is the server's, by its stdin pipe: when the server ends (a stop, SIGTERM, SIGKILL, a
// crash: no finalizer need run) the kernel closes the pipe's write end, and the child reads its end and exits.
import { Array as Arr, type Cause, Clock, Config as EffectConfig, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Queue, Ref, Schedule, Schema, Scope, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ALREADY, callOf, type LedgerWrite, NEEDED_TOOLS, numberAt, PAGE, PAGES, paged, QueryAnswer, Refusal, refusalLine, SCHEMA, sessionRowsOf, sessionsSql, unitRowsOf, unitsSql } from "../ledger-store.ts"
import { LedgerStore, LedgerUnavailable } from "../service.ts"

/** Where the binary is, the store it opens (none: its default), and how long a call and a pause after a failure last. */
export interface Config {
  readonly binary: string
  readonly store: Option.Option<string>
  readonly retryMs: number
  readonly callMs: number
}

export const DEFAULTS = { retryMs: 30_000, callMs: 10_000 } as const

/** A store another process holds while it opens it: SQLite's busy answer, tried again every `BUSY_PAUSE_MS`, `BUSY_TRIES` times. */
const BUSY = /SQLITE_BUSY|database is locked/
const BUSY_PAUSE_MS = 200
const BUSY_TRIES = 25

/** The ledger a plugin's options name, its `ledgerStore` (none: the binary's default) and its `ledgerBinary`: the server process's one. */
export const fromOptions = (store: Option.Option<string>, binary: string) => shared({ binary, store, ...DEFAULTS })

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

/** A command the binary refused: the write is dropped, a read gives way to it. */
class Refused extends Schema.TaggedError<Refused>()("Refused", { refusal: Refusal }) {}

/** One child: its requests, and the scope that ends it. */
interface Child {
  readonly call: (tool: string, args: Readonly<Record<string, Schema.Json>>) => Effect.Effect<string, LedgerUnavailable | Refused>
  readonly scope: Scope.Closeable
}

const unavailable = (reason: string) => new LedgerUnavailable({ reason })

export const layer = (config: Config) =>
  Layer.effect(
    LedgerStore,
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
          Effect.flatMap((was) => Effect.forEach(Option.toArray(was), (gone) => Scope.close(gone.scope, Exit.void), { discard: true })),
        )

      /** A child started, initialized and checked: it offers schema 8's tools and opens its store at schema 8 or later. */
      const start = Effect.fn("LedgerStore.start")(function* () {
        if (underTest && Option.isNone(config.store)) return yield* unavailable("a test names no ledger store, so none is opened")
        const scope = yield* Scope.fork(home)
        const started = Effect.gen(function* () {
          // Its stdin: ended as the child's scope closes, so the child reads its end and exits before any kill.
          const outbox = yield* Queue.unbounded<string, Cause.Done>()
          const args = ["mcp", ...Option.match(config.store, { onNone: () => [], onSome: (store) => ["--store", store] })]
          const command = ChildProcess.make(config.binary, args, { extendEnv: true, stdin: Stream.fromQueue(outbox).pipe(Stream.encodeText), forceKillAfter: "1 second" })
          const process = yield* spawner.spawn(command).pipe(Effect.mapError((error) => unavailable(`no orchestrate binary runs at ${config.binary}: ${error.message}`)))
          yield* Effect.addFinalizer(() => Queue.end(outbox))
          const pending = yield* Ref.make(new Map<string, Deferred.Deferred<Message, LedgerUnavailable>>())
          const lastErr = yield* Ref.make("")
          const nextId = yield* Ref.make(1)
          const request = Effect.fn("LedgerStore.request")(function* (method: string, params: Schema.Json) {
            const id = yield* Ref.getAndUpdate(nextId, (n) => n + 1)
            const reply = yield* Deferred.make<Message, LedgerUnavailable>()
            yield* Ref.update(pending, (map) => new Map(map).set(String(id), reply))
            yield* Queue.offer(outbox, `${encodeLine({ jsonrpc: "2.0", id, method, params })}\n`)
            const answer = yield* Deferred.await(reply).pipe(
              Effect.timeoutOption(Duration.millis(config.callMs)),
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
            const said = yield* Ref.get(lastErr)
            const reason = Option.match(Option.liftPredicate(said, (line) => line !== ""), { onNone: () => "the ledger's process ended", onSome: (line) => line.replace(/^orchestrate: /, "") })
            const waiting = yield* Ref.getAndSet(pending, new Map())
            yield* Effect.forEach(waiting.values(), (deferred) => Deferred.fail(deferred, unavailable(reason)), { discard: true })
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
                    return Effect.fail(Option.match(decodeRefusal(text), { onNone: () => unavailable(`the ledger failed ${tool}: ${text.slice(0, 200)}`), onSome: (refusal) => new Refused({ refusal }) }))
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
          const version = Option.getOrElse(schema, () => 0)
          if (version < SCHEMA) return yield* unavailable(`the ledger's store is at schema ${version}, older than ${SCHEMA}`)
          return { call, scope } satisfies Child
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

      const call = (tool: string, args: Readonly<Record<string, Schema.Json>>) =>
        Effect.flatMap(connected, (each) => each.call(tool, args).pipe(Effect.tapErrorTag("LedgerUnavailable", (error) => wentDown(error.reason))))

      // ── Writes: one fiber applies them in order ──
      const queue = yield* Queue.unbounded<{ readonly write: LedgerWrite; readonly done: Deferred.Deferred<void> }>()
      const last = yield* Ref.make(Option.none<Deferred.Deferred<void>>())
      const applied = (write: LedgerWrite): Effect.Effect<void> => {
        const { tool, args } = callOf(write)
        return call(tool, args).pipe(
          Effect.asVoid,
          Effect.catchTag("Refused", (refused) =>
            Effect.when(
              Effect.logWarning("orchestrate: the ledger refused a write").pipe(Effect.annotateLogs({ command: write.commandId, refusal: refusalLine(refused.refusal) })),
              Effect.succeed(!ALREADY.includes(refused.refusal._tag)),
            ),
          ),
          Effect.catchTag("LedgerUnavailable", () => Effect.sleep(Duration.millis(config.retryMs)).pipe(Effect.andThen(Effect.suspend(() => applied(write))))),
        )
      }
      yield* Queue.take(queue).pipe(
        Effect.flatMap((next) => applied(next.write).pipe(Effect.andThen(Deferred.done(next.done, Exit.void)))),
        Effect.forever,
        Effect.forkIn(home),
      )

      const write = Effect.fn("LedgerStore.write")(function* (writes: ReadonlyArray<LedgerWrite>) {
        for (const each of writes) {
          const done = yield* Deferred.make<void>()
          yield* Ref.set(last, Option.some(done))
          yield* Queue.offer(queue, { write: each, done })
        }
      })

      const isDown = Effect.map(Ref.get(downSince), Option.isSome)
      /** The writes queued so far applied, or the ledger down: whichever comes first, within one call's time. */
      const settled = Effect.gen(function* () {
        const waiting = yield* Ref.get(last)
        if (Option.isNone(waiting) || (yield* isDown)) return
        const downs = isDown.pipe(Effect.repeat({ until: (down) => down, schedule: Schedule.spaced("50 millis") }), Effect.asVoid)
        yield* Effect.raceFirst(Deferred.await(waiting.value), downs).pipe(Effect.timeoutOption(Duration.millis(config.callMs)), Effect.asVoid)
      })

      const page = (sql: string, n: number) =>
        call("query", { sql: paged(sql, n), limit: PAGE }).pipe(
          Effect.catchTag("Refused", (refused) => Effect.fail(unavailable(`the ledger refused a read: ${refusalLine(refused.refusal)}`))),
          Effect.flatMap((text) => Option.match(decodeQuery(text), { onNone: () => Effect.fail(unavailable("the ledger's query answer did not read")), onSome: Effect.succeed })),
        )
      /** Every row of `sql`, a page at a time, at most `PAGES` of them. */
      const read = (sql: string): Effect.Effect<QueryAnswer, LedgerUnavailable> =>
        Effect.andThen(
          settled,
          Effect.gen(function* () {
            const rows: Array<QueryAnswer["rows"][number]> = []
            for (let n = 0; n < PAGES; n++) {
              const answer = yield* page(sql, n)
              rows.push(...answer.rows)
              if (answer.rows.length < PAGE) return { ...answer, rows }
            }
            return { columns: [], rows, truncated: true }
          }),
        )

      return LedgerStore.of({
        write,
        settled,
        sessions: (filter) => Effect.map(read(sessionsSql(filter)), sessionRowsOf),
        units: (repo) => Effect.map(read(unitsSql(repo)), unitRowsOf),
        down: Effect.map(Ref.get(downSince), Option.map((was) => was.reason)),
      })
    }),
  )

/**
 * The server process's ledgers, one per binary and store, each with the callers holding it. Every plugin's entry
 * re-exports its source, so the server imports this file once and every plugin and location sees this one map. A
 * key's first caller puts its entry in the map before anything yields, so callers loading at once (two plugins, many
 * locations) all await the one client.
 */
interface Shared {
  readonly made: Deferred.Deferred<LedgerStore["Service"]>
  readonly scope: Scope.Closeable
  readonly holders: Ref.Ref<number>
}
const SHARED = new Map<string, Shared>()

/**
 * The ledger as `layer`, one per server process for its binary and store, held by every caller that builds it. A
 * caller's end (a plugin's or location's disposal, a server's clean stop) waits for the writes queued so far, within one
 * call's time, so a stop right after a write keeps it; the child goes on while any other caller holds it, and the last
 * caller's end closes it, so a process whose work is done is not kept alive by its ledger.
 */
export const shared = (config: Config) =>
  Layer.effect(
    LedgerStore,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const key = `${config.binary}\u0000${Option.getOrElse(config.store, () => "")}`
      const found = Option.fromUndefinedOr(SHARED.get(key))
      const entry = Option.getOrElse(found, () => ({ made: Deferred.makeUnsafe<LedgerStore["Service"]>(), scope: Scope.makeUnsafe(), holders: Ref.makeUnsafe(0) }))
      yield* Ref.update(entry.holders, (n) => n + 1)
      if (Option.isNone(found)) {
        SHARED.set(key, entry)
        // The client's scope is the holders', not any one caller's: no single plugin's or location's end ends the child.
        const built = yield* Layer.buildWithScope(layer(config), entry.scope).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.uninterruptible)
        yield* Deferred.succeed(entry.made, Context.get(built, LedgerStore))
      }
      const store = yield* Deferred.await(entry.made)
      yield* Effect.addFinalizer(() =>
        store.settled.pipe(
          Effect.andThen(Ref.updateAndGet(entry.holders, (n) => n - 1)),
          Effect.flatMap((left) => {
            if (left > 0) return Effect.void
            // The last holder: a caller after this one starts a new client.
            if (SHARED.get(key) === entry) SHARED.delete(key)
            return Scope.close(entry.scope, Exit.void)
          }),
        ),
      )
      return store
    }),
  )
