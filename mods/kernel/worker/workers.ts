// The worker processes: one Bun process per session, running program.ts
// in the session's working directory, spoken to over the worker protocol
// (../frame.ts, ../wire.ts).
//
// Two clocks bound a cell, both on this side of the pipe (spec "How a cell
// ends"). The compute clock runs while none of the cell's tool calls is in
// flight, `timeoutMs` in all; the waiting clock runs while one or more are,
// `waitMs` in all. When a wait is spent, a cell that can outlive its turn
// (`outlives`, ../CELL-OUTLIVES-TURN.md) answers so far and runs on, its
// compute clock carried; its end is told once. Any other bound, and any other
// cell, is cut. The host decides a cut in one step:
// the calls not replied at that moment are the cut's, and no reply goes to the
// worker after it. A call that answered `Unfinished` (work still running past
// its hold) is replied `running` with its handle, and the cell goes on: it is
// never a cut. The worker is asked to answer the cut with what the cell bound
// and its bindings as stored; it is retired after. A worker that does not
// answer within `graceMs` (it is computing) is killed, and with it every
// binding since the last snapshot. An automation's cell is never cut: no
// session waits on it, so only its compute is bounded.
//
// Every call runs in the layer's own scope, never the worker's: a call the
// cut keeps (`atBound: "detach"`, or the call an `asking` cut leaves on its
// permission ask) runs on after the worker is gone, and its answer is its
// handle's.
//
// Everything a worker's operations wait on (its ready frame, a reply, a cell's
// result and the end of its output) settles when the worker ends, with the
// reason it ended and the last words it wrote outside a cell.
import { join } from "node:path"
import { Array as Arr, Clock, Deferred, Effect, Exit, Fiber, Formatter, Layer, Option, Predicate, Schema, Scope, Semaphore, Stream } from "effect"
import { ABORTED } from "../model.ts"
import { CALL_LOST, CutReason, Evaluation, Response, type CallState, type ContinuationOutcome, type Json, type Request, type SnapshotBinding, type Withheld } from "../frame.ts"
import type { KernelSessionId } from "../session.ts"
import { stateOf, type Standing } from "../cell-line.ts"
import { SnapshotLate, Unfinished, WorkerLost, Workers, type Answer, type Cell, type CellResult, type ContinuationEnd, type Cut, type Reopened } from "../service.ts"
import { keptFile } from "./kept.ts"
import { HOME_SIDE, type Placed, programName } from "./place.ts"
import { MAX_CONTINUATIONS, MAX_DISPLAY_CHARS, MAX_DISPLAY_HEAD_CHARS, MAX_REPLY_BYTES, READY_MS } from "../limits.ts"
import { makeBoundedOutput } from "../output.ts"
import { CallFailed, messageOf } from "../tools.ts"
import { stoppable, stopWithin } from "../stop.ts"
import { ASK_MS, AT_BOUND, type AtBound, GRACE_MS, takesEnd, TICK_MS, WAIT_MS } from "../waiting.ts"
import { computeLine, cutLine, retiredLine, type RetireWhy } from "../log-lines.ts"
import { encodeFrame, makeFrameReader, makeOutputScanner, oversized, REQUEST_FD, RESPONSE_FD } from "../wire.ts"

/** This module's directory, where the worker entries sit. */
const HERE = import.meta.dir
/** The worker entry. */
export const WORKER = join(HERE, "program.ts")
/** The worker on the psychoscript engine (psycho-program.ts): the same frames, its cells in a psychoscript session. */
export const PSYCHO_WORKER = join(HERE, "psycho-program.ts")
/**
 * Why each worker's compute cut is: psychoscript's VM yields while it computes, so its cut is heard and keeps the
 * bindings (`compute`); Bun's cannot hear one, so any other worker's is `idle`.
 */
const COMPUTE_CUTS = new Map<string, CutReason>([[PSYCHO_WORKER, "compute"]])

/** The workers' settings, from the plugin's options. */
export interface Config {
  /** The compute limit of one cell, and of a snapshot or restore, in ms. */
  readonly timeoutMs: number
  /** The waiting budget of one cell, in ms (waiting.ts `WAIT_MS`). */
  readonly waitMs?: number
  /** What a cut does with a call still in flight (waiting.ts `AT_BOUND`). */
  readonly atBound?: AtBound
  /** The most the waiting clock stands still for an open permission ask, in `interrupt` mode (waiting.ts `ASK_MS`). */
  readonly askMs?: number
  /** How long the worker has to answer a cut (waiting.ts `GRACE_MS`). */
  readonly graceMs?: number
  /** A test's hook, run once the worker answered a snapshot, inside the time the host waits for it: it stands for a slow snapshot. */
  readonly snapshotDelay?: Effect.Effect<void>
  /** A test's hook, run where the worker restores, before it is asked to: it stands for a slow restore. */
  readonly beforeRestore?: Effect.Effect<void>
  /** The Bun to run; defaults to this process's own executable. */
  readonly runtime?: string
  /** The worker program; `WORKER` (the Bun engine) when absent. */
  readonly program?: string
  /**
   * Where each session's worker keeps its bindings, one file per session (kept.ts): the worker writes and reads them
   * itself, never the host. Absent: the worker hands each snapshot to the host to store (`Snapshots`).
   */
  readonly keptDir?: string
  /**
   * Where a session's worker runs when it is not here (place.ts): asked before each start with the worker program's
   * name. Some: the worker runs over that channel, keeping its bindings in the place's own `keptDir` (never this one).
   * A placer that cannot place a worker it must (a boxed session whose box failed) fails, and the worker never starts
   * here. Absent, or none: here.
   */
  readonly place?: (session: KernelSessionId, program: string) => Effect.Effect<Option.Option<Placed>, WorkerLost>
  /**
   * Told once when a cell's continuation ends (an engine whose cell answers at its top level: psychoscript), with the
   * handle the cell's answer named it by (`kept`), how it ended, and what it wrote after the cell answered.
   */
  readonly wake?: (session: KernelSessionId, end: ContinuationEnd) => Effect.Effect<void>
}

/** How a cell's continuation ended, as `Config.wake` and the cell's `continuation.ended` are told it. */
export type { ContinuationEnd } from "../service.ts"

const STOPPED = "The kernel was stopped"
/** The bounds that end a cell's turn and not the cell: it waits, on its calls, a timer, or past its session's status. */
const WAITS: ReadonlySet<CutReason> = new Set(["waiting", "timer", "status"])
/** Why a worker was ended when a cell that ran on did not stop. */
const STOP_UNHEARD = "A cell that ran on was to stop (its compute was spent, or its handle cancelled) and did not yield, so the kernel's worker was ended; its state since the last call is lost"
const RETIRED = "The kernel worker was retired after its cell was cut"
/** Why a cell fails when the plugin stops under it: OpenCode reloaded its plugins (new plugin code landed) or shut down. */
export const UNLOADED =
  "The kernel stopped while this cell ran: OpenCode reloaded or shut down its plugins. Steps after the call in flight did not run; the next call starts from the stored bindings"

/** One of a cell's calls, from the frame that made it to its answer. */
interface CallRecord {
  readonly call: string
  readonly name: string
  readonly input: Json
  readonly explicit: boolean
  /** The stretch of waiting it began in: calls of one stretch were in flight together. */
  readonly span: number
  state: "running" | "finished" | "failed" | "started"
  value: Json
  handle: string
  /** Its own answer, for the handle a cut makes of it. */
  readonly answer: Deferred.Deferred<Answer, CallFailed>
  /** Its call's own end, set as the call ends, interrupted or not. */
  exit: Option.Option<Exit.Exit<Answer, CallFailed>>
  /** When it was made, on the host's clock: the waiting budget it is told is the one left then. */
  at: number
  fiber: Option.Option<Fiber.Fiber<void>>
  /** Its newest line of output: as its tool reported it, or as read where its tool writes it. */
  last: Effect.Effect<Option.Option<string>>
  /** Its tool answers by itself within the waiting budget it was told (a shell held to the hold): the cut waits for it. */
  bounded: boolean
  /** What ends when its work ends, once it ran on past its hold as a handle (`How.runsOn`). */
  runsOn: Option.Option<Effect.Effect<void>>
}

/** How a running cell came to its end: its result frame, or the host's cut. */
const Ending = Schema.TaggedUnion({ evaluated: { evaluation: Evaluation }, cut: { reason: CutReason } })
type Ending = typeof Ending.Type

/** A cell in flight: its output, its calls and clocks, and what settles it. */
interface Running {
  readonly id: string
  readonly token: string
  readonly cell: Cell
  readonly output: ReturnType<typeof makeBoundedOutput>
  outputEnded: boolean
  readonly ended: Deferred.Deferred<Ending, WorkerLost>
  readonly outputDone: Deferred.Deferred<void, WorkerLost>
  readonly calls: Array<CallRecord>
  /** The calls not yet answered. */
  inflight: number
  span: number
  /** Set once the cell ended or the cut was decided: nothing about the cell changes after. */
  decided: boolean
  // The waiting clock (TimerRest.tla): what it charges, the time left to the calls' wait and to the rest's, time an
  // ask held it, and the moment all were last brought up to date.
  waitingOn: "calls" | "rest"
  waitLeft: number
  /** The rest's own wait: charged only while the cell rests on its timers with nothing it started in flight or live. */
  restLeft: number
  askSpent: number
  mark: number
  asked: boolean
  waitTimer: Option.Option<Fiber.Fiber<void>>
  /** When the session's status is due (Cell `statusAt`), read as the cell starts to wait. */
  statusAt: Option.Option<number>
  /** Set while the clock, at the wait's end, waits for the cell's bounded calls: done when none of them runs. */
  boundedAnswered: Option.Option<Deferred.Deferred<void>>
  readonly session: KernelSessionId
  /** The cell answered at its top level and runs on as its continuation: its calls are served, and its end wakes. */
  continuing: boolean
  /** The continuation's compute left (ms), and its clock, which runs while none of its calls is in flight. */
  computeLeft: number
  computeAt: number
  computeTimer: Option.Option<Fiber.Fiber<void>>
  /** The cell (open, or its continuation) waits on its timers alone: its compute stands still. */
  resting: boolean
  /** The handles its calls became past their holds that still run: while one does, a rest is bounded by nothing. */
  live: number
  /** Its turn's end was asked of the worker (`outlive`): it runs on once the worker answers. */
  outliving: boolean
  /** No registry could record it as its turn ended, so it was stopped: where it stood. */
  unkept: Option.Option<Standing>
  /** As many cells ran on as may when its turn was over, so it is cut. */
  full: boolean
  /** The top-level line it stands at and its last one, as its worker told them; none on an engine that tells none. */
  stands: Option.Option<{ readonly line: number; readonly lines: number }>
  /** What it set that no save has, as its worker last said; and what a save took that is not stored yet, if it will be. */
  unsaved: ReadonlyArray<string>
  unlanded: ReadonlyArray<string>
  /** The calls in flight at its answer, and those it made after. */
  since: Array<CallRecord>
  /** Its row's writes, in turn: a line's never lands before the write of the line it left. */
  readonly rowWrites: Semaphore.Semaphore
  /** It ran on (a call made, a call answered) since the last snapshot that carries it was asked for. */
  moved: boolean
  /** A worker resumed it, and since then it has not moved and its session ran no cell: that worker's death ends it, so none dies on it over and over. */
  revived: boolean
  /** How often it was parked. */
  parks: number
  /** What it had written since its answer when a worker that has ended was last saved, and what its worker's last save has of it since. */
  before: string
  said: string
  /** Where the calls of the line it stands at begin in `calls`. */
  lineFrom: number
  /** It was stopped because its next line could not be stored: what the calls of the line it stood at answered. */
  unwritten: Option.Option<LostAnswer>
  /** Its handle was cancelled: its program is stopped, and no call of it is served again. */
  cancelled: boolean
  /** Its end, told before its answer (a timer due at once): woken by once the answer comes. */
  endedEarly: Option.Option<Extract<Response, { type: "continued" }>>
  /** The waiting budget it started with, when the host started it, and the ms its calls held it (paused) for the log. */
  readonly waitBudget: number
  startedAt: number
  pausedMs: number
  pausedAt: number
  /** When its cut was decided, for the retire's log line. */
  decidedAt: number
}

/** One worker process and what is in flight on it. */
interface Handle {
  readonly process: Bun.Subprocess<"ignore", "pipe", "ignore">
  readonly writer: Bun.FileSink
  /** Its readers, its clocks and its replies: closed when it ends. */
  readonly scope: Scope.Closeable
  readonly waiting: Map<string, Deferred.Deferred<Response, WorkerLost>>
  /** The last words of a worker that died, for the error. */
  readonly diagnostics: ReturnType<typeof makeBoundedOutput>
  running: Option.Option<Running>
  /** Whether its worker runs an open cell on past its turn (`ready.outlives`). */
  outlives: boolean
  /** Whether its snapshots carry the cells that run on (`ready.parks`), and are the worker's own to store (`reopen`): a planned stop saves first. */
  parks: boolean
  filed: boolean
  /** Reads its response frames, to the pipe's end. */
  reader: Option.Option<Fiber.Fiber<void>>
  /** Why the host killed it. */
  killed: Option.Option<string>
  /** The host stopped it (`stop`): its end is no fault of a cell that ran on in it. */
  stopped: boolean
  /** It is stopped after a save its cells stand in: the end was planned. */
  planned: boolean
  /** The cells that answered and run on, by id. */
  readonly continuations: Map<string, Running>
  /** What its end does with the cells that run on in it, whatever ended it. */
  readonly leave: Effect.Effect<void>
  sequence: number
  ended: Option.Option<WorkerLost>
  // The compute clock: time left, when it last started, and what happens when it is spent.
  left: number
  startedAt: number
  timer: Option.Option<Fiber.Fiber<void>>
  spent: Effect.Effect<void>
  /** The ms the host waited on it before its next cell (a restore, a late snapshot), charged to that cell's wait once. */
  waitedMs: number
  /** A snapshot that took past its wait: the worker finishes it before its next cell, which waits for it. */
  saving: Option.Option<Deferred.Deferred<Response, WorkerLost>>
  /** The characters of its last snapshot frame, for the log. */
  snapshotBytes: number
  /**
   * The bytes of the frames the host sent it and read from it since its last snapshot (a restore, a cell, its calls,
   * the snapshot itself): what crossed the host's loop for one cell, for the log.
   */
  crossed: number
  /** Where it keeps its bindings: this host's `keptDir`, or a placed worker's own (none when it keeps no file). */
  readonly keptDir: Option.Option<string>
}

const lost = (cause: unknown) => new WorkerLost({ message: messageOf(cause) })

/** Ends the handle: everything in flight fails with `reason` and the worker's last words. Once. */
const end = (handle: Handle, reason: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    const ended = new WorkerLost({ message: [Option.getOrElse(handle.killed, () => reason), handle.diagnostics.read().trim()].filter((line) => line !== "").join("\n"), stopped: handle.stopped })
    handle.ended = Option.some(ended)
    handle.timer = Option.none()
    for (const waiting of handle.waiting.values()) Deferred.doneUnsafe(waiting, Effect.fail(ended))
    handle.waiting.clear()
    // Read once: settling `ended` can resume the cell, which clears `handle.running`.
    for (const running of Option.toArray(handle.running)) {
      running.waitTimer = Option.none()
      Deferred.doneUnsafe(running.ended, Effect.fail(ended))
      Deferred.doneUnsafe(running.outputDone, Effect.fail(ended))
    }
    try {
      void Promise.resolve(handle.writer.end()).catch(() => undefined)
    } catch {}
    // From its own fiber: the caller may be one of the fibers the scope interrupts.
    return Effect.andThen(handle.leave, Effect.forkDetach(Scope.close(handle.scope, Exit.void))).pipe(Effect.asVoid)
  })

/** Kills the worker's process group, then ends the handle with `reason`. */
const kill = (handle: Handle, reason: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    handle.killed = Option.orElse(handle.killed, () => Option.some(reason))
    killGroup(handle.process)
    return Effect.andThen(heardOut(handle), end(handle, reason))
  })

/** What an ended worker whose snapshots carry its cells still said, read to the pipe's end, within `HEARD_OUT_MS`. */
const heardOut = (handle: Handle) =>
  Effect.forEach(
    Option.toArray(Option.filter(handle.reader, () => handle.parks && !handle.planned && handle.continuations.size > 0 && Option.isNone(handle.ended))),
    (reader) => Effect.timeoutOption(Fiber.await(reader), HEARD_OUT_MS),
    { discard: true },
  )
const HEARD_OUT_MS = 1_000

const killGroup = (process_: Bun.Subprocess) => {
  try {
    process.kill(-process_.pid, "SIGKILL")
  } catch {
    process_.kill("SIGKILL")
  }
}

const send = (handle: Handle, frame: Request): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.void
    const encoded = encodeFrame(frame)
    if (encoded._tag === "Oversized") return kill(handle, `Cannot send to the kernel worker: ${oversized(encoded.size)}`)
    return Effect.try({
      try: () => {
        handle.crossed += encoded.bytes.byteLength
        handle.writer.write(encoded.bytes)
        void Promise.resolve(handle.writer.flush()).catch(() => undefined)
      },
      catch: messageOf,
    }).pipe(Effect.catch((message) => kill(handle, `Cannot send to the kernel worker: ${message}`)))
  })

const nextId = (handle: Handle) => String(++handle.sequence)

const request = (handle: Handle, frame: Extract<Request, { readonly id: string }>) =>
  Effect.suspend(() => {
    if (Option.isSome(handle.ended)) return Effect.fail(handle.ended.value)
    const reply = Deferred.makeUnsafe<Response, WorkerLost>()
    handle.waiting.set(frame.id, reply)
    return send(handle, frame).pipe(Effect.andThen(Deferred.await(reply)))
  })

const take = (handle: Handle, id: string, frame: Response) => {
  for (const waiting of Option.toArray(Option.fromUndefinedOr(handle.waiting.get(id)))) Deferred.doneUnsafe(waiting, Effect.succeed(frame))
  handle.waiting.delete(id)
}

/** The value an answer carries: its own, or the one an `Unfinished` answer holds beside its handle. */
const valueOf = (answer: Answer): Json => {
  if (Unfinished.is(answer)) return answer.value
  return answer
}

/** The handle's end, or `fallback` when the worker has not ended: the error a lost cut fails with. */
const endedOr = (handle: Handle, fallback: string) => Option.getOrElse(handle.ended, () => new WorkerLost({ message: fallback }))

/**
 * Launches the calls a chunk registered so far, then starts their clocks, and lets them start before the frame that
 * follows them: a cell's answer after its calls finds them started.
 */
const startedFirst = (launches: Array<Effect.Effect<void>>, clocks: Array<Effect.Effect<void>>) =>
  Effect.gen(function* () {
    const started = launches.splice(0)
    for (const each of started) yield* each
    for (const clock of clocks.splice(0)) yield* clock
    if (started.length > 0) yield* Effect.yieldNow
  })

/** `map`'s value at `key`, set by `make` when it has none. */
const getOrSet = <K, V>(map: Map<K, V>, key: K, make: () => V): V =>
  Option.getOrElse(Option.fromUndefinedOr(map.get(key)), () => {
    const made = make()
    map.set(key, made)
    return made
  })

/** `running` ran on (a line, a call, an answer, a file): it stands past the last save. */
const moves = (running: Running) => {
  running.moved = true
  running.revived = false
}

/** What a cell wrote in an ended worker (`before`) and since, as one text within an answer's bounds. */
const joined = (before: string, since: string) => {
  if (before === "" || since === "") return `${before}${since}`
  const both = makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS, separator: "\n" })
  both.append(before)
  both.append(since)
  return both.read()
}

/** The most continuation ends a session remembers, so a restore never runs one again. */
const MAX_TOLD = 256

/** Why an orphaned continuation's call is refused: the host that ran its cell, and its tools, are gone. */
const ORPHANED = "This continuation's cell ran in a kernel that has since stopped, so it was named lost"

/** The id a cell's continuation takes as a handle: named in the cell's answer, and by its wake. */
const continuationIdOf = (running: Running) => `cont_${running.id.replaceAll("-", "")}`
/** The id a call of the cell takes as a handle: kept at its hold, or kept by a cut. */
const handleIdOf = (running: Running, record: CallRecord) => `h_${running.token.replaceAll("-", "").slice(0, 12)}${record.call}`

/** The calls the cell awaited that it left running past their holds, each by its handle, when it left any; one it asked the handle of is its own to name. */
const keptOf = (running: Running) => {
  const calls = running.calls.filter((record) => record.state === "started" && !record.explicit).map((record) => ({ name: record.name, handle: record.handle }))
  // A cell that runs on: its continuation is a handle too, whose end wakes the session.
  // One whose turn ended first has its own line (`runsOn`).
  const own = Option.toArray(Option.liftPredicate({ name: "continuation", handle: continuationIdOf(running) }, () => running.continuing && !running.outliving))
  const kept = [...calls, ...own]
  if (kept.length === 0) return {}
  return { kept }
}

/** The newest call the cell has in flight. */
const newestCall = (running: Running) => Arr.findLast(running.calls, (record) => record.state === "running")

/** What it set that no save has, when there is any. */
const unsavedOf = (running: Running): Pick<Standing, "unsaved"> =>
  Option.match(Option.liftPredicate([...new Set([...running.unlanded, ...running.unsaved])].sort(), (names) => names.length > 0), { onNone: () => ({}), onSome: (unsaved) => ({ unsaved }) })

/** Where the cell stands: its line, and the newest call it waits on; none on an engine that tells no line. */
const standingOf = (running: Running): Option.Option<Standing> =>
  Option.map(running.stands, (at) => ({
    ...at,
    ...unsavedOf(running),
    ...Option.match(newestCall(running), { onNone: () => ({}), onSome: (record) => ({ call: record.name }) }),
  }))

/** The tools a cell called since its answer, with those it waited on then. */
const sinceOf = (running: Running): ReadonlyArray<string> => running.since.map((record) => record.name)

/** A cell that runs on past its turn, as its answer names it. */
const runsOnOf = (running: Running) =>
  Option.match(
    Option.orElse(running.unkept, () => Option.filter(standingOf(running), () => running.continuing && running.outliving)),
    { onNone: () => ({}), onSome: (at) => ({ runsOn: { handle: continuationIdOf(running), ...at, unkept: Option.isSome(running.unkept) } }) },
  )

/** The calls a cell waits on. */
const waitedCalls = (running: Running) => running.calls.filter((record) => record.state === "running")

/** What a lost cell's calls answered: the words of it, and the `state` field of the one answer when it waited on one call that gave one. */
interface LostAnswer {
  readonly words: string
  readonly state: Option.Option<string>
}

/** The `state` field of a call's answer, when it succeeded with a value that has one. */
const answerState = (exit: Exit.Exit<Answer, CallFailed>): Option.Option<string> =>
  Exit.match(exit, { onFailure: () => Option.none<string>(), onSuccess: (answer) => stateOf(valueOf(answer)) })

/** A call's end as a lost cell's letter says it: a text as it is, anything else as JSON, a failure by its message. */
const answerWords = (exit: Exit.Exit<Answer, CallFailed>): string =>
  Exit.match(exit, {
    onFailure: () => `an error: ${Option.match(Exit.findErrorOption(exit), { onNone: () => "it was stopped", onSome: (failed) => failed.message })}`,
    onSuccess: (answer) => Option.getOrElse(Option.liftPredicate(valueOf(answer), Predicate.isString), () => Formatter.formatJson(valueOf(answer))),
  })

/** What the calls of one line answered, as a lost cell's letter says it: each named when there are more than one. */
const lostAnswerOf = (calls: ReadonlyArray<{ readonly name: string; readonly exit: Exit.Exit<Answer, CallFailed> }>): LostAnswer => {
  const answers = calls.map(({ name, exit }) => ({ name, words: answerWords(exit), state: answerState(exit) }))
  return Option.match(Option.liftPredicate(answers, (all) => all.length === 1), {
    onSome: (all) => ({ words: all.map((each) => each.words).join("\n"), state: Option.flatMap(Arr.head(all), (each) => each.state) }),
    onNone: () => ({ words: answers.map((each) => `${each.name}: ${each.words}`).join("\n"), state: Option.none() }),
  })
}

/** How a cell that ran on ended, as its session is told: where it stood, or the last call of one that stands at no line. */
const endOf = (running: Running, outcome: ContinuationOutcome, output: string, answered: Option.Option<LostAnswer>): ContinuationEnd => ({
  handle: continuationIdOf(running),
  outcome,
  output,
  ...Option.match(Option.filter(standingOf(running), () => running.outliving), {
    onNone: () => ({
      ...Option.match(Option.filter(Arr.last(running.calls), () => outcome === "lost"), { onNone: () => ({}), onSome: (record) => ({ lastCall: record.name }) }),
      ...Option.match(Option.liftPredicate(running, () => outcome === "lost"), { onNone: () => ({}), onSome: unsavedOf }),
    }),
    onSome: (at) => ({ at, since: sinceOf(running) }),
  }),
  ...Option.match(Option.orElse(answered, () => Option.filter(running.unwritten, ({ words }) => words !== "")), { onNone: () => ({}), onSome: (each) => ({ answered: each.words, ...Option.match(each.state, { onNone: () => ({}), onSome: (state) => ({ answeredState: state }) }) }) }),
  ...Option.match(running.unwritten, { onNone: () => ({}), onSome: () => ({ unwritten: true }) }),
})

/** The cut journal's `handle`, when the call has one. */
const handleField = (record: CallRecord) => Option.match(Option.liftPredicate(record.handle, (each) => each !== ""), { onNone: () => ({}), onSome: (handle) => ({ handle }) })

/** Where a call stood when its cell was cut, as the cut's journal names it. */
const journalOf = (record: CallRecord, kept: boolean): CallState => {
  if (record.state === "started") return "started"
  if (record.state !== "running") return "finished"
  if (kept) return "pending"
  return "interrupted"
}

/** A reply frame for an answered call: its value, or the reason it cannot be one. */
const replyOf = (call: string, name: string, exit: Exit.Exit<Answer, CallFailed>, automation: boolean): Request => {
  if (Exit.isFailure(exit)) {
    const message = Option.match(Exit.findErrorOption(exit), { onNone: () => `tools.${name} failed`, onSome: (failed) => failed.message })
    return { type: "reply", call, ok: false, message }
  }
  const value = valueOf(exit.value)
  // Work still running past its hold: its handle, for the cell to read it later or stop it. An automation reads the value alone.
  const running = Option.filter(Option.liftPredicate(exit.value, Unfinished.is), () => !automation)
  const answer: Request = Option.match(running, {
    onNone: () => ({ type: "reply", call, ok: true, value }),
    onSome: (unfinished) => ({ type: "reply", call, ok: true, value, running: unfinished.handle }),
  })
  const encoded = encodeFrame(answer)
  if (encoded._tag === "Oversized") return { type: "reply", call, ok: false, message: oversized(encoded.size) }
  const size = encoded.bytes.byteLength
  if (size > MAX_REPLY_BYTES) return { type: "reply", call, ok: false, message: `tools.${name} returned ${size} bytes, over the kernel's ${MAX_REPLY_BYTES}` }
  return answer
}

export const layer = (config: Config) =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const root = yield* Effect.scope
      const handles = new Map<KernelSessionId, Handle>()
      // ── continuations across a restart ──
      /** Per session: the calls its cells made, by their lasting key (psychoscript), held until their cell is done with them. */
      const held = new Map<KernelSessionId, Map<string, { readonly record: CallRecord; readonly cell: string }>>()
      /** Per session: the continuations its last snapshot carried, suspended, by cell id. */
      const carried = new Map<KernelSessionId, ReadonlySet<string>>()
      /** Per session: the carried continuations of a stopped worker, waiting for the restore that resumes them. */
      const parked = new Map<KernelSessionId, Map<string, Running>>()
      /** Per session: the continuations whose end was told (the newest), so a restore never runs one again. */
      const told = new Map<KernelSessionId, ReadonlyArray<string>>()
      /** The lost cells not told yet: each waits for the answer of the call it stood in. */
      const losing = new Set<Running>()
      /** The plugin stops: nothing a lost cell's call answers will be known. */
      let unloading = false
      const heldOf = (session: KernelSessionId) => getOrSet(held, session, () => new Map<string, { readonly record: CallRecord; readonly cell: string }>())
      /** Cell `cell` is done with its calls: none of them is asked for again. */
      const release = (session: KernelSessionId, cell: string) => {
        const calls = heldOf(session)
        for (const [key, each] of calls) if (each.cell === cell) calls.delete(key)
      }
      /** The session `handle` serves. */
      const sessionOf = (handle: Handle) => Option.fromUndefinedOr([...handles].find(([, each]) => each === handle)?.[0])
      const { waitMs = WAIT_MS, atBound = AT_BOUND, askMs = ASK_MS, graceMs = GRACE_MS } = config
      // Each call runs apart from the layer's scope, whose close would await a call that ignores its stop; it stops them within the grace.
      const fork = yield* stoppable(graceMs)
      // Every worker dies with the plugin, and whatever waited on one fails: the
      // watchers that would end a handle live in its scope, which closes first.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          const open = [...handles.values()]
          handles.clear()
          unloading = true
          // The calls go with this server: each lost cell is told now, what its call answers unknown.
          return Effect.andThen(
            Effect.forEach(open, (handle) => kill(handle, UNLOADED), { discard: true }),
            Effect.suspend(() => Effect.forEach([...losing], (running) => tellLost(running, Option.none()), { discard: true })),
          )
        }),
      )

      const computeSpent = `The cell used its ${config.timeoutMs / 1000} s of compute; the worker was killed and its state since the last call is lost`
      /** Why a late snapshot, still unfinished past the next cell's wait, killed the worker before that cell ran. */
      const savingSpent = (within: number) =>
        `The kernel's save of the last cell's bindings was still running past the ${within / 1000} s this cell may wait, so the worker was killed before the cell ran; the next call restores the bindings stored before`
      /** Why a restore past its bound killed the worker: the restore's own time, before any cell ran. */
      const restoreSpent = (what: string, within: number) =>
        `The kernel's restore of ${what} took past the ${within / 1000} s the cell may wait, so the worker was killed before the cell ran; the next call restores them again`
      const cutSpent = `The cut cell's bindings took past the ${config.timeoutMs / 1000} s compute limit to store; the worker was killed and its state since the last call is lost`
      const waitSpent = `The cell's calls waited its ${waitMs / 1000} s, and the worker did not answer the cut within ${graceMs / 1000} s (it was computing); the worker was killed and its state since the last call is lost`

      /** Why a worker that did not hear its cut was killed: it was computing past its limit, or past the wait. */
      // A worker that yields while it computes (psychoscript) hears the cut its compute limit makes: that cut is
      // `compute`, and the bindings it made are kept. Bun's worker hears one only while it sleeps: `idle`.
      const computeCut = COMPUTE_CUTS.get(config.program ?? WORKER) ?? "idle"
      const timerSpent = `The cell sat idle on a timer past its ${waitMs / 1000} s wait, and the worker did not answer the cut within ${graceMs / 1000} s (its code ran again); the worker was killed and its state since the last call is lost`
      const unheard = (reason: CutReason) => {
        if (reason === "idle" || reason === "compute") return computeSpent
        if (reason === "timer") return timerSpent
        return waitSpent
      }

      // ── the compute clock ──

      const resume = (handle: Handle) =>
        Effect.gen(function* () {
          if (Option.isSome(handle.ended)) return
          handle.startedAt = yield* Clock.currentTimeMillis
          const timer = yield* Effect.sleep(Math.max(0, handle.left)).pipe(
            // Cleared first, so what follows does not interrupt the fiber running it; spent, none is left, so the cut's
            // charge (`timeoutMs - left`) is the whole limit.
            Effect.andThen(
              Effect.sync(() => {
                handle.timer = Option.none()
                handle.left = 0
              }),
            ),
            Effect.andThen(Effect.suspend(() => handle.spent)),
            Effect.forkIn(handle.scope),
          )
          handle.timer = Option.some(timer)
        })

      const pause = (handle: Handle) =>
        Effect.gen(function* () {
          const timer = handle.timer
          if (Option.isNone(timer)) return
          handle.timer = Option.none()
          yield* Fiber.interrupt(timer.value)
          handle.left -= (yield* Clock.currentTimeMillis) - handle.startedAt
        })

      /** Runs `work` under the compute limit: past it, `spent` (the worker dies, unless a cell decides a cut). */
      const bounded = <A, E>(handle: Handle, work: Effect.Effect<A, E>, spent: Effect.Effect<void> = kill(handle, computeSpent)) =>
        Effect.gen(function* () {
          handle.left = config.timeoutMs
          handle.spent = spent
          yield* resume(handle)
          return yield* work
        }).pipe(Effect.ensuring(Effect.suspend(() => pause(handle))))

      // ── a continuation's compute clock ──

      /** Runs the continuation's compute clock while none of its calls is in flight; spent, the worker stops it (`stop`). */
      const runCompute = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          if (!running.continuing || running.resting || Option.isSome(running.computeTimer) || running.inflight > 0) return
          running.computeAt = yield* Clock.currentTimeMillis
          const timer = yield* Effect.sleep(Math.max(0, running.computeLeft)).pipe(
            Effect.andThen(Effect.sync(() => (running.computeTimer = Option.none()))),
            Effect.andThen(stopRunning(handle, running)),
            Effect.forkIn(handle.scope),
          )
          running.computeTimer = Option.some(timer)
        })

      /**
       * Asks the worker to stop a cell that runs on. Bun's hears it between lines and calls alone: a cell that does not
       * yield within the grace is ended with its worker, itself told as cut, the others that ran in it as lost (`leaveOf`).
       */
      const stopRunning = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          const asked = yield* Clock.currentTimeMillis
          yield* send(handle, { type: "stop", id: running.id })
          if (!handle.outlives) return
          yield* fork(
            Effect.sleep(graceMs).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (handle.continuations.get(running.id) !== running || Option.isSome(handle.ended)) return Effect.void
                  handle.continuations.delete(running.id)
                  return retire(handle, running.session, "stop-unheard", STOP_UNHEARD, asked).pipe(
                    Effect.andThen(over(running, "cut", "")),
                  )
                }),
              ),
            ),
          )
        })

      const pauseCompute = (running: Running) =>
        Effect.gen(function* () {
          const timer = running.computeTimer
          if (Option.isNone(timer)) return
          running.computeTimer = Option.none()
          yield* Fiber.interrupt(timer.value)
          running.computeLeft -= (yield* Clock.currentTimeMillis) - running.computeAt
        })

      /**
       * Its handle was cancelled: the worker stops its program (`stop`, as at its compute bound; it ends `cut`, its
       * timers cleared) and no call of it is served again. A cell's calls in flight are interrupted; those of work left
       * past a top level (psychoscript) are kept running as a cut cell's are, each its own handle. None once it ended.
       * `left`: another instance told it as lost, so no call of it is kept, and only those that take an end are interrupted.
       */
      const cancelled = (running: Running, left = false): Effect.Effect<ReadonlyArray<Cut["detached"][number]>> =>
        Effect.gen(function* () {
          const interruptCalls = (stopped: Running) => interruptWaited(stopped, (record) => !left || takesEnd(record))
          const outliving = running.outliving || left
          const serving = Option.filter(Option.fromUndefinedOr(handles.get(running.session)), (handle) => handle.continuations.get(running.id) === running)
          // Lost with its worker and waiting for its call's answer: the cancel is that call's stop.
          if (losing.delete(running)) yield* interruptCalls(running)
          // Parked: no worker runs it, and none resumes it.
          if (unpark(running)) {
            running.cancelled = true
            const { detached } = tally(running, !outliving)
            if (outliving) yield* interruptCalls(running)
            endedHere(running)
            return detached
          }
          if (Option.isNone(serving) || running.cancelled) return []
          running.cancelled = true
          yield* pauseCompute(running)
          if (outliving) {
            yield* stopRunning(serving.value, running)
            yield* interruptCalls(running)
            return []
          }
          const { detached } = tally(running, true)
          yield* stopRunning(serving.value, running)
          return detached
        })

      /** Asks the calls the cell has in flight (`which`: of them, these) to stop, awaiting none: one that does not yield to it holds no one. */
      const interruptWaited = (running: Running, which: (record: CallRecord) => boolean = () => true) =>
        Effect.forEach(waitedCalls(running).filter(which).flatMap((record) => Option.toArray(record.fiber)), (fiber) => Effect.forkDetach(stopWithin(fiber, graceMs)), { discard: true })

      /**
       * A worker ended: each cell that ran on in it and stands where the last snapshot has it waits for the restore that
       * resumes it (its `parked` hears it; as the plugin stops, no restore comes, and the kernel tells every cell); one a
       * worker resumed before and that did not move there is not tried again, unless the host stopped it. Any other is lost, and told once the call it stood in answers, or now when it stood in none.
       */
      const leaveOf = (session: KernelSessionId, { continuations, stopped }: Handle) =>
        Effect.suspend(() => {
          const keeps = Option.getOrElse(Option.fromUndefinedOr(carried.get(session)), (): ReadonlySet<string> => new Set())
          const running = [...continuations.values()]
          continuations.clear()
          const stays = (each: Running) => keeps.has(each.id) && !each.moved && !each.cancelled && (stopped || !each.revived)
          const gone = running.filter((each) => !stays(each))
          const staying = running.filter(stays)
          for (const each of staying) {
            each.before = joined(each.before, each.said)
            each.said = ""
            getOrSet(parked, session, () => new Map<string, Running>()).set(each.id, each)
          }
          for (const each of gone) losing.add(each)
          // Each made now, for this park alone.
          const told = staying.map(toldParked)
          return Effect.forEach(running, pauseCompute, { discard: true }).pipe(
            Effect.andThen(Effect.forEach(gone, toldLost, { discard: true })),
            Effect.andThen(Effect.forEach(told.filter(() => !unloading), (each) => each, { discard: true })),
          )
        })

      const toldParked = (running: Running) => {
        running.parks += 1
        const lost = unparked(running, running.parks)
        return Effect.forEach(Option.toArray(Option.fromUndefinedOr(running.cell.continuation?.parked)), (hook) => hook(lost), { discard: true })
      }
      /** Cell `running`, still in its park `at`, is given up: it is lost. None once a worker resumed it, parked again since or not. */
      const unparked = (running: Running, at: number) =>
        Effect.suspend(() => {
          if (running.parks !== at || !unpark(running)) return Effect.void
          losing.add(running)
          return toldLost(running)
        })
      /** Takes `running` from the parked cells; whether it was one. */
      const unpark = (running: Running) => {
        const waiting = Option.filter(Option.fromUndefinedOr(parked.get(running.session)), (cells) => cells.get(running.id) === running)
        return Option.exists(waiting, (cells) => cells.delete(running.id))
      }

      /** Tells a lost cell: now when it stood in no call (or is work past a top level, which names its last call), else once that answers; as the plugin stops, its finalizer tells it. */
      const toldLost = (running: Running) => {
        if (unloading) return Effect.void
        if (!running.outliving || waitedCalls(running).length === 0) return tellLost(running, Option.none())
        return Effect.asVoid(fork(answeredLost(running)))
      }
      /** Tells a lost cell once the calls it stood in answered. */
      const answeredLost = (running: Running) =>
        Effect.gen(function* () {
          const calls = waitedCalls(running)
          const answers = yield* Effect.forEach(calls, (record) => Effect.map(Effect.exit(Deferred.await(record.answer)), (exit) => ({ name: record.name, exit })))
          yield* tellLost(running, Option.some(lostAnswerOf(answers)))
        })
      const tellLost = (running: Running, answered: Option.Option<LostAnswer>) =>
        Effect.suspend(() => {
          if (!losing.delete(running)) return Effect.void
          return over(running, "lost", "", answered)
        })

      /** A continuation ended: its session is woken once, by the handle its cell's answer named; told before the answer, once it comes. */
      const ended = (handle: Handle, frame: Extract<Response, { type: "continued" }>) =>
        Effect.gen(function* () {
          const early = Option.filter(handle.running, (running) => running.id === frame.id && !running.decided)
          for (const running of Option.toArray(early)) running.endedEarly = Option.some(frame)
          const found = Option.fromUndefinedOr(handle.continuations.get(frame.id))
          // One an earlier host ran, which the restore did not run: lost, by name.
          const orphan = Option.filter(sessionOf(handle), () => Option.isNone(early) && frame.outcome === "lost")
          if (Option.isNone(found)) return yield* Effect.forEach(Option.toArray(orphan), (session) => over(orphanOf(session, frame.id), "lost", ""), { discard: true })
          const running = found.value
          handle.continuations.delete(frame.id)
          yield* over(running, frame.outcome, joined(running.before, frame.output))
        })

      /** `running` ended: none of its calls is asked for again, and no restore runs it again. */
      const endedHere = (running: Running) => {
        release(running.session, running.id)
        told.set(running.session, [...Option.getOrElse(Option.fromUndefinedOr(told.get(running.session)), (): ReadonlyArray<string> => []), running.id].slice(-MAX_TOLD))
      }

      /** Continuation `running` is over: its session is woken once, and its end is kept, so no restore runs it again. */
      const over = (running: Running, outcome: ContinuationOutcome, output: string, answered: Option.Option<LostAnswer> = Option.none()) =>
        Effect.gen(function* () {
          yield* pauseCompute(running)
          endedHere(running)
          const end = endOf(running, outcome, output, answered)
          for (const hook of Option.toArray(Option.fromUndefinedOr(running.cell.continuation))) yield* hook.ended(end)
          for (const wake of Option.toArray(Option.fromUndefinedOr(config.wake))) yield* wake(running.session, end)
        })

      /**
       * A restored continuation asks for a call it made before the restart: the host hands over the answer of the call
       * it still holds, never making it again; one it does not hold (it died with an earlier host) is answered lost.
       */
      const rejoined = (handle: Handle, frame: Extract<Response, { type: "rejoin" }>) =>
        Effect.gen(function* () {
          const asker = madeBy(handle, Option.fromUndefinedOr(frame.cell))
          const holding = Option.flatMap(asker, (running) => Option.fromUndefinedOr(heldOf(running.session).get(frame.key)))
          if (Option.isNone(asker) || Option.isNone(holding)) return yield* send(handle, { type: "reply", call: frame.call, ok: false, message: CALL_LOST })
          const running = asker.value
          const record = holding.value.record
          running.inflight++
          yield* pauseCompute(running)
          yield* fork(
            Effect.gen(function* () {
              const exit = yield* Effect.exit(Deferred.await(record.answer))
              yield* send(handle, replyOf(frame.call, record.name, exit, false))
              if (--running.inflight === 0) yield* runCompute(handle, running)
            }),
          )
        })

      /**
       * A restore resumed cell `id`'s continuation, one a stopped worker left parked here (`keep`): it runs on. One this
       * host never saw is never resumed; the worker names it lost (`ended`).
       */
      const resumedOn = (handle: Handle, id: string) =>
        Effect.gen(function* () {
          const session = sessionOf(handle)
          if (Option.isNone(session)) return
          const waiting = getOrSet(parked, session.value, () => new Map<string, Running>())
          const found = Option.fromUndefinedOr(waiting.get(id))
          // Cancelled while the worker restored it.
          if (Option.isNone(found)) return yield* send(handle, { type: "stop", id })
          const running = found.value
          waiting.delete(id)
          // Its calls in flight are asked for again (`rejoin`), each counted then.
          running.inflight = 0
          running.resting = false
          running.revived = true
          handle.continuations.set(id, running)
          yield* runCompute(handle, running)
        })

      /** A continuation this host never saw, which a restore named lost: it only ends, so its calls are refused by name. */
      const orphanOf = (session: KernelSessionId, id: string): Running => ({
        ...freshRunning(() => id, session, { source: "", tools: [], call: () => Effect.fail(new CallFailed({ message: ORPHANED })) }),
        decided: true,
        continuing: true,
      })

      /** A cell to run, as the host first knows it. */
      const freshRunning = (idOf: (token: string) => string, session: KernelSessionId, cell: Cell): Running => {
        const token = crypto.randomUUID()
        return runningOf(idOf(token), token, session, cell)
      }
      const runningOf = (id: string, token: string, session: KernelSessionId, cell: Cell): Running => ({
        id,
        token,
        cell,
        output: makeBoundedOutput({ limit: MAX_DISPLAY_CHARS, headLimit: MAX_DISPLAY_HEAD_CHARS }),
        outputEnded: false,
        ended: Deferred.makeUnsafe(),
        outputDone: Deferred.makeUnsafe(),
        calls: [],
        inflight: 0,
        span: 0,
        decided: false,
        waitingOn: "calls",
        waitLeft: Math.min(waitMs, Option.getOrElse(Option.fromUndefinedOr(cell.waitMs), () => waitMs)),
        restLeft: Math.min(waitMs, Option.getOrElse(Option.fromUndefinedOr(cell.waitMs), () => waitMs)),
        askSpent: 0,
        mark: 0,
        asked: false,
        waitTimer: Option.none(),
        statusAt: Option.none(),
        boundedAnswered: Option.none(),
        session,
        continuing: false,
        computeLeft: 0,
        computeAt: 0,
        computeTimer: Option.none(),
        resting: false,
        live: 0,
        outliving: false,
        full: false,
        unkept: Option.none(),
        stands: Option.none(),
        since: [],
        unsaved: [],
        unlanded: [],
        rowWrites: Semaphore.makeUnsafe(1),
        moved: false,
        revived: false,
        parks: 0,
        before: "",
        said: "",
        lineFrom: 0,
        unwritten: Option.none(),
        cancelled: false,
        endedEarly: Option.none(),
        waitBudget: Math.min(waitMs, Option.getOrElse(Option.fromUndefinedOr(cell.waitMs), () => waitMs)),
        startedAt: 0,
        pausedMs: 0,
        pausedAt: 0,
        decidedAt: 0,
      })

      /** The cell a call frame is of: the one it names (the running cell or a continuation), else the running cell. */
      const madeBy = (handle: Handle, cell: Option.Option<string>): Option.Option<Running> =>
        Option.match(cell, {
          onNone: () => handle.running,
          onSome: (id) =>
            Option.orElse(
              Option.filter(handle.running, (running) => running.id === id),
              () => Option.fromUndefinedOr(handle.continuations.get(id)),
            ),
        })

      // ── the waiting clock ──

      /** Whether the waiting clock reads the session's asks: only in `interrupt` mode, for a cell that can say. */
      const readsAsks = (running: Running) => atBound === "interrupt" && Predicate.isNotUndefined(running.cell.asking)

      /** Brings the waiting clock up to now: the time since its mark is waiting, or asking. */
      const account = (running: Running, now: number) => {
        const passed = Math.max(0, now - running.mark)
        if (running.asked) running.askSpent += passed
        else if (running.waitingOn === "rest") running.restLeft -= passed
        else running.waitLeft -= passed
        running.mark = now
      }

      /** The cell's waiting budget left now, as a call is told it. */
      const remaining = (running: Running, now: number) => {
        if (running.cell.automation === true) return Number.POSITIVE_INFINITY
        // No cell waits on a continuation's call: it is told the kernel's whole wait.
        if (running.continuing) return waitMs
        // The calls' wait stands still while the cell rests beside them.
        if (running.inflight === 0 || running.asked || running.waitingOn !== "calls" || running.resting) return Math.max(0, running.waitLeft)
        return Math.max(0, running.waitLeft - (now - running.mark))
      }

      /** How long the clock sleeps before it looks again: to the ask's or the wait's end, or a tick while it reads asks. */
      const nextWait = (running: Running) => {
        if (running.asked) return Math.min(TICK_MS, askMs - running.askSpent)
        if (readsAsks(running)) return Math.min(TICK_MS, leftOf(running))
        return leftOf(running)
      }

      /** The time left to the wait the clock charges. */
      const leftOf = (running: Running) => {
        if (running.waitingOn === "rest") return running.restLeft
        return running.waitLeft
      }

      /**
       * What the waiting clock charges now (TimerRest.tla `Want`): the rest's wait while the cell rests on its timers
       * with nothing it started in flight or live; nothing while it rests beside one (it may end the wait); the calls'
       * wait while its code runs or waits with a call in flight; else nothing.
       */
      const wanted = (running: Running): Option.Option<Running["waitingOn"]> => {
        if (running.cell.automation === true || running.decided || running.outliving || running.continuing) return Option.none()
        if (running.resting) return Option.liftPredicate("rest" as const, () => running.inflight === 0 && running.live === 0)
        return Option.liftPredicate("calls" as const, () => running.inflight > 0)
      }

      /** Sets the waiting clock to what the cell's state wants, after any event that changes it: never left as an earlier event set it. */
      const followWait = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          const want = wanted(running)
          if (Option.isSome(running.waitTimer) && Option.contains(want, running.waitingOn)) return
          yield* stopWaiting(running)
          if (Option.isNone(want)) return
          running.waitingOn = want.value
          yield* startWaiting(handle, running, yield* Clock.currentTimeMillis)
        })

      const startWaiting = (handle: Handle, running: Running, now: number) =>
        Effect.gen(function* () {
          // Started later than asked (a chunk's calls are launched first): by then the state may want none.
          if (running.cell.automation === true || running.decided || !Option.contains(wanted(running), running.waitingOn)) return
          running.mark = now
          running.asked = false
          const asking = running.cell.asking
          running.statusAt = yield* Option.match(Option.fromUndefinedOr(running.cell.statusAt), { onNone: () => Effect.succeedNone, onSome: (read) => read })
          const tick: Effect.Effect<void> = Effect.gen(function* () {
            for (;;) {
              if (readsAsks(running)) for (const ask of Option.toArray(Option.fromUndefinedOr(asking))) running.asked = yield* ask
              const toStatus = Option.getOrElse(Option.map(running.statusAt, (due) => due - running.mark), () => Number.POSITIVE_INFINITY)
              yield* Effect.sleep(Math.max(0, Math.min(nextWait(running), toStatus)))
              const at = yield* Clock.currentTimeMillis
              account(running, at)
              if (running.askSpent >= askMs) return yield* decideFrom(handle, running, "asking")
              if (leftOf(running) <= 0) {
                // A call bounded by the budget it was told answers at this same moment: its answer is in before the
                // cut is decided, so the cut never races it. A tool that does not keep its bound is cut after the grace.
                if (running.waitingOn === "calls" && boundedRunning(running)) {
                  const answeredAll = yield* Deferred.make<void>()
                  running.boundedAnswered = Option.some(answeredAll)
                  yield* Deferred.await(answeredAll).pipe(Effect.timeoutOption(graceMs))
                }
                return yield* decideFrom(handle, running, waitedOn(running))
              }
              // Before the session's cache lapses: the cell answers with its calls' status, each kept as a handle.
              if (Option.exists(running.statusAt, (due) => at >= due)) return yield* decideFrom(handle, running, "status")
            }
          })
          running.waitTimer = Option.some(yield* Effect.forkIn(tick, handle.scope))
        })

      /** What waited out the cell's wait: its rest on its timers, or its calls. */
      const waitedOn = (running: Running): CutReason => {
        if (running.waitingOn === "rest") return "timer"
        return "waiting"
      }

      /** The ms the cut's bound waited: the rest's own wait for a timer cut, else the calls'. */
      const waitedOf = (running: Running, reason: CutReason) => {
        if (reason === "timer") return running.waitBudget - running.restLeft
        return running.waitBudget - running.waitLeft
      }

      /** A decision from the clock's own fiber: cleared first, so the decision does not interrupt it. */
      const decideFrom = (handle: Handle, running: Running, reason: CutReason) =>
        Effect.suspend(() => {
          running.waitTimer = Option.none()
          return decide(handle, running, reason)
        })

      const stopWaiting = (running: Running) =>
        Effect.gen(function* () {
          const timer = running.waitTimer
          if (Option.isNone(timer)) return
          running.waitTimer = Option.none()
          yield* Fiber.interrupt(timer.value)
          account(running, yield* Clock.currentTimeMillis)
          running.asked = false
        })

      // ── the cut ──

      /** Whether `running` is the handle's cell, live and with nothing decided yet. */
      const undecided = (handle: Handle, running: Running) =>
        !running.decided && Option.isNone(handle.ended) && Option.exists(handle.running, (current) => current === running)

      /** Whether a cell at this bound ends its turn and runs on: a wait's bound, on an engine that can, for a session it can wake. */
      const mayRunOn = (handle: Handle, running: Running, reason: CutReason) =>
        handle.outlives && atBound === "detach" && running.cell.automation !== true && Predicate.isNotUndefined(running.cell.continuation) && WAITS.has(reason)

      /**
       * The cell's turn ends and the cell does not: the worker is asked for the cell so far, and runs it on. One that
       * does not answer within the grace (it computes) is ended, as one that does not hear its cut is.
       */
      const outlive = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          running.outliving = true
          const asked = yield* Clock.currentTimeMillis
          yield* stopWaiting(running)
          yield* send(handle, { type: "outlive", id: running.id })
          yield* fork(
            Effect.sleep(graceMs).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (!undecided(handle, running)) return Effect.void
                  return retire(handle, running.session, "cut-unheard", waitSpent, asked)
                }),
              ),
            ),
          )
        })

      /**
       * The one decision: the calls not answered now are the cut's, and no reply reaches the worker after it. In
       * `detach` mode, and for an `asking` cut, each is kept running as a handle; else each is interrupted.
       */
      const decide = (handle: Handle, running: Running, reason: CutReason): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (!undecided(handle, running) || running.outliving) return
          if (mayRunOn(handle, running, reason)) {
            if (handle.continuations.size < MAX_CONTINUATIONS) return yield* outlive(handle, running)
            running.full = true
          }
          running.decided = true
          yield* stopWaiting(running)
          yield* pause(handle)
          const now = yield* Clock.currentTimeMillis
          running.decidedAt = now
          const session = running.session
          const computeMs = config.timeoutMs - handle.left
          yield* Effect.logInfo(cutLine({ session, bound: reason, waitedMs: waitedOf(running, reason), computeMs, inflight: running.inflight }))
          if (reason === "idle" || reason === "compute") yield* logCompute(running, computeMs, now)
          Deferred.doneUnsafe(running.ended, Effect.succeed(Ending.cases.cut.make({ reason })))
        })

      /** The ms of the pause still open at `now`: a call in flight, or a rest on the cell's timers. */
      const openPause = (running: Running, now: number) => {
        if (running.inflight > 0 || running.resting) return now - running.pausedAt
        return 0
      }

      /** The compute-limit line of `running`, charged `computeMs`, at `now`: a pause still open counts to now. */
      const logCompute = (running: Running, computeMs: number, now: number) =>
        Effect.logInfo(
          computeLine({
            session: running.session,
            computeMs,
            pausedMs: running.pausedMs + openPause(running, now),
            beforeReadyMs: Option.match(Option.fromUndefinedOr(running.cell.arrivedAt), { onNone: () => 0, onSome: (at) => running.startedAt - at }),
            inflight: running.inflight,
          }),
        )

      /** Kills `handle` with `reason`, its retire logged: why, and the ms since `since`. */
      const retire = (handle: Handle, session: KernelSessionId, why: RetireWhy, reason: string, since: number) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* Effect.logInfo(retiredLine({ session, why, ms: now - since }))
          yield* kill(handle, reason)
        })

      /** Whether a call the cell made bounded by its own budget (`How.bounded`) still runs. */
      const boundedRunning = (running: Running) => running.calls.some((record) => record.state === "running" && record.bounded)

      /** A call answered: its reply goes to the worker; work still running past its hold is replied `running`, its handle named, and the cell goes on. */
      const answered = (handle: Handle, running: Running, record: CallRecord, exit: Exit.Exit<Answer, CallFailed>) =>
        Effect.gen(function* () {
          if (record.state !== "running") return
          const continuing = running.continuing && !running.cancelled && Option.isNone(handle.ended)
          // After the cut (or a cancel) its answer is its handle's alone; a continuation's is its own.
          if (!continuing && !undecided(handle, running)) return
          const started = Exit.isSuccess(exit) && Unfinished.is(exit.value) && running.cell.automation !== true
          if (started) {
            record.state = "started"
            record.handle = exit.value.handle
          } else if (Exit.isSuccess(exit)) {
            record.state = "finished"
            record.value = valueOf(exit.value)
          } else record.state = "failed"
          if (continuing) {
            moves(running)
            yield* send(handle, replyOf(record.call, record.name, exit, false))
            if (--running.inflight === 0) yield* runCompute(handle, running)
            return
          }
          if (started) for (const ended of Option.toArray(record.runsOn)) yield* runsOnBeside(handle, running, ended)
          if (--running.inflight === 0) yield* callsDone(handle, running)
          yield* send(handle, replyOf(record.call, record.name, exit, running.cell.automation === true))
          // The clock waiting at the wait's end for the bounded calls decides once the last of them is in.
          if (!boundedRunning(running)) for (const waiting of Option.toArray(running.boundedAnswered)) Deferred.doneUnsafe(waiting, Effect.void)
          if (running.inflight === 0 && !running.decided && !running.resting) yield* resume(handle)
        })

      /**
       * The open cell's last call in flight answered. A cell resting on its timers waits on: its wait runs until its code
       * runs again, unless a handle of its still runs, which may end the wait (`live`): then nothing bounds the rest until
       * the last one ends. Any other cell's wait ends here.
       */
      const callsDone = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          if (!running.resting) running.pausedMs += (yield* Clock.currentTimeMillis) - running.pausedAt
          yield* followWait(handle, running)
        })

      /**
       * A call of the open cell's ran on past its hold as a handle, whose work ends with `ended`: it is live until then,
       * and once the last live one ends, a cell still resting on its timers waits under its bound again.
       */
      const runsOnBeside = (handle: Handle, running: Running, ended: Effect.Effect<void>) =>
        Effect.gen(function* () {
          running.live++
          yield* ended.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                running.live--
                if (undecided(handle, running)) yield* followWait(handle, running)
              }),
            ),
            Effect.forkIn(handle.scope),
          )
        })

      /**
       * The open cell's code is idle on its timers (`resting`), or runs again: a wait on a timer is not compute (spec
       * "How a cell ends"), so its compute clock stands still and its waiting clock runs, as for a call in flight.
       * An automation's cell has no wait: its timers stay its compute.
       */
      const restsOpen = (handle: Handle, running: Running, resting: boolean) =>
        Effect.gen(function* () {
          if (running.cell.automation === true || running.resting === resting) return
          running.resting = resting
          if (!undecided(handle, running)) return
          // The rest's own wait runs only while nothing the cell started may end it; beside a call in flight the
          // calls' wait stands still while it rests, and runs on once its code does (its compute stays paused).
          yield* followWait(handle, running)
          if (running.inflight > 0) return
          const now = yield* Clock.currentTimeMillis
          if (resting) {
            running.pausedAt = now
            yield* pause(handle)
            return
          }
          running.pausedMs += now - running.pausedAt
          yield* resume(handle)
        })

      /**
       * One tool call, as its frame made it: in flight from now, so the calls of one batch are siblings before any of
       * them runs. Nothing after the cut is decided.
       */
      const register = (handle: Handle, running: Running, frame: Extract<Response, { readonly type: "call" }>, clocks: Array<Effect.Effect<void>>) =>
        Effect.gen(function* () {
          // None after a cut, nor once its continuation was cancelled: that call is never made.
          if ((running.decided && !running.continuing) || running.cancelled) return Option.none<CallRecord>()
          const now = yield* Clock.currentTimeMillis
          // A continuation's call: no cell waits on it, and its compute stands still while it runs.
          if (running.continuing) {
            running.inflight++
            yield* pauseCompute(running)
          } else if (running.inflight++ === 0) {
            running.span += 1
            // A cell resting on its timers stops its rest's wait: the call may end it.
            yield* stopWaiting(running)
            if (!running.resting) {
              running.pausedAt = now
              yield* pause(handle)
              // The calls' wait is counted from now, each call told what is left of it; the clock that cuts starts once
              // the chunk's calls are launched, so each told bounded is marked before it reads them.
              running.waitingOn = "calls"
              running.mark = now
              running.asked = false
              clocks.push(startWaiting(handle, running, now))
            }
          }
          const record: CallRecord = {
            call: frame.call,
            name: frame.name,
            input: frame.input,
            explicit: frame.explicit,
            span: running.span,
            state: "running",
            value: null,
            handle: "",
            answer: Deferred.makeUnsafe(),
            exit: Option.none(),
            fiber: Option.none(),
            at: now,
            last: Effect.succeedNone,
            bounded: false,
            runsOn: Option.none(),
          }
          running.calls.push(record)
          if (running.continuing) {
            running.since.push(record)
            moves(running)
            running.unsaved = frame.unsaved ?? running.unsaved
            // Named on its row too, for the server that finds it after a kill; nothing waits on this write.
            yield* fork(writeStanding(running))
          }
          for (const key of Option.toArray(Option.fromUndefinedOr(frame.key))) heldOf(running.session).set(key, { record, cell: running.id })
          return Option.some(record)
        })

      /** Runs a registered call in the layer's scope, never the worker's: its answer is kept for the handle a cut would make of it. */
      const launch = (handle: Handle, running: Running, record: CallRecord) =>
        Effect.gen(function* () {
          const how = {
            explicit: record.explicit,
            handle: handleIdOf(running, record),
            remainingMs: remaining(running, record.at),
            report: (line: string) => Effect.sync(() => void (record.last = Effect.succeed(Option.some(line)))),
            follow: (read: Effect.Effect<Option.Option<string>>) => Effect.sync(() => void (record.last = read)),
            bounded: Effect.sync(() => void (record.bounded = true)),
            runsOn: (ended: Effect.Effect<void>) => Effect.sync(() => void (record.runsOn = Option.some(ended))),
            // The cell's turn ends at the hold, and the call stays the cell's.
            ...Option.match(Option.liftPredicate(running, () => mayRunOn(handle, running, "waiting")), { onNone: () => ({}), onSome: () => ({ outlasts: Effect.suspend(() => decide(handle, running, "waiting")) }) }),
          }
          const fiber = yield* running.cell.call(record.name, record.input, how).pipe(
            Effect.onExit((exit) =>
              Effect.suspend(() => {
                record.exit = Option.some(exit)
                return Deferred.done(record.answer, exit)
              }),
            ),
            Effect.exit,
            Effect.flatMap((exit) => answered(handle, running, record, exit)),
            fork,
          )
          record.fiber = Option.some(fiber)
        })

      /** The cut's account of the cell's calls, each as it stood: the record of a call that ended before its stop landed is `finished`. */
      const tally = (running: Running, kept: boolean) => {
        const open = running.inflight > 0
        const detached: Array<Cut["detached"][number]> = []
        const interrupted: Array<Cut["interrupted"][number]> = []
        const finished: Array<Cut["finished"][number]> = []
        const started: Array<Cut["started"][number]> = []
        const calls: Array<Cut["calls"][number]> = []
        for (const record of running.calls) {
          for (const ended of Option.toArray(record.exit)) {
            if (record.state === "running" && !kept && Exit.isSuccess(ended)) {
              record.state = "finished"
              record.value = valueOf(ended.value)
            }
          }
          const state = journalOf(record, kept)
          if (record.state === "running" && kept) {
            // Unique as the cell's token is, and the call's id within the cell.
            const handleId = handleIdOf(running, record)
            record.handle = handleId
            const fiber = record.fiber
            detached.push({
              name: record.name,
              input: record.input,
              handle: handleId,
              startedAt: record.at,
              last: Effect.suspend(() => record.last),
              result: Deferred.await(record.answer),
              // Asked, never awaited: a call that does not yield to it must not hold its stopper.
              interrupt: Effect.forEach(Option.toArray(fiber), (each) => Effect.forkDetach(stopWithin(each, graceMs)), { discard: true }),
            })
          }
          if (record.state === "running" && !kept) interrupted.push({ name: record.name, input: record.input, mayHaveRun: true })
          if (record.state === "finished" && open && record.span === running.span) finished.push({ name: record.name, input: record.input, value: record.value })
          if (record.state === "started") started.push({ name: record.name, handle: record.handle })
          calls.push({ name: record.name, input: record.input, state, ...handleField(record) })
        }
        return { detached, interrupted, finished, started, calls }
      }

      /** Asks the worker for the cut cell as it stands, then retires it; one that does not answer in time is killed. */
      const cutCell = (handle: Handle, running: Running, reason: CutReason) =>
        Effect.gen(function* () {
          // A status cut keeps its calls whatever the mode: it only tells where they stand.
          const kept = atBound === "detach" || reason === "asking" || reason === "status"
          // Stopped first; a call that ended before its stop landed ended, and is the cut's `finished`, never `interrupted`.
          // A call that does not yield to its stop holds the cut no longer than the grace: it is the cut's `interrupted`.
          if (!kept) yield* Fiber.interruptAll(running.calls.flatMap((record) => Option.toArray(Option.filter(record.fiber, () => record.state === "running")))).pipe(Effect.timeoutOption(graceMs))
          const { detached, interrupted, finished, started, calls } = tally(running, kept)
          const waitedOnCall = Option.map(newestCall(running), (record) => record.name)
          // Two answers: 'cutting' within the grace (the worker yields), then the cell as it stood within the compute
          // limit, as a snapshot has (its time grows with the bindings it encodes).
          const id = nextId(handle)
          const stood = Deferred.makeUnsafe<Response, WorkerLost>()
          handle.waiting.set(`${id}/cut`, stood)
          // Other cells run in the worker: it lives on for them.
          const spared = handle.outlives && handle.continuations.size > 0
          const heard = yield* request(handle, { type: "cut", spare: spared, id, reason, calls: running.calls.map((record) => ({ call: record.call, state: journalOf(record, kept), ...handleField(record) })) }).pipe(Effect.timeoutOption(graceMs))
          if (Option.isNone(heard)) {
            yield* retire(handle, running.session, "cut-unheard", unheard(reason), running.decidedAt)
            return yield* Effect.fail(endedOr(handle, waitSpent))
          }
          const frame = yield* Deferred.await(stood).pipe(Effect.timeoutOption(config.timeoutMs))
          if (Option.isNone(frame) || frame.value.type !== "cut") {
            yield* retire(handle, running.session, "cut-store-past-limit", cutSpent, running.decidedAt)
            return yield* Effect.fail(endedOr(handle, cutSpent))
          }
          const answer = frame.value
          // The marker came before the cut's frame, on the other pipe: a moment is enough for it.
          yield* Deferred.await(running.outputDone).pipe(Effect.timeoutOption(graceMs), Effect.ignore)
          if (!spared) yield* retire(handle, running.session, "cut", RETIRED, running.decidedAt)
          const cut: Cut = { reason, detached, interrupted, finished, started, calls, maps: answer.maps, sleeps: answer.sleeps, ...Option.match(Option.filter(running.stands, () => running.full), { onNone: () => ({}), onSome: (at) => ({ full: { ...at, ...Option.match(waitedOnCall, { onNone: () => ({}), onSome: (call) => ({ call }) }) } }) }), spared }
          return {
            ok: answer.ok,
            display: answer.display,
            truncated: answer.truncated,
            bindings: answer.bindings,
            attached: answer.attached,
            output: running.output.read(),
            cut,
            snapshot: answer.snapshot,
          } satisfies CellResult
        })

      /**
       * The turn that waits on the open cell was interrupted: that cell ends alone when others run on in its worker, its
       * calls stopped. On Bun it is heard at the cell's next mark; one that computes past the grace ends the worker, and
       * the others are told (`leaveOf`). A cell whose turn just ended runs on: its row is open, and its end is told.
       */
      const interrupted = (handle: Handle, running: Running) =>
        Effect.gen(function* () {
          if (running.continuing) return
          running.decided = true
          yield* interruptWaited(running)
          if (!handle.outlives || handle.continuations.size === 0) return yield* kill(handle, ABORTED)
          const asked = yield* Clock.currentTimeMillis
          const id = nextId(handle)
          const stood = Deferred.makeUnsafe<Response, WorkerLost>()
          handle.waiting.set(`${id}/cut`, stood)
          const calls = running.calls.map((record) => ({ call: record.call, state: journalOf(record, false), ...handleField(record) }))
          const heard = yield* Effect.exit(request(handle, { type: "cut", spare: true, id, reason: "waiting", calls }).pipe(Effect.timeoutOption(graceMs)))
          if (!Exit.isSuccess(heard) || Option.isNone(heard.value)) return yield* retire(handle, running.session, "cut-unheard", ABORTED, asked)
          // Its turn's end was asked for just before: the worker may run it on, and no one is to be told of it.
          if (running.outliving) yield* send(handle, { type: "stop", id: running.id })
          // The worker stores the bindings after it answered: the next cell waits for that, as for a late snapshot.
          handle.saving = Option.some(stood)
        })

      // ── the line written ahead ──

      /** Where the cell stands, on its row. True when nothing keeps a row for it. */
      const writeRow = (running: Running, at: Standing) =>
        Option.match(Option.flatMap(Option.fromUndefinedOr(running.cell.continuation), (hook) => Option.fromUndefinedOr(hook.line)), {
          onNone: () => Effect.succeed(true),
          onSome: (write) => write(continuationIdOf(running), at),
        })
      /** Its row as it stands in its turn: read then, so it never takes back a line written meanwhile. */
      const writeStanding = (running: Running) =>
        running.rowWrites.withPermit(
          Effect.suspend(() => Effect.forEach(Option.toArray(Option.filter(standingOf(running), () => running.outliving)), (at) => writeRow(running, at), { discard: true })),
        )

      /**
       * A cell that runs on is to start line `at`: its row says so first, so a killed server leaves no row that calls a line
       * unrun when it ran. A line that is not stored does not run: the cell was stopped, or it is stopped here and told.
       */
      const lineAhead = (handle: Handle, running: Running, at: { readonly line: number; readonly lines: number }) =>
        Effect.gen(function* () {
          if (running.cancelled) return
          const written = yield* running.rowWrites.withPermit(
            Effect.suspend(() => writeRow(running, { ...at, ...unsavedOf(running) })).pipe(
              Effect.tap((stored) =>
                Effect.sync(() => {
                  if (!stored || running.cancelled || Option.isSome(handle.ended)) return
                  running.stands = Option.some(at)
                  running.lineFrom = running.calls.length
                }),
              ),
            ),
          )
          if (running.cancelled || Option.isSome(handle.ended)) return
          if (written) {
            moves(running)
            return yield* send(handle, { type: "go", id: running.id, line: at.line })
          }
          running.unwritten = Option.some(lostAnswerOf(running.calls.slice(running.lineFrom).flatMap(({ name, exit }) => Option.toArray(Option.map(exit, (known) => ({ name, exit: known }))))))
          yield* cancelled(running)
        })

      const receive = (handle: Handle, frame: Response): Effect.Effect<void> =>
        Effect.suspend(() => {
          if (frame.type === "ready")
            return Effect.sync(() => {
              handle.outlives = frame.outlives === true
              handle.parks = frame.parks === true
              take(handle, "ready", frame)
            })
          if (frame.type === "line" && frame.ahead === true)
            return Effect.forEach(Option.toArray(madeBy(handle, Option.some(frame.id))), (running) => {
              // From before the line runs: what it is to set is not saved whenever it stops.
              running.unsaved = frame.unsaved ?? []
              return fork(lineAhead(handle, running, { line: frame.line, lines: frame.lines }))
            }, { discard: true })
          if (frame.type === "line")
            return Effect.sync(() => {
              for (const running of Option.toArray(madeBy(handle, Option.some(frame.id)))) {
                running.stands = Option.some({ line: frame.line, lines: frame.lines })
                running.unsaved = frame.unsaved ?? []
              }
            })
          if (frame.type === "moved") return Effect.sync(() => {
              for (const running of Option.toArray(madeBy(handle, Option.some(frame.id)))) moves(running)
            })
          if (frame.type === "call") return Effect.void
          if (frame.type === "evaluated")
            return Effect.gen(function* () {
              const found = Option.filter(handle.running, (running) => running.id === frame.id && !running.decided)
              if (Option.isNone(found)) return
              const running = found.value
              running.decided = true
              yield* stopWaiting(running)
              // It runs on past this answer: its calls are served, its compute counted while none runs.
              if (frame.continues === true) {
                // Opened before the cell answers, so the handle its answer names is the registry's when its end is told.
                let recorded = true
                for (const hook of Option.toArray(Option.fromUndefinedOr(running.cell.continuation))) {
                  const stands = Option.map(Option.filter(standingOf(running), () => running.outliving), (stood) => ({
                    at: Effect.sync(() => Option.getOrElse(standingOf(running), () => stood)),
                    last: Effect.suspend(() => Option.match(newestCall(running), { onNone: () => Effect.succeed(Option.none<string>()), onSome: (record) => record.last })),
                  }))
                  // A cell runs since its first line; work past a top level since that ended.
                  const since = yield* Option.match(stands, { onNone: () => Clock.currentTimeMillis, onSome: () => Effect.succeed(running.startedAt) })
                  recorded = yield* hook.opened(continuationIdOf(running), since, cancelled(running), stands, Effect.sync(() => endOf(running, "lost", "", Option.none())), Effect.asVoid(cancelled(running, true)))
                }
                running.continuing = true
                // The rest of its one limit, never a fresh one.
                yield* pause(handle)
                running.computeLeft = Math.max(0, handle.left)
                running.lineFrom = Option.getOrElse(Arr.findFirstIndex(running.calls, (record) => record.state === "running"), () => running.calls.length)
                running.since = running.calls.filter((record) => record.state === "running")
                handle.continuations.set(running.id, running)
                yield* runCompute(handle, running)
                // Its end could tell no one, so it runs no further, nor do its calls.
                if (!recorded && running.outliving) {
                  running.unkept = standingOf(running)
                  yield* cancelled(running)
                }
                for (const early of Option.toArray(running.endedEarly)) yield* ended(handle, early)
              }
              const { ok, display, truncated, bindings, attached } = frame
              Deferred.doneUnsafe(running.ended, Effect.succeed(Ending.cases.evaluated.make({ evaluation: { ok, display, truncated, bindings, attached } })))
            })
          // A cut is answered twice under one id: `cutting`, then the cell as it stood.
          if (frame.type === "cut") return Effect.sync(() => take(handle, `${frame.id}/cut`, frame))
          if (frame.type === "snapshot")
            return Effect.sync(() => {
              for (const running of handle.continuations.values()) for (const names of Option.toArray(Option.fromUndefinedOr(frame.unsaved?.[running.id]))) {
                running.unlanded = [...running.unlanded, ...running.unsaved]
                running.unsaved = names
              }
              take(handle, frame.id, frame)
            })
          // A continuation ended: its session is woken once, by the handle its cell's answer named.
          if (frame.type === "continued") return ended(handle, frame)
          if (frame.type === "resumed") return resumedOn(handle, frame.id)
          if (frame.type === "rejoin") return rejoined(handle, frame)
          // A cell rests on its timers, or runs again: its compute clock stands still while it rests.
          if (frame.type === "resting")
            return Effect.gen(function* () {
              for (const running of Option.toArray(madeBy(handle, Option.some(frame.id)))) {
                if (!running.continuing) {
                  yield* restsOpen(handle, running, frame.resting)
                  continue
                }
                running.resting = frame.resting
                if (frame.resting) yield* pauseCompute(running)
                else yield* runCompute(handle, running)
              }
            })
          return Effect.sync(() => take(handle, frame.id, frame))
        })

      const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Response))

      const readFrames = (handle: Handle, fd: number) =>
        Effect.gen(function* () {
          const reader = makeFrameReader()
          yield* Stream.fromReadableStream({ evaluate: () => Bun.file(fd).stream(), onError: messageOf }).pipe(
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                const read = reader.push(chunk)
                // A chunk's calls are registered before any of them runs: a sibling that answers at once sees the rest in flight.
                const launches: Array<Effect.Effect<void>> = []
                const clocks: Array<Effect.Effect<void>> = []
                for (const text of read.frames) {
                  handle.crossed += Buffer.byteLength(text)
                  const frame = yield* decodeFrame(text).pipe(Effect.mapError((error) => error.message))
                  if (frame.type === "snapshot") handle.snapshotBytes = text.length
                  if (frame.type !== "call") yield* Effect.andThen(startedFirst(launches, clocks), receive(handle, frame))
                  else
                    for (const running of Option.toArray(madeBy(handle, Option.fromUndefinedOr(frame.cell))))
                      for (const record of Option.toArray(yield* register(handle, running, frame, clocks))) launches.push(launch(handle, running, record))
                }
                // Started before the next chunk's frames too: an answer in the next chunk finds them started.
                yield* startedFirst(launches, clocks)
                if (read.error !== undefined) return yield* Effect.fail(read.error)
              }),
            ),
          )
        }).pipe(Effect.catch((message) => kill(handle, `The kernel worker sent a bad frame: ${message}`)))

      const readOutput = (handle: Handle) =>
        Effect.gen(function* () {
          const scanner = makeOutputScanner(() => Option.getOrUndefined(Option.map(handle.running, (running) => running.token)))
          const decoder = new TextDecoder()
          yield* Stream.fromReadableStream({ evaluate: () => handle.process.stdout, onError: messageOf }).pipe(
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                for (const segment of scanner.push(decoder.decode(chunk, { stream: true }))) {
                  // Output no cell claims (a timer's late write) is kept only as a dying worker's last words.
                  const claimed = Option.filter(handle.running, (running) => !running.outputEnded)
                  if (Option.isNone(claimed)) handle.diagnostics.append(segment.text)
                  else claimed.value.output.append(segment.text)
                  for (const running of Option.toArray(handle.running)) {
                    if (segment.marker !== running.token) continue
                    running.outputEnded = true
                    Deferred.doneUnsafe(running.outputDone, Effect.void)
                  }
                }
              }),
            ),
          )
        }).pipe(Effect.ignore)

      const spawn = (directory: string, placed: Option.Option<Placed>) =>
        Effect.try({
          try: () =>
            Bun.spawn(
              Option.match(placed, {
                // One pipe for stdout and stderr, so the cell's output arrives in write order.
                onNone: () => ["/bin/sh", "-c", 'exec "$@" 2>&1', "opencode-kernel", config.runtime ?? process.execPath, "--config=/dev/null", "--no-env-file", config.program ?? WORKER],
                // A placed worker's channel: its stdin the request pipe, its stderr the response pipe (place.ts).
                onSome: (away) => ["/bin/sh", "-c", HOME_SIDE, "opencode-kernel", ...away.argv],
              }),
              {
                cwd: directory,
                // A compiled OpenCode binary is Bun inside; this makes it act as `bun`.
                // The host's BUN_OPTIONS stay with the host: a dev host runs with `--conditions=browser`,
                // which would resolve the worker's oxc-parser to its WASM build.
                env: { ...process.env, BUN_OPTIONS: undefined, BUN_BE_BUN: "1" },
                stdio: ["ignore", "pipe", "ignore", "pipe", "pipe"],
                // Its own process group, so a kill takes the processes a cell started.
                detached: true,
              },
            ),
          catch: lost,
        })

      const open = (session: KernelSessionId, directory: string) =>
        Effect.gen(function* () {
          const placed = yield* Option.match(Option.fromUndefinedOr(config.place), {
            onNone: () => Effect.succeed(Option.none<Placed>()),
            onSome: (place) => place(session, programName(config.program ?? WORKER)),
          })
          const child = yield* spawn(directory, placed)
          const responses = child.stdio[RESPONSE_FD]
          const requests = child.stdio[REQUEST_FD]
          if (typeof responses !== "number" || typeof requests !== "number") {
            killGroup(child)
            return yield* new WorkerLost({ message: "The kernel worker has no protocol pipes" })
          }
          const writer = yield* Effect.try({ try: () => Bun.file(requests).writer(), catch: lost }).pipe(
            Effect.tapError(() => Effect.sync(() => killGroup(child))),
          )
          const continuations = new Map<string, Running>()
          const handle: Handle = {
            process: child,
            writer,
            scope: yield* Scope.fork(root),
            waiting: new Map(),
            diagnostics: makeBoundedOutput({ limit: 4096, headLimit: 1024 }),
            running: Option.none(),
            outlives: false,
            parks: false,
            filed: false,
            reader: Option.none(),
            killed: Option.none(),
            stopped: false,
            planned: false,
            continuations,
            leave: Effect.suspend(() => leaveOf(session, handle)),
            sequence: 0,
            ended: Option.none(),
            left: 0,
            startedAt: 0,
            timer: Option.none(),
            spent: Effect.void,
            waitedMs: 0,
            saving: Option.none(),
            snapshotBytes: 0,
            crossed: 0,
            keptDir: Option.match(placed, { onNone: () => Option.fromUndefinedOr(config.keptDir), onSome: (away) => Option.fromUndefinedOr(away.keptDir) }),
          }
          yield* Scope.addFinalizer(handle.scope, Effect.sync(() => {
              if (Option.isNone(handle.ended)) killGroup(child)
            }))
          const ready = Deferred.makeUnsafe<Response, WorkerLost>()
          handle.waiting.set("ready", ready)
          handle.reader = Option.some(yield* readFrames(handle, responses).pipe(Effect.forkIn(handle.scope)))
          yield* readOutput(handle).pipe(Effect.forkIn(handle.scope))
          yield* Effect.promise(() => child.exited).pipe(
            // What the worker said before it died is heard first: a cell that moved is not resumed from where it stood before.
            Effect.tap(() => heardOut(handle)),
            Effect.flatMap((code) => end(handle, `The kernel worker exited (${child.signalCode ?? `code ${code}`})`)),
            Effect.forkIn(handle.scope),
          )
          return { handle, ready }
        })

      const live = (session: KernelSessionId) =>
        Effect.suspend(() => {
          const handle = handles.get(session)
          if (handle === undefined) return Effect.fail(new WorkerLost({ message: STOPPED, stopped: true }))
          if (Option.isSome(handle.ended)) return Effect.fail(handle.ended.value)
          return Effect.succeed(handle)
        })

      const stop = Effect.fn("Workers.stop")(function* (session: KernelSessionId) {
        const handle = handles.get(session)
        if (handle === undefined) return
        handle.stopped = Option.isNone(handle.ended)
        yield* savedLast(handle, session)
        handles.delete(session)
        yield* kill(handle, STOPPED)
      })

      /**
       * Before a planned stop of a worker whose cells run on: a last save, stored in the session's own file, after which
       * they run no further there. Each stands where it has it, whatever its calls answered meanwhile, and the next
       * worker resumes it (`leaveOf`). One that cannot be saved is as after a crash.
       */
      const savedLast = (handle: Handle, session: KernelSessionId) =>
        Effect.gen(function* () {
          const going = [...handle.continuations.values()].filter((running) => !running.cancelled)
          if (!handle.parks || !handle.filed || going.length === 0 || Option.isSome(handle.running) || Option.isSome(handle.ended)) return
          const frame = yield* request(handle, { type: "snapshot", id: nextId(handle), final: true }).pipe(Effect.timeoutOption(waitMs), Effect.orElseSucceed(() => Option.none<Response>()))
          for (const saved of Option.toArray(frame)) {
            if (saved.type !== "snapshot" || Predicate.isUndefined(saved.kept)) return
            carry(session, saved)
            handle.planned = true
            for (const running of handle.continuations.values()) running.moved = false
          }
        })

      const start = Effect.fn("Workers.start")(function* (session: KernelSessionId, directory: string) {
        yield* stop(session)
        const { handle, ready } = yield* open(session, directory)
        handles.set(session, handle)
        yield* Deferred.await(ready).pipe(
          Effect.timeoutOrElse({
            duration: READY_MS,
            orElse: () => kill(handle, "The kernel worker did not start in time").pipe(Effect.andThen(Deferred.await(ready))),
          }),
        )
      })

      const evaluate = Effect.fn("Workers.evaluate")(function* (session: KernelSessionId, cell: Cell) {
        const handle = yield* live(session)
        if (Option.isSome(handle.running)) return yield* new WorkerLost({ message: "A cell is already running in this kernel" })
        for (const running of handle.continuations.values()) running.revived = false
        yield* finishSaving(handle, session, Math.min(waitMs, Option.getOrElse(Option.fromUndefinedOr(cell.waitMs), () => waitMs)))
        // Unique past this worker: a resumed continuation keeps its cell's id under the next one.
        const running = freshRunning((token) => `c${nextId(handle)}-${token.slice(0, 8)}`, session, cell)
        handle.running = Option.some(running)
        running.startedAt = yield* Clock.currentTimeMillis
        // The restore or late snapshot before it was waiting, its own: the cell's wait has that much less left.
        running.waitLeft = Math.max(0, running.waitLeft - handle.waitedMs)
        handle.waitedMs = 0
        // An automation's cell has no session to wake: its compute is killed past the limit, as before the cut.
        const spent = Effect.suspend(() => {
          if (cell.automation === true)
            return Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => logCompute(running, config.timeoutMs, now)),
              Effect.andThen(retire(handle, session, "compute", computeSpent, running.startedAt)),
            )
          return decide(handle, running, computeCut)
        })
        return yield* bounded(
          handle,
          Effect.gen(function* () {
            yield* send(handle, {
              type: "evaluate",
              id: running.id,
              token: running.token,
              source: cell.source,
              tools: cell.tools,
              withheld: Option.getOrElse(Option.fromUndefinedOr(cell.withheld), (): ReadonlyArray<Withheld> => []),
              ...Option.match(Option.fromUndefinedOr(cell.cut), { onNone: () => ({}), onSome: (cut) => ({ cut }) }),
            })
            const ending = yield* Deferred.await(running.ended)
            if (ending._tag === "cut") return yield* cutCell(handle, running, ending.reason)
            // A cell ends once its result frame and its output marker are both in: they come on separate pipes.
            yield* Deferred.await(running.outputDone)
            return { ...ending.evaluation, output: running.output.read(), ...keptOf(running), ...runsOnOf(running) } satisfies CellResult
          }),
          spent,
        ).pipe(
          Effect.onInterrupt(() => Effect.flatMap(fork(interrupted(handle, running)), Fiber.await)),
          Effect.ensuring(
            Effect.suspend(() => {
              handle.running = Option.none()
              if (!running.continuing) release(session, running.id)
              return stopWaiting(running)
            }),
          ),
        )
      })

      /** The continuations a snapshot frame carries, kept for the next stop. */
      const carry = (session: KernelSessionId, frame: Response) => {
        if (frame.type !== "snapshot") return
        carried.set(session, new Set(frame.continuations ?? []))
        const said = frame.said ?? {}
        for (const handle of Option.toArray(Option.fromUndefinedOr(handles.get(session)))) for (const running of handle.continuations.values()) running.said = said[running.id] ?? ""
      }

      /**
       * A snapshot that took past its wait is finished before the next cell, which waits for it (its wait pays): past
       * that cell's wait too, the worker is killed, and the next call restores the bindings stored before.
       */
      const finishSaving = (handle: Handle, session: KernelSessionId, within: number) =>
        Effect.gen(function* () {
          if (Option.isNone(handle.saving)) return
          const saving = handle.saving.value
          handle.saving = Option.none()
          const began = yield* Clock.currentTimeMillis
          const done = yield* Deferred.await(saving).pipe(Effect.timeoutOption(within))
          if (Option.isNone(done)) {
            const spent = savingSpent(within)
            yield* retire(handle, session, "snapshot", spent, began)
            return yield* Effect.fail(endedOr(handle, spent))
          }
          carry(session, done.value)
          handle.waitedMs += (yield* Clock.currentTimeMillis) - began
        })

      const snapshot = Effect.fn("Workers.snapshot")(function* (session: KernelSessionId, cellWaitMs?: number, final?: boolean) {
        const handle = yield* live(session)
        // Waited on as a call is: within the waiting budget, never the compute limit. Past it the worker lives on.
        const within = Math.min(waitMs, cellWaitMs ?? waitMs)
        const id = nextId(handle)
        const reply = Deferred.makeUnsafe<Response, WorkerLost>()
        handle.waiting.set(id, reply)
        for (const running of handle.continuations.values()) running.moved = false
        yield* send(handle, { type: "snapshot", id, ...Option.match(Option.liftPredicate(final, (asked) => asked === true), { onNone: () => ({}), onSome: () => ({ final: true }) }) })
        const answered = yield* Deferred.await(reply).pipe(Effect.tap(() => config.snapshotDelay ?? Effect.void), Effect.timeoutOption(within))
        if (Option.isNone(answered)) {
          handle.saving = Option.some(reply)
          return yield* new SnapshotLate({ withinMs: within })
        }
        const frame = answered.value
        if (frame.type !== "snapshot") return yield* new WorkerLost({ message: `Expected a snapshot, got ${frame.type}` })
        // A late one before it answered first: it is no newer than this.
        handle.saving = Option.none()
        carry(session, frame)
        const crossed = handle.crossed
        handle.crossed = 0
        const landed = Effect.forEach(
          [...handle.continuations.values()].filter((running) => running.unlanded.length > 0),
          (running) => {
            running.unlanded = []
            // Its row too, for the server that finds it after a kill; nothing waits on this write.
            return fork(writeStanding(running))
          },
          { discard: true },
        )
        return { bindings: frame.bindings, omitted: frame.omitted, bytes: handle.snapshotBytes, crossed, landed, ...Option.match(Option.fromUndefinedOr(frame.kept), { onNone: () => ({}), onSome: (kept) => ({ kept }) }) }
      })

      const restore = (session: KernelSessionId, bindings: ReadonlyArray<SnapshotBinding>, cellWaitMs?: number) =>
        restoring(session, bindings, Option.none(), cellWaitMs).pipe(Effect.map((frame) => frame.names))

      const reopen = Effect.fn("Workers.reopen")(function* (session: KernelSessionId, cellWaitMs?: number) {
        // A placed worker keeps its file where it runs: its place's directory, never this host's.
        const handle = yield* live(session)
        if (Option.isNone(handle.keptDir)) return Option.none<Reopened>()
        const frame = yield* restoring(session, [], Option.some(keptFile(handle.keptDir.value, session)), cellWaitMs)
        handle.filed = true
        return Option.map(Option.fromUndefinedOr(frame.kept), (kept): Reopened => ({ kept, restored: frame.names }))
      })

      /**
       * Asks the worker to restore `bindings`, after what its own file holds when `store` names it. A parked continuation
       * the restore did not resume is lost, once a snapshot was restored: an empty file leaves them for the store's.
       */
      const restoring = Effect.fnUntraced(function* (session: KernelSessionId, bindings: ReadonlyArray<SnapshotBinding>, store: Option.Option<string>, cellWaitMs?: number) {
        const handle = yield* live(session)
        // Waited on as a call is: within the waiting budget, never the compute limit, and the next cell's wait pays for it.
        const within = Math.min(waitMs, cellWaitMs ?? waitMs)
        const began = yield* Clock.currentTimeMillis
        const ended = Option.getOrElse(Option.fromUndefinedOr(told.get(session)), (): ReadonlyArray<string> => [])
        // Only the continuations parked here are served; any other the snapshot carries ran under an earlier host.
        const waiting = Option.getOrElse(Option.fromUndefinedOr(parked.get(session)), () => new Map<string, Running>())
        const keep = [...waiting.keys()]
        const sources = Option.match(Option.liftPredicate(waiting, (each) => each.size > 0), { onNone: () => ({}), onSome: (each) => ({ sources: Object.fromEntries([...each].map(([id, running]) => [id, running.cell.source] as const)) }) })
        const file = Option.match(store, { onNone: () => ({}), onSome: (path) => ({ store: path }) })
        const asked = yield* Effect.andThen(config.beforeRestore ?? Effect.void, request(handle, { type: "restore", id: nextId(handle), bindings, ...file, ended, keep, ...sources })).pipe(Effect.timeoutOption(within))
        if (Option.isNone(asked)) {
          const spent = restoreSpent(Option.match(store, { onSome: () => "its stored bindings", onNone: () => `${bindings.length} stored bindings` }), within)
          yield* retire(handle, session, "restore", spent, began)
          return yield* Effect.fail(endedOr(handle, spent))
        }
        const frame = asked.value
        const spentMs = (yield* Clock.currentTimeMillis) - began
        if (frame.type !== "restored") return yield* new WorkerLost({ message: `Expected a restore, got ${frame.type}` })
        // A file that held nothing restored nothing: its opening is not charged to the next cell's wait, as no restore was.
        if (Option.isSome(store) && Option.isNone(Option.fromUndefinedOr(frame.kept))) return frame
        handle.waitedMs += spentMs
        // A parked continuation the restore did not resume (its `resumed` came first) is lost, by name.
        for (const running of Option.getOrElse(Option.fromUndefinedOr(parked.get(session)), () => new Map<string, Running>()).values()) yield* over(running, "lost", "")
        parked.delete(session)
        return frame
      })

      const alive = (session: KernelSessionId) =>
        Effect.sync(() => {
          const handle = handles.get(session)
          return handle !== undefined && Option.isNone(handle.ended)
        })

      return Workers.of({ alive, start, evaluate, snapshot, restore, reopen, stop })
    }),
  )
