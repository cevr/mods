// The kernel model's handlers: each gathers what one moment of a session's
// kernel needs from the outside systems (the session, its tools, its worker,
// its stored bindings), has the KernelSession aggregate decide it, and keeps
// what was recorded. A call's answer is the CellAnswer view of what that call
// recorded, with the images its cell attached read through Files. The
// aggregate is the one decision entry point, so the stories run exactly what
// these do. The plugin calls these and nothing else.
import { Array as Arr, Cause, Clock, Context, Deferred, Effect, Exit, Fiber, FiberMap, Layer, Match, Option, Predicate, Random, Schema, Semaphore, Stream, SynchronizedRef } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { cellAnswerOf, endUnsavedNote, read, readOnce, unkeptNote, unsavedNote, type Answer } from "./answer.ts"
import { imageOf, MAX_IMAGE_BYTES, replyOf, type Reply } from "./attachment.ts"
import { answeredWords, lostWords, stoppedWords, unrunWords, unsavedWords, type Standing } from "./cell-line.ts"
import { viewOf } from "./output.ts"
import { isRoutine } from "./routine.ts"
import type { Json, Omission, Snapshot } from "./frame.ts"
import { answerOf, CellTime, CellTimed, CellTimeNoticed, NOTICE_DESCRIPTION, noticeDue, noticeText, type CellTimeState, type TimeAnswer } from "./cell-time.ts"
import { type CutNote, KernelSession, LoseKernel, RecordCell, ResetKernel, StartKernel, StopKernel, type Command, type Event, KernelSessionId, type KernelSessionState, type StopReason } from "./session.ts"
import { CacheClock, CallHandles, CellTimes, Children, Files, HANDLE_ACTIONS, Notices, Sessions, Snapshots, Toolbox, Wakes, Unfinished, Workers, settleOf, type CallOutcome, type Cell, type CellTools, type ContinuationEnd, type Cut, type Detached, type HandleAction, type How, type SessionUnreadable, type Stands, type Taken } from "./service.ts"
import type { Engine } from "./engine.ts"
import type { CutMark } from "./operations.ts"
import { type CacheTime, type Running, STATUS_DESCRIPTION, statusDue, statusLines, warm } from "./status.ts"
import { nothingShown, type Shown } from "./shown.ts"
import { CallFailed } from "./tools.ts"
import { endLine, readyLine } from "./log-lines.ts"
import { stoppable, stopWithin } from "./stop.ts"
import { clampShell, heldAnswer, holdOf, waitOf, type Role } from "./hold.ts"
import { takesEnd } from "./waiting.ts"

/** What a continuation's handle ran, as its letter names it. */
const CONTINUATION_NOTE = "the work a cell left running past its top level"
/** What a running cell's letter calls it: its description, else its first line. */
const cellNote = (call: Call): string =>
  Option.getOrElse(call.description, () => call.code.trim().split("\n")[0] ?? "")

/** A running cell's end as its row's: a compute cut is a failure. */
const SETTLES = { succeeded: "succeeded", failed: "failed", cut: "failed", lost: "lost" } as const satisfies Record<ContinuationEnd["outcome"], CallOutcome>

/** What the call a cell stood in answered, held to half the view. */
const lostAnswered = (end: ContinuationEnd, viewChars: number) =>
  Option.map(Option.fromUndefinedOr(end.answered), (answer) => ({ text: viewOf(answer, Math.floor(viewChars / 2)), state: Option.fromUndefinedOr(end.answeredState) }))

/** Why a cell that ran on was stopped, and the lines it did not run. */
const cutWords = (end: ContinuationEnd, at: Standing, viewChars: number): string => {
  if (end.unwritten === true) return `The line it was to run next could not be stored, so it was ${stoppedWords(at)}${Option.match(lostAnswered(end, viewChars), { onNone: () => "", onSome: (answer) => answeredWords(at, answer) })}`
  return `It used its compute limit and was stopped at line ${at.line}${Option.match(unrunWords(at), { onNone: () => "", onSome: (unrun) => `; ${unrun}` })}`
}

/** The end of a cell that ran on, as its row settles: a compute cut fails and names the lines not run; a lost one says where it stopped, the lines not run and what its call answered. */
const cellSettled = (end: ContinuationEnd, at: Standing, viewChars: number): readonly [CallOutcome, Json] => {
  const words = Match.value(end.outcome).pipe(
    Match.when("cut", () => [end.output, cutWords(end, at, viewChars)]),
    // Its words first, so a long output never cuts the lines off.
    Match.when("lost", () => [lostWords(at, lostAnswered(end, viewChars)), end.output]),
    Match.orElse(() => [end.output]),
  )
  return [SETTLES[end.outcome], viewOf(words.filter((each) => each !== "").join("\n"), viewChars)]
}

/**
 * Whether a cell's end is routine (H13): it succeeded, printed nothing since its answer, has no last value, and called
 * only routine tools since. One that called none waited on a timer or its own work, which is what its end tells.
 */
const isQuiet = (end: ContinuationEnd): boolean =>
  end.outcome === "succeeded" && end.output === "" && Option.exists(Option.fromUndefinedOr(end.since), (since) => since.length > 0 && since.every(isRoutine))

/** What lost work that stands at no line says: its last call, and what that answered when it is known. */
const lastCallWords = (end: ContinuationEnd): string =>
  Option.match(Option.fromUndefinedOr(end.lastCall), {
    onNone: () => "",
    onSome: (call) => `Its last call was tools.${call}; nothing after it ran${Option.match(Option.fromUndefinedOr(end.answered), { onNone: () => "", onSome: (answer) => `; the call answered: ${answer}` })}`,
  })

/** A psychoscript continuation's end as its handle settles: a compute cut fails, with what it wrote. */
const continuationSettled = (end: ContinuationEnd): readonly [CallOutcome, Json] =>
  Match.value(end.outcome).pipe(
    Match.when("cut", (): readonly [CallOutcome, Json] => ["failed", `It used its compute and was stopped. ${end.output}`]),
    Match.when("lost", (): readonly [CallOutcome, Json] => ["lost", [`${lastCallWords(end)}${unsavedWords(end.unsaved)}`.replace(/^; /, ""), end.output].filter((each) => each !== "").join("\n")]),
    Match.orElse((outcome): readonly [CallOutcome, Json] => [outcome, end.output]),
  )

/** A running cell's end, or that of work left past a top level, as its row settles. */
const endSettled = (end: ContinuationEnd, viewChars: number): readonly [CallOutcome, Json] => {
  const [outcome, value] = Option.match(Option.fromUndefinedOr(end.at), { onNone: () => continuationSettled(end), onSome: (at) => cellSettled(end, at, viewChars) })
  // Before its words, as an answer has its notes: a long output never cuts them off.
  return [outcome, Option.match(Option.fromUndefinedOr(end.saved), { onNone: () => value, onSome: (saved) => `${saved}\n${String(value)}`.trimEnd() })]
}

/** What a kept call ran, as its handle's letter names it: a shell's command, else the call's description, else its input. */
const noteOf = (input: Json): string =>
  Option.getOrElse(
    Option.orElse(
      Option.map(Schema.decodeUnknownOption(Schema.Struct({ command: Schema.String }))(input), (shell) => shell.command),
      () => Option.map(Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }))(input), (call) => call.description),
    ),
    () => Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(input),
  )

/** The kernel's settings, from the plugin's options. */
export interface Config {
  /** A session's worker is stopped after this long without a call, in ms. */
  readonly idleMs: number
  /** The characters of output the model sees per call. */
  readonly viewChars: number
  /** The engine each session's cells run on, which its answers' words follow; Bun when absent. */
  readonly engineOf?: (session: KernelSessionId) => Engine
}

/**
 * What `tools.handles.<action>` does, as `tools.list()` shows it. Each call form it names runs as written, with `id`
 * the handle's id: get, cancel and wait take the id alone or `{ id }`.
 */
const HANDLE_WORDS: Record<CellHandleAction, string> = {
  get: "tools.handles.get(id) or tools.handles.get({ id }): a handle of this session at once: { state: \"open\" }, or { state: \"settled\", disposition, value }. Its end wakes this session.",
  list: "tools.handles.list(): this session's handles of every kind (its running cells, calls, shells and subagents), each a live one { id, state, runtimeMs, … } with refresh() and stop(), a running cell's with its line, lines and call; tools.handles.handle(id) builds one again from its id.",
  cancel: "tools.handles.cancel(id) or tools.handles.cancel({ id }): stops an open handle's work; no letter follows.",
  wait: "tools.handles.wait(id) or tools.handles.wait({ id, ms }): waits for a handle's end, at most `ms` (left out: no limit of its own); then reads it as get does.",
}

/** The shell tool's name, whose own limits hold a cell (hold.ts `clampShell`). */
const SHELL = "shell"

/**
 * The shell's call as a cell of `role` makes it: its limit clamped to the hold, at most the cell's remaining wait, and
 * the call told bounded (`How.bounded`), so its running answer is in before the cell's cut is decided. A running
 * answer the hold gave back says so in its `note` (hold.ts `heldAnswer`).
 */
const heldShell = (id: string, role: Role, input: Json, how: Option.Option<How>, call: (input: Json) => Effect.Effect<Json, CallFailed>) =>
  Option.match(
    Option.flatMap(
      Option.filter(how, () => id === SHELL),
      (told) => Option.map(holdOf(role, told.remainingMs), (hold) => ({ hold, told })),
    ),
    {
      onNone: () => call(input),
      onSome: ({ hold, told }) =>
        Option.match(Option.fromUndefinedOr(told.bounded), { onNone: () => Effect.void, onSome: (bounded) => bounded }).pipe(
          Effect.andThen(Effect.map(call(clampShell(input, hold)), (answer) => heldAnswer(input, hold, answer))),
        ),
    },
  )

/** The tools whose answer is already a live handle with its own deliverer: never a `call` handle (one thing, one wake). */
const OWN = new Set([SHELL, "subagent"])

/** A call's hold: none when the cell asked for its handle, else its role's. */
const holdFor = (how: How, hold: number) => {
  if (how.explicit) return 0
  return hold
}

/** Who a call's cell runs for: an automation's, else a root session's, else a subagent's. */
const roleOf = (automation: boolean, root: boolean): Role => {
  if (automation) return "automation"
  if (root) return "root"
  return "subagent"
}

/** A handle action's input: the id alone stands for `{ id }`. */
const askOf = (input: Json): Json => Option.getOrElse(Option.map(Option.liftPredicate(input, Predicate.isString), (id) => ({ id })), () => input)

/** What a cell asks of its handles: the registry's, and `wait`, which the kernel answers from the call it keeps. */
type CellHandleAction = HandleAction | "wait"
const CELL_HANDLE_ACTIONS: ReadonlyArray<CellHandleAction> = [...HANDLE_ACTIONS, "wait"]

/** `tools.handles.wait`'s input. */
const WaitAsk = Schema.Struct({ id: Schema.String, ms: Schema.optionalKey(Schema.Finite) })
const decodeWait = Schema.decodeUnknownEffect(WaitAsk)

/** A handle action's input as the registry takes it, and its answer to a cancel that ended an open handle. */
const ById = Schema.Struct({ id: Schema.String })
const decodeStopped = Schema.decodeUnknownOption(Schema.Struct({ cancelled: Schema.Literal(true) }))

/** The registry's list, its handles as they come. */
const decodeHandles = Schema.decodeUnknownOption(Schema.StructWithRest(Schema.Struct({ handles: Schema.Array(Schema.Record(Schema.String, Schema.Json)) }), [Schema.Record(Schema.String, Schema.Json)]))

/** How long before the cell's bound a wait gives up, so the wait itself is never what the bound cuts. */
export const WAIT_MARGIN_MS = 50

/** A cut's record as the next cell reads it at `kernel.cut`: why, each call and how it stands, the maps in flight and the timers awaited. */
const recordOf = (cut: Cut): Json => ({
  reason: cut.reason,
  calls: cut.calls.map((call) => ({ ...call })),
  maps: cut.maps.map((map) => ({ ...map })),
  sleeps: cut.sleeps,
})

/** How long the plugin's end waits for the saves its ended cells began. */
const END_SAVE_MS = 1_000
/** How many sessions' workers save at once as the kernel stops; one that finds no time is named instead. */
const SAVES_AT_ONCE = 8

/** What a call interrupted under its cell records: the worker was killed with it. */
export const ABORTED = "Aborted: the kernel worker was stopped and its state since the last call is lost"

/**
 * What a restore lost: each name the last snapshot stored that the new worker
 * did not define, once, in the snapshot's order. A bare import has no name.
 */
export const lostOf = (stored: ReadonlyArray<string>, restored: ReadonlyArray<string>): ReadonlyArray<string> => {
  const kept = new Set(restored)
  return [...new Set(stored)].filter((name) => name !== "" && !kept.has(name))
}

/** The session's bindings as a cell's record names them, when its worker keeps them in its own file: their bytes and the largest. */
const heldOf = (snapshot: Option.Option<Snapshot>) =>
  Option.match(Option.flatMap(snapshot, (each) => Option.fromUndefinedOr(each.kept)), { onNone: () => ({}), onSome: (report) => ({ held: { bytes: report.held, largest: report.largest.map((each) => each.name) } }) })

/** One kernel call, as the model takes it. */
export interface Call {
  readonly session: KernelSessionId
  /** The agent the call runs as: its rules filter the cell's tools. */
  readonly agent: string
  readonly code: string
  readonly reset: boolean
  /** The cell's header, when the call gave one: the hour's longest cells are named by it. */
  readonly description: Option.Option<string>
  /** The header a cell with no description is named by, read at its end: what it ran (summary.ts `headerOf`). */
  readonly header?: () => Option.Option<string>
  /** An automation's call: no session waits on it, so its cell is never cut (spec "How a cell ends", rule 5). */
  readonly automation?: boolean
  /** Whether one of the session's permission asks is open now: the waiting clock stands still while it is. */
  readonly asking?: Effect.Effect<boolean>
}

/** A call's time, named by its header when it had one. */
const cellTimed = (fields: Omit<CellTimed, "_tag" | "description">, description: Option.Option<string>): CellTimed =>
  Option.match(description, {
    onNone: () => CellTimed.make(fields),
    onSome: (header) => CellTimed.make({ ...fields, description: header }),
  })

export class Kernel extends Context.Service<
  Kernel,
  {
    /**
     * Runs one cell in the session's kernel, starting a worker from the stored
     * bindings when none runs. A session's calls run one at a time. The cell's
     * tools are the call's own (Toolbox). The reply carries the images the cell
     * attached; a path it could not attach is a line in its text.
     */
    readonly run: (call: Call) => Effect.Effect<Reply, SessionUnreadable, Toolbox>
    /** The session was deleted: its worker stops and its stored bindings go. */
    readonly deleted: (session: KernelSessionId) => Effect.Effect<void>
    /** The session's earlier answers are out of its reach (a compaction, a revert): what it reads next is shown whole. */
    readonly forgetShown: (session: KernelSessionId) => Effect.Effect<void>
    /** Each session's last hour in cells (cell-time.ts), as the `time` RPC answers it. */
    readonly time: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<TimeAnswer>
    /**
     * Whether an owner's prompt waits in the session's inbox: while one does, no call of its cell holds it, and every
     * hold in flight ends now, so the cell gives the turn back and the prompt is read.
     */
    readonly prompted: (session: KernelSessionId, waiting: boolean) => Effect.Effect<void>
  }
>()("dotfiles-opencode/kernel/Kernel") {}

/** A session's kernel state, and what keeps its calls in order. */
interface Entry {
  readonly state: SynchronizedRef.SynchronizedRef<KernelSessionState>
  readonly calls: Semaphore.Semaphore
  /** The last cut's record, which the next cell reads as `kernel.cut`. */
  lastCut: Option.Option<Json>
  /** What a worker started between its calls recorded: its next answer tells it. */
  readonly untold: Array<Event>
  /** What the session was shown since its last compaction (shown.ts): a subagent's alone, in memory only. */
  shown: Shown
  /** One at a time: the ends of the session's cells that ran on, each with its save. */
  readonly ends: Semaphore.Semaphore
  /** A cell that ran on ended since the last save was asked for: its bindings are owed one. */
  owed: boolean
  /** The names the last save left out, each named by then; none before this kernel's first save. */
  leftOut: Option.Option<ReadonlySet<string>>
}

export const layer = (config: Config) =>
  Layer.effect(
    Kernel,
    Effect.gen(function* () {
      const engineOf = Option.getOrElse(Option.fromUndefinedOr(config.engineOf), () => (_session: KernelSessionId): Engine => "bun")
      const workers = yield* Workers
      const snapshots = yield* Snapshots
      const sessions = yield* Sessions
      const files = yield* Files
      const cellTimes = yield* CellTimes
      const notices = yield* Notices
      const handles = yield* CallHandles
      const cacheClock = yield* CacheClock
      const wakes = yield* Wakes
      // Without a host to say, a session has no running subagents to name.
      const children = yield* Effect.serviceOption(Children)
      /** Each session's last hour in cells, read from the store at its first use: a restart keeps it. */
      const times = yield* SynchronizedRef.make<ReadonlyMap<KernelSessionId, CellTimeState>>(new Map())
      /** The sessions' views, each read once; the map with any read now. */
      const viewsOf = Effect.fnUntraced(function* (held: ReadonlyMap<KernelSessionId, CellTimeState>, sessions: ReadonlyArray<KernelSessionId>) {
        const map = new Map(held)
        for (const session of sessions) if (!map.has(session)) map.set(session, yield* cellTimes.load(session))
        return map
      })

      /**
       * Folds one cell's time into its session's view and keeps it; a session now over the bound and not told within
       * the hour is told once, without a turn. Recording never fails the call.
       */
      const timed = (session: KernelSessionId, event: CellTimed) =>
        SynchronizedRef.modifyEffect(times, (held) =>
          Effect.gen(function* () {
            const map = yield* viewsOf(held, [session])
            const recorded = CellTime.evolve(map.get(session) ?? CellTime.initial, event)
            const due = noticeDue(recorded, session, event.endedAt)
            const next = Option.match(due, {
              onNone: () => recorded,
              onSome: () => CellTime.evolve(recorded, CellTimeNoticed.make({ session, at: event.endedAt })),
            })
            yield* cellTimes.save(session, next)
            return [due, new Map(map).set(session, next)] as const
          }),
        ).pipe(
          Effect.flatMap((due) =>
            Option.match(due, {
              onNone: () => Effect.void,
              onSome: (reading) => notices.tell(session, { text: noticeText(reading), description: NOTICE_DESCRIPTION }),
            }),
          ),
          Effect.catchCause((cause) => Effect.logWarning("kernel: could not record a cell's time", { session, cause })),
        )
      /** Each session's idle timer; a new call or a deletion cancels it. */
      const idle = yield* FiberMap.make<KernelSessionId>()
      const entries = new Map<KernelSessionId, Entry>()
      const plugin = yield* Effect.scope

      const entryOf = (session: KernelSessionId) =>
        Effect.gen(function* () {
          const existing = entries.get(session)
          if (existing !== undefined) return existing
          const created: Entry = { state: yield* SynchronizedRef.make(KernelSession.initial), calls: yield* Semaphore.make(1), lastCut: Option.none(), untold: [], shown: nothingShown, ends: yield* Semaphore.make(1), owed: false, leftOut: Option.none() }
          entries.set(session, created)
          return created
        })

      /** Stores a snapshot's bindings in the store's entry, unless its worker stored them in its own file. */
      const keep = (session: KernelSessionId, snapshot: Snapshot) =>
        Option.match(Option.fromUndefinedOr(snapshot.kept), { onNone: () => snapshots.save(session, snapshot.bindings), onSome: () => Effect.void })

      /** Stores what a worker gave, then has the cells that run on name it no more. */
      const store = (session: KernelSessionId, taken: Taken) => Effect.andThen(keep(session, taken), taken.landed ?? Effect.void)

      /** Takes the worker's bindings and stores them: with them is what every cell that ended by now set. */
      const save = (session: KernelSessionId, entry: Entry, role: Role) =>
        Effect.gen(function* () {
          // Before it is asked for: a cell that ends as it is taken may be past it, and is owed the next.
          entry.owed = false
          const taken = yield* workers.snapshot(session, Option.getOrUndefined(waitOf(role)))
          yield* store(session, taken)
          return taken
        })

      /** What `snapshot` left out that no save before it did, all of it when there was none; from now on it is named. */
      const newlyLeftOut = (entry: Entry, snapshot: Snapshot) => {
        const before = Option.getOrElse(entry.leftOut, (): ReadonlySet<string> => new Set())
        entry.leftOut = Option.some(new Set(snapshot.omitted.map((each) => each.name)))
        return snapshot.omitted.filter((each) => !before.has(each.name))
      }
      /** Those an answer names beside its cell's own: what a cell that runs on, or ended, made. What an earlier kernel's saves left out is no news. */
      const othersOf = (entry: Entry, snapshot: Snapshot) => {
        const known = Option.isSome(entry.leftOut)
        return { others: newlyLeftOut(entry, snapshot).filter(() => known).map((each) => each.name) }
      }

      /** Have the aggregate decide a command against the session's state, and fold what it records in. */
      const send = (entry: Entry, command: Command) =>
        SynchronizedRef.modifyEffect(entry.state, (state) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => KernelSession.decide(state, command, now)),
            Effect.map((events): readonly [ReadonlyArray<Event>, KernelSessionState] => [events, fold(KernelSession, events, state)]),
          ),
        )

      // ── the calls a cut kept running ──

      /** Each kept call by its handle: its session, and the call itself, to stop it. */
      const kept = new Map<string, { readonly session: KernelSessionId; readonly call: Detached }>()
      /** Each session's holds in flight, each ended at once when the owner's prompt reaches the session. */
      const holds = new Map<KernelSessionId, Set<Deferred.Deferred<void>>>()
      /** Sessions with an owner's prompt waiting in their inbox: no call of their cells holds them. */
      const released = new Set<KernelSessionId>()

      const prompted = (session: KernelSessionId, waiting: boolean) =>
        Effect.sync(() => {
          if (!waiting) return void released.delete(session)
          released.add(session)
          for (const set of Option.toArray(Option.fromUndefinedOr(holds.get(session)))) for (const hold of set) Deferred.doneUnsafe(hold, Effect.void)
        })

      /** `wait` until `hold` passes or the owner's prompt ends the session's holds; none when the hold ran out first. */
      const heldUntil = <A, E>(session: KernelSessionId, hold: number, wait: Effect.Effect<A, E>): Effect.Effect<Option.Option<A>, E> =>
        Effect.gen(function* () {
          if (released.has(session)) return yield* wait.pipe(Effect.timeoutOption(0))
          const ended = yield* Deferred.make<void>()
          const set = Option.getOrElse(Option.fromUndefinedOr(holds.get(session)), () => new Set<Deferred.Deferred<void>>())
          holds.set(session, set.add(ended))
          return yield* wait.pipe(
            Effect.timeoutOption(hold),
            Effect.raceFirst(Deferred.await(ended).pipe(Effect.as(Option.none<A>()))),
            Effect.ensuring(Effect.sync(() => void set.delete(ended))),
          )
        })

      /** Each handle id the hold or a cut has taken: one of them records it, and the other leaves it be. */
      const claimed = new Set<string>()
      /** A call runs apart from the plugin's scope, whose close would await one that ignores its stop: the close stops each within the grace. */
      const forkCall = yield* stoppable()
      /** Each kept call a cell waited on (`tools.handles.wait`): its end wakes the session whatever its tool. */
      const awaited = new Set<string>()
      /** Each kept call's observer, in the plugin's scope: it tells the registry the call's end. */
      const observers = yield* FiberMap.make<string>()

      /** The call's end, observed from the call itself (spec rule 3), told to the registry once; a stopped call tells nothing. */
      const observe = (id: string, call: Detached, tools: CellTools) =>
        Effect.exit(call.result).pipe(
          Effect.flatMap((exit) => {
            // The call's end as its kernel call's record has it, written as it ended (before its answer came here).
            const record = Option.flatMap(Option.fromUndefinedOr(tools.settled), (settled) => settled(id))
            if (Exit.isSuccess(exit)) {
              const settled = settleOf(exit.value)
              if (settled.disposition === "started") return handles.settle(id, "started", Option.none(), Option.some(settled.to), record, awaited.has(id))
              return handles.settle(id, "succeeded", Option.some(settled.value), Option.none(), record, awaited.has(id))
            }
            if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void
            const failed = Option.getOrElse(Cause.findErrorOption(exit.cause), () => new CallFailed({ message: Cause.pretty(exit.cause) }))
            // The owner's no is final (H10): told as `declined`, which starts no turn.
            if (failed.declined === true) return handles.settle(id, "declined", Option.some(failed.message), Option.none(), record, awaited.has(id))
            return handles.settle(id, "failed", Option.some(failed.message), Option.none(), record, awaited.has(id))
          }),
          Effect.ensuring(
            Effect.sync(() => {
              kept.delete(id)
              awaited.delete(id)
            }),
          ),
        )

      /** Stops a kept call and its observer, or a continuation: a cancel, the owner's stop, or its session's end. */
      const cancel = (id: string) =>
        Effect.suspend(() => {
          const going = Option.fromUndefinedOr(continuing.get(id))
          // A continuation's handle is cancelled already (the registry's word): its end settles nothing more.
          continuing.delete(id)
          if (Option.isSome(going)) return Effect.andThen(going.value.cancel, restIdle(going.value.session))
          const found = kept.get(id)
          kept.delete(id)
          return Effect.all([FiberMap.remove(observers, id), Option.match(Option.fromUndefinedOr(found), { onNone: () => Effect.void, onSome: (each) => each.call.interrupt })], { discard: true })
        })

      /**
       * Told as lost by the registry of the plugins' next instance, while a turn keeps this one: its cell runs no line on,
       * and an end it waited on is the host's to tell. A command it ran goes on, and the letter tells that one's end.
       * One that ended already is told as it ended, once its save lands or has had its moment.
       */
      const leave = (id: string) =>
        Effect.suspend(() => {
          const going = Option.fromUndefinedOr(continuing.get(id))
          continuing.delete(id)
          if (Option.isSome(going)) return Effect.andThen(going.value.leave, restIdle(going.value.session))
          const over = Option.fromUndefinedOr(ending.get(id))
          if (Option.isSome(over)) return Deferred.await(over.value.done).pipe(Effect.timeoutOption(END_SAVE_MS), Effect.andThen(tellEnd({ ...over.value.end, saved: endUnsavedNote })))
          return Effect.forEach(Option.toArray(Option.filter(Option.fromUndefinedOr(kept.get(id)), ({ call }) => takesEnd(call))), () => cancel(id), { discard: true })
        })

      // ── the cells that run on past their answer ──

      /** Each running cell's handle, from its answer until its end is told: its session, since when, where it stands now, and how to stop it. */
      const continuing = new Map<string, { readonly session: KernelSessionId; readonly startedAt: number; readonly stands: Option.Option<Stands>; readonly lost: Effect.Effect<ContinuationEnd>; readonly cancel: Effect.Effect<ReadonlyArray<Detached>>; readonly leave: Effect.Effect<void> }>()
      const runsIn = (session: KernelSessionId) => [...continuing.values()].some((each) => each.session === session)

      /**
       * Stops the session's worker once it has been idle: no call, and no cell that runs on. The time counts from the
       * last call or the last such cell's end, whichever is later.
       */
      const restIdle = (session: KernelSessionId) => {
        if (busy.has(session) || runsIn(session)) return FiberMap.remove(idle, session)
        const rest = Effect.suspend(() => {
          if (busy.has(session) || runsIn(session)) return Effect.void
          return stop(session, "idle")
        })
        return Effect.asVoid(FiberMap.run(idle, session, Effect.sleep(config.idleMs).pipe(Effect.andThen(rest))))
      }

      /** Settles the row of a cell that ran on. */
      const settleEnd = (end: ContinuationEnd) => {
        const [outcome, value] = endSettled(end, config.viewChars)
        const cell = Option.map(Option.fromUndefinedOr(end.at), () => ({ viewChars: config.viewChars, routine: isQuiet(end) }))
        return handles.settle(end.handle, outcome, Option.some(value), Option.none(), Option.none(), false, Option.getOrUndefined(cell))
      }

      /** A cell that runs on as a `call` handle of `session`: opened before the cell answers, settled at its end, which wakes the session. */
      const continuationOf = (session: KernelSessionId, tools: CellTools, call: Call, role: Role): NonNullable<Cell["continuation"]> => ({
        line: handles.line,
        opened: (handle, startedAt, cancel, stands, lost, leave) =>
          Effect.gen(function* () {
            const opened = yield* Option.match(stands, {
              onNone: () => handles.open(session, handle, "continuation", { note: CONTINUATION_NOTE, startedAt }),
              onSome: ({ at }) => Effect.flatMap(at, (standing) => handles.open(session, handle, "cell", { note: cellNote(call), startedAt, ...standing })),
            })
            if (opened) continuing.set(handle, { session, startedAt, stands, lost, leave, cancel: Effect.flatMap(cancel, (calls) => keepEach(session, calls, tools).pipe(Effect.as(calls))) })
            return opened
          }),
        parked: (lost) =>
          Effect.suspend(() => {
            const park: Park = { session, lost }
            parks.add(park)
            return Effect.asVoid(FiberMap.run(resuming, park, resumeParked(park, call)))
          }),
        ended: (end) =>
          Effect.suspend(() => {
            // A stopped one has no letter; what it set by then is saved like any other's.
            const stopped = !continuing.delete(end.handle)
            const entry = Option.fromUndefinedOr(entries.get(session))
            for (const each of Option.toArray(entry)) each.owed = true
            if (stopped) return Effect.forEach(Option.toArray(entry), (each) => Effect.forkIn(saveAfter(session, each, role), plugin), { discard: true })
            if (Option.isNone(entry)) return settleEnd(end)
            // Never in this step: the worker's reader runs it, and the save waits on what that reads.
            ending.set(end.handle, { end, done: Deferred.makeUnsafe() })
            return Effect.asVoid(Effect.forkDetach(endCell(session, entry.value, role, end)))
          }),
      })

      /** The ends being saved and not told yet, by handle: `done` once each is told. */
      const ending = new Map<string, { readonly end: ContinuationEnd; readonly done: Deferred.Deferred<void> }>()
      /** Tells an end, once. */
      const tellEnd = (end: ContinuationEnd) =>
        Effect.suspend(() => {
          const found = Option.fromUndefinedOr(ending.get(end.handle))
          ending.delete(end.handle)
          return Effect.forEach(Option.toArray(found), ({ done }) => Effect.ensuring(settleEnd(end), Deferred.succeed(done, void 0)), { discard: true })
        })

      /** Saves what cells that ran on set by their end, unless a save since has it: what to say of it. None of the session's calls runs meanwhile. */
      const saveOwed = (session: KernelSessionId, entry: Entry, role: Role, left: (snapshot: Snapshot) => ReadonlyArray<Omission>): Effect.Effect<Option.Option<string>> =>
        Effect.gen(function* () {
          if (!entry.owed || entries.get(session) !== entry) return Option.none()
          return Option.map(Option.liftPredicate(left(yield* save(session, entry, role)), Arr.isReadonlyArrayNonEmpty), unkeptNote)
        }).pipe(
          Effect.catchTags({ SnapshotLate: (late) => Effect.succeedSome(unsavedNote(late.withinMs)), WorkerLost: () => Effect.succeedSome(endUnsavedNote) }),
        )
      /** The save owed to a cell stopped, or told beside an open call: after that call. What it left out is named by the session's next answer. */
      const saveAfter = (session: KernelSessionId, entry: Entry, role: Role) =>
        entry.calls.withPermits(1)(saveOwed(session, entry, role, () => [])).pipe(Effect.andThen(restIdle(session)))
      /**
       * A cell that ran on ended: what it set is saved, then its letter goes, naming what the save left out. Beside an open
       * call it is told at once: that call's save, or the one after it, has it, and an answer names what that left out. A
       * lost one's worker is gone, and its letter says so.
       */
      const endCell = (session: KernelSessionId, entry: Entry, role: Role, end: ContinuationEnd) =>
        Effect.gen(function* () {
          if (end.outcome === "lost") return yield* Effect.andThen(tellEnd(end), restIdle(session))
          const saved = yield* entry.ends.withPermits(1)(
            Effect.tap(entry.calls.withPermitsIfAvailable(1)(saveOwed(session, entry, role, (snapshot) => newlyLeftOut(entry, snapshot))), (note) =>
              tellEnd({ ...end, ...Option.match(Option.flatten(note), { onNone: () => ({}), onSome: (words) => ({ saved: words }) }) }),
            ),
          )
          yield* Option.match(saved, { onNone: () => saveAfter(session, entry, role), onSome: () => restIdle(session) })
        })

      // The plugin ends (a reload, a shutdown) with calls kept: each is lost (H4: it may have run, it is never run
      // again), told once by the registry, before the workers' end stops them. Another location's kernel keeps its own.
      // A cell that runs on is lost the same way, and says where it stood; what its call answers is not known.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          const ids = [...kept.keys()]
          const cells = [...continuing.values()]
          const ends = [...ending.values()]
          kept.clear()
          continuing.clear()
          // What the cells that run on set is saved first, so that nothing they set is lost, in the moment the ends have.
          // Not under an open call: that one's cell is half run, and its worker takes no save.
          const last = [...new Set(cells.map((each) => each.session))].flatMap((session) => Option.toArray(Option.map(Option.fromUndefinedOr(entries.get(session)), (entry) => ({ session, entry }))))
          const saves = Effect.forEach(last, ({ session, entry }) => Effect.ignore(entry.calls.withPermitsIfAvailable(1)(Effect.flatMap(workers.snapshot(session, END_SAVE_MS, true), (taken) => store(session, taken)))), { discard: true, concurrency: SAVES_AT_ONCE })
          // Then its row says only what that save left out: the registry tells the cell from it when its own end comes first.
          const stood = Effect.forEach(cells, (each) => each.lost).pipe(
            Effect.map((all) => all.flatMap((end) => Option.toArray(Option.map(Option.fromUndefinedOr(end.at), (at) => ({ id: end.handle, at }))))),
            Effect.flatMap(handles.stopped),
          )
          return Effect.all(
            [
              Effect.timeoutOption(Effect.andThen(saves, stood), END_SAVE_MS),
              Effect.forEach(ids, (id) => handles.settle(id, "lost", Option.none(), Option.none(), Option.none(), false), { discard: true }),
              Effect.forEach(cells, (each) => Effect.flatMap(each.lost, settleEnd), { discard: true }),
              // One that ended is told as it ended: its save, begun already, is given a moment to land first.
              Effect.forEach(ends, ({ done }) => Deferred.await(done), { discard: true }).pipe(Effect.timeoutOption(END_SAVE_MS)),
              Effect.forEach(ends, ({ end }) => tellEnd({ ...end, saved: endUnsavedNote }), { discard: true }),
            ],
            { discard: true },
          )
        }),
      )
      // The registry tells which handles' work is to stop.
      yield* Effect.forkScoped(Stream.runForEach(handles.cancelled, (ids) => Effect.forEach(ids, cancel, { discard: true })))
      yield* Effect.forkScoped(Stream.runForEach(handles.lost, (ids) => Effect.andThen(Effect.forEach(ids, leave, { concurrency: 8, discard: true }), handles.left(ids))))

      // ── the status of a session's kept calls, before its cache lapses (status.ts) ──

      /** Sessions with a cell in flight: a waiting cell answers with the status itself. */
      const busy = new Set<string>()
      /** Each session's status timer, set from its newest request. */
      const statusTimers = yield* FiberMap.make<string>()

      /** A kept call as its status names it: how long it has run, and its newest line of output if it has one. */
      const runningCall = (call: Detached, handle: string, now: number): Effect.Effect<Running> =>
        Option.match(Option.fromUndefinedOr(call.last), { onNone: () => Effect.succeed(Option.none<string>()), onSome: (read) => read }).pipe(
          Effect.map((last) => ({ name: call.name, handle, ranMs: now - call.startedAt, last })),
        )

      /** The session's kept calls, as its status names them. */
      const runningOf = (session: string, now: number): Effect.Effect<ReadonlyArray<Running>> =>
        Effect.forEach(
          [...kept].flatMap(([handle, each]) => Option.toArray(Option.liftPredicate({ handle, call: each.call }, () => each.session === session))),
          ({ handle, call }) => runningCall(call, handle, now),
        ).pipe(
          Effect.zipWith(
            Effect.forEach(
              [...continuing].flatMap(([handle, each]) => Option.toArray(Option.map(Option.filter(each.stands, () => each.session === session), ({ last }) => ({ handle, startedAt: each.startedAt, last })))),
              ({ handle, startedAt, last }) => Effect.map(last, (line): Running => ({ name: "cell", handle, ranMs: now - startedAt, last: line })),
            ),
            (calls, cells) => [...calls, ...cells],
          ),
        )

      /**
       * At its due time, one status of the session's kept calls and running subagents as a wake, all in one message;
       * none while a cell runs or nothing runs. Its due time is set from the session's newest request, so any request
       * in between (a turn a child's own message woke) puts it off to the next lifetime: never two in one.
       */
      const tellStatus = (session: string) =>
        Effect.gen(function* () {
          if (busy.has(session)) return
          const now = yield* Clock.currentTimeMillis
          const calls = yield* runningOf(session, now)
          const kids = yield* Option.match(children, { onNone: () => Effect.succeed([]), onSome: (host) => host.running(KernelSessionId.make(session), now) })
          if (calls.length === 0 && kids.length === 0) return
          yield* wakes.wake(KernelSessionId.make(session), { text: statusLines(calls, kids).join("\n"), description: STATUS_DESCRIPTION })
        })

      /**
       * Sets the session's timer from its newest request (a request restarts it): one status before that cache lapses.
       * None for a cache whose warmth the cache mod's keep-warm decides (`kept`): its ping, or its choice to let the
       * cache lapse, stands; the status is for warmth only, so one mechanism decides it.
       */
      const armStatus = (session: string, time: CacheTime & { readonly kept?: boolean }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (time.kept === true || !warm(time, now)) return yield* FiberMap.remove(statusTimers, session)
          yield* FiberMap.run(statusTimers, session, Effect.sleep(Math.max(0, statusDue(time) - now)).pipe(Effect.andThen(tellStatus(session))))
        })
      yield* Effect.forkScoped(Stream.runForEach(cacheClock.sent, (each) => armStatus(each.session, each)))

      /** When a cell of the session that starts to wait is to answer with its calls' status: none once the cache lapsed. */
      const statusAtOf = (session: KernelSessionId) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          return Option.map(Option.filter(yield* cacheClock.last(session), (time) => warm(time, now)), statusDue)
        })

      /**
       * A cancelled continuation's calls in flight, kept running as a cut cell's are: each recorded as its own `call`
       * handle, then observed; one the registry did not record is stopped.
       */
      const keepEach = (session: KernelSessionId, calls: ReadonlyArray<Detached>, tools: CellTools) =>
        Effect.forEach(
          calls,
          (call) =>
            Effect.gen(function* () {
              claimed.add(call.handle)
              if (!(yield* handles.open(session, call.handle, call.name, { note: noteOf(call.input), startedAt: call.startedAt }))) return yield* call.interrupt
              kept.set(call.handle, { session, call })
              yield* FiberMap.run(observers, call.handle, observe(call.handle, call, tools))
            }),
          { discard: true },
        )

      /**
       * Records each call a cut kept running as a `call` handle, then observes it (record, then observe: spec rule
       * 3); one the registry did not record is stopped, as it could tell no one its end. Marks the calls in the
       * kernel call's record, and answers what the cut note says.
       */
      const detach = (session: KernelSessionId, cut: Cut, tools: CellTools) =>
        Effect.gen(function* () {
          const handed: Array<{ readonly name: string; readonly handle: string }> = []
          const stopped = cut.interrupted.map((call) => ({ name: call.name }))
          for (const call of cut.detached) {
            // Kept at its hold already, as this same handle: the hold's record is its.
            if (claimed.has(call.handle)) {
              handed.push({ name: call.name, handle: call.handle })
              continue
            }
            claimed.add(call.handle)
            if (!(yield* handles.open(session, call.handle, call.name, { note: noteOf(call.input), startedAt: call.startedAt }))) {
              yield* call.interrupt
              stopped.push({ name: call.name })
              continue
            }
            kept.set(call.handle, { session, call })
            handed.push({ name: call.name, handle: call.handle })
            yield* FiberMap.run(observers, call.handle, observe(call.handle, call, tools))
          }
          const recorded = new Set(handed.map((each) => each.handle))
          const marks = cut.calls
            .filter((each) => each.state === "pending" || each.state === "interrupted")
            .map((each): CutMark => {
              const handle = Option.filter(Option.fromUndefinedOr(each.handle), (kept) => recorded.has(kept))
              return { output: Option.match(handle, { onNone: () => "may have run", onSome: (kept) => `→ ${kept}` }), handle }
            })
          yield* Option.match(Option.fromUndefinedOr(tools.cut), { onNone: () => Effect.void, onSome: (mark) => mark(marks) })
          const now = yield* Clock.currentTimeMillis
          const running = yield* Effect.forEach(
            cut.detached.filter((call) => recorded.has(call.handle)),
            (call) =>
              runningCall(call, call.handle, now).pipe(
                Effect.map(({ last, ...each }) => ({ ...each, ...Option.match(last, { onNone: () => ({}), onSome: (line) => ({ last: line }) }) })),
              ),
          )
          const note: CutNote = {
            ...Option.match(Option.liftPredicate(running, () => cut.reason === "status"), { onNone: () => ({}), onSome: (calls) => ({ running: calls }) }),
            reason: cut.reason,
            detached: handed,
            interrupted: stopped,
            finished: cut.finished.map((call) => ({ name: call.name })),
            started: cut.started,
            calls: cut.calls.length,
            maps: cut.maps.map((map) => ({
              items: map.items,
              finished: map.finished.length,
              running: [...map.started.map((each) => each.handle), ...map.pending.map((index) => `item ${index}`)],
              notStarted: map.notStarted.length,
            })),
            sleeps: cut.sleeps,
            ...Option.match(Option.fromUndefinedOr(cut.full), { onNone: () => ({}), onSome: (full) => ({ full }) }),
            spared: cut.spared === true,
          }
          return note
        })

      /**
       * One call of a cell's tool held to its hold (hold.ts): its answer when it ends within it, else it runs on in the
       * plugin's scope as a `call` handle the registry records, observed to its end (record, then observe: spec rule 3),
       * and the cell is answered `Unfinished`, uncut. A call the cell asked the handle of (`explicit`) is held for no
       * time at all. With no registry to record it, the call is stopped at the hold and may have run. A call of a cell that
       * can outlive its turn (`How.outlasts`) is never a handle: past its hold the turn ends, and the call goes on for its cell.
       */
      const heldCall = (session: KernelSessionId, id: string, input: Json, how: How, hold: number, tools: CellTools) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis
          // Its newest line, as its tool reports it, kept for the handle's status beside the worker's own record of it.
          let last: Effect.Effect<Option.Option<string>> = Effect.succeedNone
          const told: How = {
            ...how,
            report: (line) =>
              Effect.sync(() => void (last = Effect.succeed(Option.some(line)))).pipe(
                Effect.andThen(Option.match(Option.fromUndefinedOr(how.report), { onNone: () => Effect.void, onSome: (report) => report(line) })),
              ),
            follow: (read) =>
              Effect.sync(() => void (last = read)).pipe(
                Effect.andThen(Option.match(Option.fromUndefinedOr(how.follow), { onNone: () => Effect.void, onSome: (follow) => follow(read) })),
              ),
          }
          const outlasts = Option.filter(Option.fromUndefinedOr(how.outlasts), () => !how.explicit)
          // Its answer at the hold is in before the cell's bound is decided; one its cell waits on gives none.
          if (Option.isNone(outlasts)) yield* Option.match(Option.fromUndefinedOr(how.bounded), { onNone: () => Effect.void, onSome: (bounded) => bounded })
          const fiber = yield* forkCall(tools.call(id, input, told))
          const ended = yield* heldUntil(session, hold, Effect.yieldNow.pipe(Effect.andThen(Fiber.await(fiber)))).pipe(Effect.onInterrupt(() => stopWithin(fiber)))
          if (Option.isSome(ended)) return yield* ended.value
          if (Option.isSome(outlasts)) return yield* outlasts.value.pipe(Effect.andThen(Fiber.join(fiber)), Effect.onInterrupt(() => stopWithin(fiber)))
          const handle = yield* Option.match(Option.fromUndefinedOr(how.handle), { onNone: () => freshHandle, onSome: Effect.succeed })
          // A cut kept it first, as this handle, and observes this answer: the call's own end is its, with no hold.
          if (claimed.has(handle)) return yield* Fiber.join(fiber)
          claimed.add(handle)
          if (!(yield* handles.open(session, handle, id, { note: noteOf(input), startedAt }))) {
            yield* Effect.forkDetach(stopWithin(fiber))
            return yield* new CallFailed({ message: `tools.${id} was stopped at its hold (${hold} ms): no handle registry could keep it, so it may have run, and nothing will wake for it` })
          }
          const call: Detached = { name: id, input, handle, startedAt, last: Effect.suspend(() => last), result: Fiber.join(fiber), interrupt: stopWithin(fiber) }
          kept.set(handle, { session, call })
          yield* Option.match(Option.fromUndefinedOr(tools.kept), { onNone: () => Effect.void, onSome: (mark) => mark(handle) })
          yield* FiberMap.run(observers, handle, observe(handle, call, tools))
          yield* Option.match(Option.fromUndefinedOr(how.runsOn), { onNone: () => Effect.void, onSome: (tell) => tell(Effect.asVoid(Fiber.await(fiber))) })
          const now = yield* Clock.currentTimeMillis
          return new Unfinished({ handle, value: { runtimeMs: now - startedAt } })
        })

      /** A handle's id for a call its worker named none for (a cell run by a stand-in). */
      const freshHandle = Effect.map(Random.nextIntBetween(0, 0x7fff_ffff), (drawn) => `h_${drawn.toString(16).padStart(8, "0")}${++handlesMade}`)
      let handlesMade = 0

      /** The registry's list with where each running cell stands now (its row has the line it was opened at). */
      const withStanding = (listed: Json): Effect.Effect<Json> =>
        Option.match(decodeHandles(listed), {
          onNone: () => Effect.succeed(listed),
          onSome: ({ handles: entries, ...rest }) =>
            Effect.map(
              Effect.forEach(entries, (entry) =>
                Option.match(Option.flatMap(Option.fromUndefinedOr(continuing.get(String(entry.id))), (each) => each.stands), { onNone: () => Effect.succeed(entry), onSome: ({ at }) => Effect.map(at, (stands) => ({ ...entry, ...stands })) }),
              ),
              (stood): Json => ({ ...rest, handles: stood }),
            ),
        })

      /** `tools.handles.cancel`: a running cell's answer says in `stopped` where it stopped and which lines did not run. */
      const stopNamed = (session: KernelSessionId, input: Json) =>
        Effect.gen(function* () {
          const going = Option.flatMap(Schema.decodeUnknownOption(ById)(input), ({ id }) => Option.filter(Option.fromUndefinedOr(continuing.get(id)), (each) => each.session === session))
          const answer = yield* handles.read(session, "cancel", input)
          const stands = Option.filter(Option.flatMap(going, (each) => each.stands), () => Option.isSome(decodeStopped(answer)))
          // Read after the cancel: no line of it starts past it.
          return yield* Option.match(stands, { onNone: () => Effect.succeed(answer), onSome: ({ at }) => Effect.map(at, (where): Json => ({ cancelled: true, stopped: stoppedWords(where) })) })
        })

      /** A cell's tools, and `tools.handles.get/list/cancel`, which read the session's handles at once. The shell is held to the role's hold. */
      const withHandles = (session: KernelSessionId, role: Role, tools: CellTools): Omit<CellTools, "call"> & { readonly call: Cell["call"] } => {
        const own = new Set(tools.listing.map((tool) => tool.id))
        // A tool of the agent's own by the same name stays its own.
        const added = CELL_HANDLE_ACTIONS.filter((action) => !own.has(`handles.${action}`))
        return {
          listing: [...tools.listing, ...added.map((action) => ({ id: `handles.${action}`, description: HANDLE_WORDS[action] }))],
          withheld: tools.withheld,
          call: (id, input, how) =>
            Option.match(
              Arr.findFirst(added, (action) => `handles.${action}` === id),
              {
                onNone: () =>
                  Option.match(
                    Option.flatMap(
                      // One of a cell that can outlive its turn is held like any other: its answer is its own, whatever its tool.
                      Option.filter(Option.fromUndefinedOr(how), (told) => !OWN.has(id) || Option.exists(Option.fromUndefinedOr(told.outlasts), () => !told.explicit)),
                      (told) => Option.map(holdOf(role, told.remainingMs), (hold) => ({ told, hold: holdFor(told, hold) })),
                    ),
                    {
                      onNone: () => heldShell(id, role, input, Option.fromUndefinedOr(how), (held) => tools.call(id, held, how)),
                      onSome: ({ told, hold }) => heldCall(session, id, input, told, hold, tools),
                    },
                  ),
                onSome: (action) => {
                  if (action === "wait") return wait(session, role, askOf(input), Option.fromUndefinedOr(how))
                  if (action === "cancel") return stopNamed(session, askOf(input))
                  if (action === "list") return Effect.flatMap(handles.read(session, action, askOf(input)), withStanding)
                  return handles.read(session, action, askOf(input))
                },
              },
            ),
        }
      }

      /**
       * `tools.handles.wait`: a call this kernel keeps is awaited to its end and its registry entry settled, for at
       * most `ms` and, in a cell that cannot outlive its turn, never past its bound less `WAIT_MARGIN_MS`; then the handle
       * is read as `get` reads it.
       */
      const wait = (session: KernelSessionId, role: Role, input: Json, how: Option.Option<How>) =>
        decodeWait(input).pipe(
          Effect.mapError(() => new CallFailed({ message: "tools.handles.wait takes id or { id, ms }: the handle's id, and the most to wait in ms" })),
          Effect.flatMap(({ id, ms }) =>
            Effect.gen(function* () {
              const asked = Option.getOrElse(Option.fromUndefinedOr(ms), () => Number.POSITIVE_INFINITY)
              const left = Option.match(how, { onNone: () => Number.POSITIVE_INFINITY, onSome: (told) => told.remainingMs })
              // Held as any call is: to the role's hold (a root's 10 s), and never past the cell's bound.
              const hold = Option.getOrElse(Option.flatMap(how, (told) => holdOf(role, told.remainingMs)), () => Number.POSITIVE_INFINITY)
              const bound = Math.min(asked, hold, Math.max(0, left - WAIT_MARGIN_MS))
              const ours = Option.filter(Option.fromUndefinedOr(kept.get(id)), (each) => each.session === session)
              if (Option.isSome(ours)) awaited.add(id)
              const observer = yield* Option.match(ours, { onNone: () => Effect.succeedNone, onSome: () => FiberMap.get(observers, id) })
              const outlasts = Option.flatMap(how, (told) => Option.fromUndefinedOr(told.outlasts))
              for (const fiber of Option.toArray(observer)) {
                // A cell that can outlive its turn waits as long as it asked: past the hold its turn ends.
                if (Option.isSome(outlasts)) {
                  const ended = yield* heldUntil(session, Math.min(asked, hold), Fiber.await(fiber))
                  if (Option.isSome(ended) || asked <= hold) continue
                  yield* outlasts.value
                  yield* Fiber.await(fiber).pipe(Effect.timeoutOption(asked - hold))
                } else if (Number.isFinite(bound)) yield* heldUntil(session, bound, Fiber.await(fiber))
                else yield* Fiber.await(fiber)
              }
              return yield* handles.read(session, "get", { id })
            }),
          ),
        )

      const stop = (session: KernelSessionId, reason: StopReason) =>
        Effect.gen(function* () {
          yield* workers.stop(session)
          const entry = entries.get(session)
          if (entry !== undefined) yield* send(entry, StopKernel.make({ session, reason }))
        })

      /** A reset is the session's own act: its running cells stop with no letter, each named to the cell that asked. */
      const stopCells = (session: KernelSessionId) =>
        Effect.forEach(
          [...continuing].flatMap(([handle, each]) => Option.toArray(Option.map(Option.filter(each.stands, () => each.session === session), ({ at }) => ({ handle, at })))),
          ({ handle, at }) =>
            handles.read(session, "cancel", { id: handle }).pipe(
              Effect.catch((failed) => Effect.logWarning("kernel: could not cancel a reset's running cell", { handle, failed })),
              Effect.andThen(cancel(handle)),
              Effect.andThen(Effect.map(at, (where) => ({ handle, ...where }))),
            ),
        )

      /** Starts the session's worker and restores its bindings, each cell its last save holds resumed; one the restore left parked is lost. */
      const startWorker = (session: KernelSessionId, directory: string, role: Role, record: (command: Command) => Effect.Effect<unknown>) =>
        Effect.gen(function* () {
          const waiting = parksOf(session)
          const wait = Option.getOrUndefined(waitOf(role))
          const spawned = yield* Clock.currentTimeMillis
          yield* workers.start(session, directory)
          const ready = yield* Clock.currentTimeMillis
          const loaded = yield* Clock.currentTimeMillis
          // The worker's own file first; one that holds no snapshot yet (a session last stored by an earlier
          // version, in the store's entry) restores the entry, once: the worker's next snapshot goes to its file.
          const { stored, restored } = yield* Option.match(yield* workers.reopen(session, wait), {
            onSome: (reopened) => Effect.succeed({ stored: reopened.kept, restored: reopened.restored }),
            onNone: () =>
              snapshots.load(session).pipe(
                Effect.flatMap((entry) =>
                  (entry.length === 0 ? Effect.succeed([]) : workers.restore(session, entry, wait)).pipe(Effect.map((names) => ({ stored: entry.map((binding) => binding.name), restored: names }))),
                ),
              ),
          })
          const lost = lostOf(stored, restored)
          const restoredAt = yield* Clock.currentTimeMillis
          yield* Effect.logInfo(readyLine({ session, readyMs: ready - spawned, restoreMs: restoredAt - loaded, restored: restored.length, lost: lost.length }))
          yield* record(StartKernel.make({ session, stored: stored.length, restored, lost }))
          // Those parked before it alone: one parked since (this worker stopped by now) waits for the next.
          yield* giveUp(waiting)
        })

      /** One park of one cell, as its worker ended: `lost` gives it up, unless a worker resumed the cell since. */
      interface Park {
        readonly session: KernelSessionId
        readonly lost: Effect.Effect<void>
      }
      /** The parks that wait for a worker. Each has its own resume (`resuming`), which ends once its park is no longer here. */
      const parks = new Set<Park>()
      const parksOf = (session: KernelSessionId): ReadonlyArray<Park> => [...parks].filter((each) => each.session === session)
      const giveUp = (waiting: ReadonlyArray<Park>) =>
        Effect.suspend(() => {
          for (const each of waiting) parks.delete(each)
          return Effect.forEach(waiting, (each) => each.lost, { discard: true })
        })
      /**
       * A cell that runs on was parked as its worker ended. Once the session has no call open, a worker is started for it,
       * unless a call's own, or another park's, has resumed it: at most one, stopped once idle as any is. One the host stops
       * as it starts is no failure: the cell waits on, for the next. One that cannot be started ends the cell as lost, so a
       * parked cell always runs on or is told (ParkedResumes.tla).
       */
      const resumeParked = (park: Park, call: Call) =>
        Effect.gen(function* () {
          const { session } = park
          const entry = yield* entryOf(session)
          yield* entry.calls.withPermits(1)(
            Effect.gen(function* () {
              if (!parks.has(park)) return
              const waiting = parksOf(session)
              if (!runsIn(session) || (yield* workers.alive(session))) return yield* giveUp(waiting)
              const scope = yield* sessions.scope(session, call.agent)
              // What it could not bring back is told by the session's next answer.
              const record = (command: Command) => Effect.tap(send(entry, command), (events) => Effect.sync(() => entry.untold.push(...events)))
              yield* startWorker(session, scope.directory, roleOf(call.automation === true, scope.root), record)
              yield* restIdle(session)
            }),
          )
        }).pipe(
          Effect.retry({ while: (failed) => failed._tag === "WorkerLost" && failed.stopped === true }),
          Effect.catchCause((cause) => Effect.andThen(Effect.logWarning("kernel: could not start a worker for a parked cell", { session: park.session, cause }), Effect.suspend(() => giveUp(parksOf(park.session))))),
        )
      const resuming = yield* FiberMap.make<Park>()

      const run = Effect.fn("Kernel.run")(function* (call: Call) {
        const { session } = call
        // The cell's time counts from the call's arrival: waiting behind the session's earlier call is in it.
        const startedAt = yield* Clock.currentTimeMillis
        const toolbox = yield* Toolbox
        yield* FiberMap.remove(idle, session)
        const entry = yield* entryOf(session)
        return yield* entry.calls.withPermits(1)(
          Effect.gen(function* () {
            const recorded: Array<Event> = entry.untold.splice(0)
            const record = (command: Command) =>
              send(entry, command).pipe(Effect.tap((events) => Effect.sync(() => recorded.push(...events))))

            if (call.reset) {
              const stopped = yield* stopCells(session)
              yield* workers.stop(session)
              yield* snapshots.drop(session)
              yield* record(ResetKernel.make({ session, stopped }))
              entry.lastCut = Option.none()
            }
            const scope = yield* sessions.scope(session, call.agent)
            const tools = yield* toolbox.reach(scope.rules)

            yield* Effect.gen(function* () {
              const role = roleOf(call.automation === true, scope.root)
              if (!(yield* workers.alive(session))) yield* startWorker(session, scope.directory, role, record)
              const reached = withHandles(session, role, tools)
              // The last cut's record is the next cell's alone.
              const lastCut = entry.lastCut
              entry.lastCut = Option.none()
              busy.add(session)
              const result = yield* workers
                .evaluate(session, {
                  source: call.code,
                  arrivedAt: startedAt,
                  tools: reached.listing,
                  withheld: reached.withheld,
                  call: reached.call,
                  ...Option.match(Option.fromUndefinedOr(call.asking), { onNone: () => ({}), onSome: (asking) => ({ asking }) }),
                  ...Option.match(lastCut, { onNone: () => ({}), onSome: (cut) => ({ cut }) }),
                  automation: call.automation === true,
                  continuation: continuationOf(session, tools, call, role),
                  // A root's cell waits at most its own 30 s, inside its cache's margin, so it is never cut for its status (hold.ts).
                  ...Option.match(waitOf(role), { onNone: () => ({ statusAt: statusAtOf(session) }), onSome: (waitMs) => ({ waitMs }) }),
                })
                .pipe(
                  // Ended alone when other cells run in the worker: it lives on.
                  Effect.onInterrupt(() => Effect.flatMap(workers.alive(session), (alive) => Effect.when(record(LoseKernel.make({ session, message: ABORTED })), Effect.succeed(!alive)))),
                  Effect.ensuring(Effect.sync(() => void busy.delete(session))),
                )
              const cell = {
                session,
                ok: result.ok,
                output: result.output,
                display: result.display,
                bindings: result.bindings,
                attached: result.attached,
                ...Option.match(Option.fromUndefinedOr(result.kept), { onNone: () => ({}), onSome: (kept) => ({ kept }) }),
                ...Option.match(Option.fromUndefinedOr(result.runsOn), { onNone: () => ({}), onSome: (runsOn) => ({ runsOn }) }),
              }
              // A cut retired the worker, unless other cells run in it: its calls in flight become handles (or were stopped), its bindings are stored.
              if (Predicate.isNotUndefined(result.cut)) {
                const note = yield* detach(session, result.cut, tools)
                entry.lastCut = Option.some(recordOf(result.cut))
                const omitted = yield* Option.match(Option.fromUndefinedOr(result.snapshot), {
                  onNone: () => Effect.succeed([]),
                  onSome: (snapshot) => keep(session, snapshot).pipe(Effect.as(snapshot.omitted)),
                })
                yield* record(RecordCell.make({ ...cell, omitted, cut: note, ...heldOf(Option.fromUndefinedOr(result.snapshot)) }))
                return yield* restIdle(session)
              }
              if (!(yield* workers.alive(session))) return yield* record(RecordCell.make(cell))
              // Taking and storing the bindings is waited on within the cell's wait, never its compute: past it the cell's
              // answer still comes, saying they were not stored this time; the worker holds them and the next save stores them.
              const saving = yield* Clock.currentTimeMillis
              const saved = yield* save(session, entry, role).pipe(
                Effect.map(Option.some),
                Effect.catchTag("SnapshotLate", (late) => record(RecordCell.make({ ...cell, unsaved: late.withinMs })).pipe(Effect.as(Option.none()))),
              )
              for (const snapshot of Option.toArray(saved)) {
                yield* record(RecordCell.make({ ...cell, ...othersOf(entry, snapshot), omitted: snapshot.omitted, ...heldOf(Option.some(snapshot)) }))
              }
              const savedAt = yield* Clock.currentTimeMillis
              const kept = Option.flatMap(saved, (snapshot) => Option.fromUndefinedOr(snapshot.kept))
              yield* Effect.logInfo(
                endLine({
                  session,
                  snapshotMs: savedAt - saving,
                  bindings: Option.match(saved, { onNone: () => 0, onSome: (snapshot) => Option.match(Option.fromUndefinedOr(snapshot.kept), { onNone: () => snapshot.bindings.length, onSome: (report) => report.count }) }),
                  bytes: Option.match(saved, { onNone: () => 0, onSome: (snapshot) => Option.getOrElse(Option.fromUndefinedOr(snapshot.bytes), () => 0) }),
                  saved: Option.isSome(saved),
                  // What the snapshot wrote against what the session holds: the worker's own file's, else the whole entry the host stored.
                  written: Option.match(saved, { onNone: () => 0, onSome: (snapshot) => Option.match(Option.fromUndefinedOr(snapshot.kept), { onNone: () => Option.getOrElse(Option.fromUndefinedOr(snapshot.bytes), () => 0), onSome: (report) => report.written }) }),
                  held: Option.match(kept, { onNone: () => Option.match(saved, { onNone: () => 0, onSome: (snapshot) => Option.getOrElse(Option.fromUndefinedOr(snapshot.bytes), () => 0) }), onSome: (report) => report.held }),
                  crossed: Option.match(saved, { onNone: () => 0, onSome: (snapshot) => Option.getOrElse(Option.fromUndefinedOr(snapshot.crossed), () => 0) }),
                }),
              )
              yield* restIdle(session)
            }).pipe(
              // The worker is gone; the next call starts a new one from the stored bindings.
              Effect.catchTag("WorkerLost", (lost) =>
                workers.stop(session).pipe(Effect.andThen(record(LoseKernel.make({ session, message: lost.message })))),
              ),
            )
            const engine = engineOf(session)
            const state = fold(cellAnswerOf(engine), recorded)
            if (roleOf(call.automation === true, scope.root) !== "subagent") return read(state, config.viewChars, engine)
            // One synchronous step: a compaction that ended while the cell ran has cleared the record by now (Shown.tla).
            const { answer, shown } = readOnce(state, config.viewChars, engine, entry.shown)
            entry.shown = shown
            return answer
          }),
        ).pipe(
          Effect.flatMap(attach),
          // Every call's time is kept, a failed or interrupted one too. No cell is cut yet: nothing of it counts as waited.
          Effect.onExit(() =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((endedAt) =>
                timed(session, cellTimed({ session, startedAt, endedAt, waitedMs: 0, computeMs: Math.max(0, endedAt - startedAt), cut: false }, Option.orElse(call.description, () => Option.flatMap(Option.fromUndefinedOr(call.header), (header) => header())))),
              ),
            ),
          ),
        )
      })

      const time = Effect.fn("Kernel.time")(function* (sessionIDs: ReadonlyArray<string>) {
        const sessions = sessionIDs.map((id) => KernelSessionId.make(id))
        // A session this server has not timed is read from the store and not held: only sessions that run cells are.
        const map = yield* viewsOf(yield* SynchronizedRef.get(times), sessions)
        const now = yield* Clock.currentTimeMillis
        // Each session's view holds its own cells alone, so the answer for one reads its view.
        return { times: sessions.flatMap((session) => answerOf(map.get(session) ?? CellTime.initial, [session], now).times) }
      })

      /** The answer with each file its cell attached: read, then taken as an image or refused. */
      const attach = Effect.fn("Kernel.attach")(function* (answer: Answer) {
        const attached = yield* Effect.forEach(answer.attached ?? [], (path) =>
          files.read(path, MAX_IMAGE_BYTES).pipe(
            Effect.map((bytes) => imageOf(path, bytes)),
            Effect.catch((refused) => Effect.succeed(refused)),
          ),
        )
        return replyOf(answer, attached)
      })

      const deleted = Effect.fn("Kernel.deleted")(function* (session: KernelSessionId) {
        // Nothing follows a deleted session (H5): its running cells end untold.
        yield* Effect.forEach([...continuing].flatMap(([id, each]) => Option.toArray(Option.liftPredicate(id, () => each.session === session))), cancel, { discard: true })
        for (const each of parksOf(session)) parks.delete(each)
        yield* Effect.forEach([...resuming].flatMap(([park]) => Option.toArray(Option.liftPredicate(park, () => park.session === session))), (park) => FiberMap.remove(resuming, park), { discard: true })
        yield* FiberMap.remove(idle, session)
        yield* stop(session, "deleted")
        // The calls its cuts kept stop.
        const mine: Array<string> = []
        for (const [id, each] of kept) if (each.session === session) mine.push(id)
        yield* Effect.forEach(mine, cancel, { discard: true })
        entries.delete(session)
        yield* snapshots.drop(session)
        yield* SynchronizedRef.update(times, (held) => {
          const kept = new Map(held)
          kept.delete(session)
          return kept
        })
        yield* cellTimes.drop(session)
      })

      const forgetShown = (session: KernelSessionId) =>
        Effect.sync(() => {
          for (const entry of Option.toArray(Option.fromUndefinedOr(entries.get(session)))) entry.shown = nothingShown
        })

      return Kernel.of({ run, deleted, forgetShown, time, prompted })
    }),
  )
