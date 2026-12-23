// Reports background questions to the host's orchestrate ledger: each asked question becomes one `question-ask`
// (command id `q:<session>:<id>`, `--session`, `--target`, `meta {id, header, options}`, with owner and review time);
// each answer or withdrawal becomes `question-answer` (`--close` on withdrawal). The plugin's sheet stays the store:
// when the ledger is down, ask and answer carry on unchanged and reports wait in the ledger's journal.
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Context, Data, DateTime, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Predicate, Ref, Schedule, Schema, Semaphore } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { LedgerCalls } from "@dotfiles/opencode-orchestrate/ledger-calls"
import * as Ledger from "@dotfiles/opencode-orchestrate/ledger-store"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { REASK_MS } from "@dotfiles/decider/owed"
import { asksOf, EMPTY, lastAskedOf, normalize, type Question, type Reason, type Sheet } from "../question.ts"
import { QuestionStore } from "../service.ts"

/** Who the questions plugin names as the actor on its ledger commands. */
export const ACTOR = Ledger.ACTOR

/** The binary tools the question reporter uses; an older binary missing them downs only the reporter. */
export const NEEDED_TOOLS = ["question-ask", "question-answer"] as const

/** The default path to Ergo's `orchestrate` binary on the host. */
export const DEFAULT_LEDGER_BINARY = `${TuiDirs.dirs().home.replace(/\/+$/, "")}/.local/bin/orchestrate`

const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

/** Plugin options the questions server decodes for its ledger reporting; all optional. */
export const Options = Schema.Struct({
  ledgerStore: Schema.optionalKey(Schema.String),
  ledgerJournal: Schema.optionalKey(Schema.String),
  ledgerRetryMs: Schema.optionalKey(Schema.Number),
  ledgerBinary: Schema.String.pipe(withDefault(DEFAULT_LEDGER_BINARY)),
})
export type Options = typeof Options.Type

/** The live `LedgerStore` and `LedgerCalls` layers from plugin `options` for `directory`. */
export const fromOptions = (options: Options, directory: string) =>
  Layer.mergeAll(
    ProcessLedgerStore.fromOptions(
      Option.fromUndefinedOr(options.ledgerStore),
      options.ledgerBinary,
      directory,
      Option.fromUndefinedOr(options.ledgerJournal),
      Option.fromUndefinedOr(options.ledgerRetryMs),
    ),
    ProcessLedgerStore.callsLayer({
      binary: options.ledgerBinary,
      store: Option.fromUndefinedOr(options.ledgerStore),
      directory,
      journal: Option.fromUndefinedOr(options.ledgerJournal),
      retryMs: Option.fromUndefinedOr(options.ledgerRetryMs),
    }),
  )

/** The reporter's handle: non-blocking hooks for sheet changes, plus `settled` for tests. */
export class Report extends Context.Service<
  Report,
  {
    readonly opened: (question: Question) => Effect.Effect<void>
    readonly answered: (sessionID: string, id: string, answer: string) => Effect.Effect<void>
    readonly closed: (sessionID: string, id: string, reason: Reason) => Effect.Effect<void>
    /** The question, owed, was put to the owner again: its review time moves to its next due time (one event, no new row). */
    readonly reasked: (question: Question) => Effect.Effect<void>
    readonly settled: Effect.Effect<void>
  }
>()("dotfiles-opencode/questions/Report") {}

/** The deterministic command id for asking question `id` in `sessionID`. */
export const commandIdOf = (sessionID: string, id: string): string => `q:${sessionID}:${id}`

const targetOf = (question: Question): string => Option.getOrElse(Option.fromUndefinedOr(question.to), () => "owner")

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const metaOf = (question: Question): string => {
  const header = Option.match(Option.fromUndefinedOr(question.header), {
    onNone: () => ({}),
    onSome: (value) => ({ header: value }),
  })
  const options = Option.match(Option.fromUndefinedOr(question.options), {
    onNone: () => ({}),
    onSome: (list) => ({
      options: list.map((choice) => ({
        label: choice.label,
        ...Option.match(Option.fromUndefinedOr(choice.description), {
          onNone: () => ({}),
          onSome: (description) => ({ description }),
        }),
      })),
    }),
  })
  return encodeJson({ id: question.id, ...header, ...options })
}

/** The `question-ask` write for an opened question. */
export const askCall = (question: Question): Extract<Ledger.LedgerWrite, { readonly _tag: "Call" }> => {
  const id = commandIdOf(question.sessionID, question.id)
  return Ledger.LedgerWrite.cases.Call.make({
    id,
    tool: "question-ask",
    args: {
      actor: ACTOR,
      commandID: id,
      session: question.sessionID,
      target: targetOf(question),
      prompt: question.question,
      assumption: question.assume,
      concreteAction: question.assume,
      meta: metaOf(question),
    },
  })
}

const closeKindOf = (reason: Reason): "superseded" | "dropped" => {
  if (reason === "superseded") return "superseded"
  return "dropped"
}

/** The `question-answer` write for an answered question. */
export const answerCall = (sessionID: string, questionId: string, ledgerId: number, answer: string): Extract<Ledger.LedgerWrite, { readonly _tag: "Call" }> =>
  Ledger.LedgerWrite.cases.Call.make({
    id: `qa:${sessionID}:${questionId}`,
    tool: "question-answer",
    args: {
      id: ledgerId,
      answer,
      withdraw: false,
      close: "done",
    },
  })

/**
 * The `review-set` write for a question put to the owner again: the ledger's question row (`ledgerId`) is due for
 * review when it is next due to be asked, so `leftover` lists it the day after, not the week after. One per ask.
 */
export const reviewCall = (question: Question, ledgerId: number): Extract<Ledger.LedgerWrite, { readonly _tag: "Call" }> => {
  const id = `qr:${question.sessionID}:${question.id}:${asksOf(question)}`
  return Ledger.LedgerWrite.cases.Call.make({
    id,
    tool: "review-set",
    args: {
      actor: ACTOR,
      commandID: id,
      kind: "question",
      key: String(ledgerId),
      reviewBy: DateTime.formatIso(DateTime.makeUnsafe(lastAskedOf(question) + REASK_MS)),
      why: `put to the owner again (ask ${asksOf(question)}); work waits on it`,
    },
  })
}

/** The `question-answer` write for a withdrawn, dismissed, superseded or dropped question. */
export const withdrawCall = (sessionID: string, questionId: string, ledgerId: number, reason: Reason): Extract<Ledger.LedgerWrite, { readonly _tag: "Call" }> =>
  Ledger.LedgerWrite.cases.Call.make({
    id: `qw:${sessionID}:${questionId}`,
    tool: "question-answer",
    args: {
      id: ledgerId,
      answer: reason,
      withdraw: true,
      close: closeKindOf(reason),
    },
  })

const decodeQuery = Schema.decodeUnknownOption(Ledger.QueryAnswer)
const decodeAskId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.Number }))

type LookupOutcome = Data.TaggedEnum<{
  readonly Found: { readonly found: Option.Option<number> }
  readonly Retry: {}
  readonly Drop: { readonly refusal: Ledger.Refusal }
}>
const LookupOutcome = Data.taggedEnum<LookupOutcome>()

const DEFAULT_RESOLVE_RETRY_MS = 100

/**
 * Reports question opens, answers and withdrawals against `LedgerCalls` and `LedgerStore` without ever failing or
 * blocking the caller.
 */
export const makeLayer = (resolveRetryMs: number = DEFAULT_RESOLVE_RETRY_MS) =>
  Layer.effect(
    Report,
    Effect.gen(function* () {
      const calls = yield* LedgerCalls
      const store = yield* LedgerStore
      const scope = yield* Effect.scope
      const knownIds = yield* Ref.make(new Map<string, number>())
      const askedKeys = yield* Ref.make(new Set<string>())
      const inFlight = yield* Ref.make(new Map<string, Deferred.Deferred<void>>())
      const pending = yield* Ref.make(new Set<Fiber.Fiber<unknown, unknown>>())
      const looping = yield* Ref.make(new Set<Fiber.Fiber<unknown, unknown>>())
      const askLock = yield* Semaphore.make(1)
      const usable = yield* Deferred.make<boolean>()

      const track = (waitWhenDown: boolean, task: Effect.Effect<void>): Effect.Effect<void> =>
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>()
          const fiber = yield* Deferred.await(ready).pipe(
            // Nothing is reported to a binary that lacks the question tools: it would refuse each report.
            Effect.andThen(Deferred.await(usable)),
            Effect.flatMap((ok) => Effect.when(task, Effect.succeed(ok))),
            Effect.catchCause((cause) => Effect.logWarning("questions: ledger report task failed", { cause })),
            Effect.ensuring(
              Effect.flatMap(Effect.fiber, (self) =>
                Ref.update(pending, (set) => withoutFiber(set, self)).pipe(
                  Effect.andThen(Ref.update(looping, (set) => withoutFiber(set, self))),
                ),
              ),
            ),
            Effect.forkIn(scope),
          )
          yield* Ref.update(pending, (set) => new Set(set).add(fiber))
          if (!waitWhenDown) yield* Ref.update(looping, (set) => new Set(set).add(fiber))
          yield* Deferred.done(ready, Exit.void)
        })

      const lookupId = Effect.fn("QuestionReport.lookupId")(function* (key: string) {
        const answer = yield* calls.call("query", { sql: `SELECT id FROM questions WHERE command_id = ${Ledger.quoted(key)} LIMIT 1` })
        return Option.flatMap(decodeQuery(answer), (decoded) =>
          Option.flatMap(Option.fromUndefinedOr(decoded.rows[0]), (first) => Ledger.numberAt(first, 0)),
        )
      })

      const rememberId = (key: string, id: number) =>
        Ref.update(knownIds, (map) => new Map(map).set(key, id)).pipe(
          Effect.andThen(Ref.update(askedKeys, (set) => withoutKey(set, key))),
        )

      const recordAsk = Effect.fn("QuestionReport.recordAsk")(function* (question: Question, done: Deferred.Deferred<void>) {
        const key = commandIdOf(question.sessionID, question.id)
        const write = askCall(question)
        return yield* askLock.withPermits(1)(calls.call("question-ask", write.args)).pipe(
          Effect.flatMap((result) =>
            Option.match(decodeAskId(result), {
              onNone: () => Effect.void,
              onSome: ({ id }) => rememberId(key, id),
            }),
          ),
          Effect.catchTag("LedgerUnavailable", () =>
            Ref.update(askedKeys, (set) => new Set(set).add(key)).pipe(Effect.andThen(store.write([write]))),
          ),
          Effect.catchTag("LedgerRefused", ({ refusal }) => {
            if (Ledger.isFault(refusal)) {
              return Ref.update(askedKeys, (set) => new Set(set).add(key)).pipe(Effect.andThen(store.write([write])))
            }
            if (Ledger.ALREADY.includes(refusal._tag)) {
              return lookupId(key).pipe(
                Effect.flatMap((found) => Option.match(found, { onNone: () => Effect.void, onSome: (id) => rememberId(key, id) })),
                Effect.ignore,
              )
            }
            return Effect.logWarning("questions: the ledger refused a question ask", { commandID: key, refusal: Ledger.refusalLine(refusal) })
          }),
          Effect.ensuring(
            Deferred.done(done, Exit.void).pipe(
              Effect.andThen(
                Ref.update(inFlight, (map) => {
                  const next = new Map(map)
                  if (next.get(key) === done) next.delete(key)
                  return next
                }),
              ),
            ),
          ),
        )
      })

      const resolveAndWrite = Effect.fn("QuestionReport.resolveAndWrite")(function* (
        key: string,
        buildWrite: (ledgerId: number) => Ledger.LedgerWrite,
      ) {
        const waiting = Option.fromUndefinedOr((yield* Ref.get(inFlight)).get(key))
        if (Option.isSome(waiting)) yield* Deferred.await(waiting.value)
        const cached = Option.fromUndefinedOr((yield* Ref.get(knownIds)).get(key))
        if (Option.isSome(cached)) {
          yield* store.write([buildWrite(cached.value)])
          return
        }
        yield* resolveLoop(key, buildWrite)
      })

      const resolveLoop = (key: string, buildWrite: (ledgerId: number) => Ledger.LedgerWrite): Effect.Effect<void> =>
        Effect.gen(function* () {
          const self = yield* Effect.fiber
          yield* Ref.update(looping, (set) => new Set(set).add(self))
          while (true) {
            yield* store.settled
            const cached = Option.fromUndefinedOr((yield* Ref.get(knownIds)).get(key))
            if (Option.isSome(cached)) {
              yield* store.write([buildWrite(cached.value)])
              return
            }
            const resolved = yield* lookupId(key).pipe(
              Effect.map((found): LookupOutcome => LookupOutcome.Found({ found })),
              Effect.catchTag("LedgerUnavailable", (): Effect.Effect<LookupOutcome> => Effect.succeed(LookupOutcome.Retry())),
              Effect.catchTag("LedgerRefused", ({ refusal }): Effect.Effect<LookupOutcome> => {
                if (Ledger.isFault(refusal)) return Effect.succeed(LookupOutcome.Retry())
                return Effect.succeed(LookupOutcome.Drop({ refusal }))
              }),
            )
            if (resolved._tag === "Found") {
              if (Option.isSome(resolved.found)) {
                yield* rememberId(key, resolved.found.value)
                yield* store.write([buildWrite(resolved.found.value)])
                return
              }
              const pendingAsk = (yield* Ref.get(askedKeys)).has(key)
              const isDown = Option.isSome(yield* store.down)
              if (!pendingAsk && !isDown) return
            }
            if (resolved._tag === "Drop") {
              yield* Effect.logWarning("questions: the ledger refused a question lookup", { commandID: key, refusal: Ledger.refusalLine(resolved.refusal) })
              return
            }
            yield* Effect.sleep(Duration.millis(resolveRetryMs))
          }
        })

      // Whether the binary offers the question tools, asked once per start without blocking the plugin's: one that lacks
      // them is said once, at warning, and nothing is reported to it; a ledger that is only down now keeps the reports in
      // its journal (it says why itself).
      yield* calls.needs(NEEDED_TOOLS).pipe(
        Effect.as(true),
        Effect.catchTag("LedgerUnavailable", (error) => {
          if (NEEDED_TOOLS.some((tool) => error.reason.includes(tool)))
            return Effect.as(Effect.logWarning("questions: the orchestrate ledger lacks question tools; questions are not reported to it", { reason: error.reason }), false)
          return Effect.as(Effect.logDebug("questions: the orchestrate ledger is down at start", { reason: error.reason }), true)
        }),
        Effect.flatMap((ok) => Deferred.succeed(usable, ok)),
        Effect.forkIn(scope),
      )

      const settled: Effect.Effect<void> = Effect.gen(function* () {
        while (true) {
          const active = yield* Ref.get(pending)
          if (active.size === 0) break
          const waiting = yield* Ref.get(looping)
          const immediate = [...active].filter((fiber) => !waiting.has(fiber))
          if (immediate.length > 0) {
            yield* Effect.forEach(immediate, Fiber.await, { discard: true })
            continue
          }
          if (Option.isSome(yield* store.down)) break
          const wentDown = store.down.pipe(
            Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced("20 millis") }),
            Effect.asVoid,
          )
          yield* Effect.raceFirst(Effect.forEach([...active], Fiber.await, { discard: true }), wentDown)
        }
        yield* store.settled
      })

      return Report.of({
        opened: Effect.fn("QuestionReport.opened")(function* (question: Question) {
          const key = commandIdOf(question.sessionID, question.id)
          if ((yield* Ref.get(knownIds)).has(key)) return
          const done = yield* Deferred.make<void>()
          yield* Ref.update(inFlight, (map) => new Map(map).set(key, done))
          yield* track(true, recordAsk(question, done))
        }),
        answered: Effect.fn("QuestionReport.answered")(function* (sessionID: string, id: string, answer: string) {
          const key = commandIdOf(sessionID, id)
          const cached = Option.fromUndefinedOr((yield* Ref.get(knownIds)).get(key))
          if (Option.isSome(cached) && !(yield* Ref.get(inFlight)).has(key)) {
            yield* track(true, store.write([answerCall(sessionID, id, cached.value, answer)]))
            return
          }
          yield* track(false, resolveAndWrite(key, (ledgerId) => answerCall(sessionID, id, ledgerId, answer)))
        }),
        closed: Effect.fn("QuestionReport.closed")(function* (sessionID: string, id: string, reason: Reason) {
          const key = commandIdOf(sessionID, id)
          const cached = Option.fromUndefinedOr((yield* Ref.get(knownIds)).get(key))
          if (Option.isSome(cached) && !(yield* Ref.get(inFlight)).has(key)) {
            yield* track(true, store.write([withdrawCall(sessionID, id, cached.value, reason)]))
            return
          }
          yield* track(false, resolveAndWrite(key, (ledgerId) => withdrawCall(sessionID, id, ledgerId, reason)))
        }),
        reasked: Effect.fn("QuestionReport.reasked")(function* (question: Question) {
          const key = commandIdOf(question.sessionID, question.id)
          const cached = Option.fromUndefinedOr((yield* Ref.get(knownIds)).get(key))
          if (Option.isSome(cached) && !(yield* Ref.get(inFlight)).has(key)) {
            yield* track(true, store.write([reviewCall(question, cached.value)]))
            return
          }
          yield* track(false, resolveAndWrite(key, (ledgerId) => reviewCall(question, ledgerId)))
        }),
        settled,
      })
    }),
  )

export const layer = makeLayer()

/** A no-op reporter for tests and environments without a ledger. */
export const noop: Report["Service"] = Report.of({
  opened: () => Effect.void,
  answered: () => Effect.void,
  closed: () => Effect.void,
  reasked: () => Effect.void,
  settled: Effect.void,
})

/**
 * Builds the ledger reporter from an explicit layer, ambient `LedgerCalls` / `LedgerStore`, or the host's
 * `FileSystem | Path | ChildProcessSpawner` (when present, as in OpenCode); returns `noop` when none is available.
 */
export const buildReport = Effect.fn("QuestionReport.build")(function* (
  options: Options,
  directory: string,
  override?: Layer.Layer<LedgerCalls | LedgerStore>,
) {
  const provided = Option.all({
    calls: yield* Effect.serviceOption(LedgerCalls),
    store: yield* Effect.serviceOption(LedgerStore),
  })
  const platformFs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const platform = Option.all({
    fs: platformFs,
    path: yield* Effect.serviceOption(Path.Path),
    spawner: yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  }).pipe(
    Option.map(({ fs, path, spawner }) =>
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, fs),
        Layer.succeed(Path.Path, path),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  )
  // A host with no ledger binary (an older host, a scratch server) is a normal host: nothing to report to, said once at
  // debug level only.
  const binaryThere = yield* Option.match(platformFs, {
    onNone: () => Effect.succeed(false),
    onSome: (fs) => fs.exists(options.ledgerBinary).pipe(Effect.orElseSucceed(() => false)),
  })
  const hosted = Option.filter(platform, () => binaryThere)
  if (Predicate.isUndefined(override) && Option.isNone(provided) && Option.isSome(platform) && !binaryThere)
    yield* Effect.logDebug("questions: no orchestrate binary on this host; questions are not reported to a ledger", { binary: options.ledgerBinary })
  const ledgerLayer = Option.orElse(Option.fromUndefinedOr(override), () =>
    Option.orElse(
      Option.map(provided, ({ calls, store }) => Layer.merge(Layer.succeed(LedgerCalls, calls), Layer.succeed(LedgerStore, store))),
      () => Option.map(hosted, (host) => fromOptions(options, directory).pipe(Layer.provide(host))),
    ),
  )
  return yield* Option.match(ledgerLayer, {
    onNone: () => Effect.succeed(noop),
    onSome: (built) => Effect.map(Layer.build(layer.pipe(Layer.provide(built))), (services) => Context.get(services, Report)),
  })
})

const withoutFiber = (set: ReadonlySet<Fiber.Fiber<unknown, unknown>>, target: Fiber.Fiber<unknown, unknown>): Set<Fiber.Fiber<unknown, unknown>> => {
  const next = new Set(set)
  next.delete(target)
  return next
}

const withoutKey = (set: ReadonlySet<string>, key: string): Set<string> => {
  const next = new Set(set)
  next.delete(key)
  return next
}

/** Put to the owner again: one review-set event on each such question's own row. */
const reportReasked = (report: Report["Service"], beforeById: ReadonlyMap<string, Question>, after: Sheet) =>
  Effect.forEach(
    after.rows.filter((row) => Option.exists(Option.fromUndefinedOr(beforeById.get(row.id)), (prev) => asksOf(row) > asksOf(prev))),
    report.reasked,
    { discard: true },
  )

/** Reports every question change between `before` and `after` sheets to `report`. */
export const reportDiff = Effect.fn("QuestionReport.diff")(function* (report: Report["Service"], before: Sheet, after: Sheet) {
  const beforeById = new Map(before.rows.map((row) => [row.id, row]))
  const afterById = new Map(after.rows.map((row) => [row.id, row]))
  const openedQuestions = new Set<string>()
  for (const row of after.rows) {
    if (!beforeById.has(row.id) && Predicate.isUndefined(row.answered)) {
      openedQuestions.add(normalize(row.question))
      yield* report.opened(row)
    }
  }
  for (const row of after.rows) {
    const prev = Option.fromUndefinedOr(beforeById.get(row.id))
    const answered = Option.fromUndefinedOr(row.answered)
    if (Option.isSome(prev) && Predicate.isUndefined(prev.value.answered) && Option.isSome(answered)) {
      if (answered.value.dismissed === true) {
        yield* report.closed(row.sessionID, row.id, "dismissed")
      } else {
        yield* report.answered(row.sessionID, row.id, answered.value.answer)
      }
    }
  }
  yield* reportReasked(report, beforeById, after)
  for (const prev of before.rows) {
    if (Predicate.isUndefined(prev.answered) && !afterById.has(prev.id)) {
      let reason: Reason = "withdrawn"
      if (openedQuestions.has(normalize(prev.question))) reason = "superseded"
      yield* report.closed(prev.sessionID, prev.id, reason)
    }
  }
})

/** Wraps `store` so every committed write or removal reports question opens, answers and withdrawals to `report`. */
export const wrapStore = (
  store: QuestionStore["Service"],
  report: Report["Service"],
  lastSeen: Map<string, Sheet> = new Map(),
): QuestionStore["Service"] =>
  QuestionStore.of({
    read: Effect.fn("QuestionReport.read")(function* (sessionID: string) {
      const sheet = yield* store.read(sessionID)
      lastSeen.set(sessionID, sheet)
      return sheet
    }),
    writeIf: Effect.fn("QuestionReport.writeIf")(function* (sessionID: string, sheet: Sheet, rev: Option.Option<number>) {
      const before = Option.getOrElse(Option.fromUndefinedOr(lastSeen.get(sessionID)), () => EMPTY)
      const wrote = yield* store.writeIf(sessionID, sheet, rev)
      if (!wrote) return false
      lastSeen.set(sessionID, { ...sheet, rev: Option.getOrElse(rev, () => 0) + 1 })
      yield* reportDiff(report, before, sheet)
      return true
    }),
    replace: Effect.fn("QuestionReport.replace")(function* (sessionID: string, sheet: Sheet) {
      const before = yield* Option.match(Option.fromUndefinedOr(lastSeen.get(sessionID)), {
        onSome: Effect.succeed,
        onNone: () => store.read(sessionID).pipe(Effect.orElseSucceed(() => EMPTY)),
      })
      yield* store.replace(sessionID, sheet)
      const after = yield* store.read(sessionID).pipe(Effect.orElseSucceed(() => sheet))
      lastSeen.set(sessionID, after)
      yield* reportDiff(report, before, sheet)
    }),
    remove: Effect.fn("QuestionReport.remove")(function* (sessionID: string) {
      const before = yield* Option.match(Option.fromUndefinedOr(lastSeen.get(sessionID)), {
        onSome: Effect.succeed,
        onNone: () => store.read(sessionID).pipe(Effect.orElseSucceed(() => EMPTY)),
      })
      lastSeen.delete(sessionID)
      yield* store.remove(sessionID)
      yield* reportDiff(report, before, EMPTY)
    }),
    sessions: store.sessions,
    sheets: store.sheets,
  })
