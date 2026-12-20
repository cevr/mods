// The agy workers: each is a child session the host's subagent tool made on the
// external agent "agy", and each of its turns runs here. A turn is held (the
// host's routing hold) while the Sabbath, its logins or the pool's width for
// them hold it, and it runs on the login it is placed on (admission.ts), over ACP in
// the child's folder, with the code cell bound to its child session as its one
// tool. Its agy conversation is kept for the child's next turn; a release (the
// child stopped, removed or archived) ends its agy process group. Each turn's tokens and
// model go to the usage record, with the login it ran on (the pool keeps them
// as that login's spends and learns from them what a start is worth). A turn that finds the quota used up holds the
// worker until the reset, then it goes on. A login whose home turns out to
// have no sign-in is held for one, and the worker is placed again.
//
// How many start is the pool's answer alone (PoolQuota `widths`): a start reads
// no usage of its own. For the report's rows and the panel's accounts only,
// each login's `/usage` is read at most every READ_EVERY_MS (one that needs a
// sign-in also at once after a sign-in made with bun cmd/pool/signin.ts, whose
// mark is looked at every SIGN_IN_TICK_MS), and once more at once after a turn used up
// its quota. A reading is kept in memory, and the
// pool's report and panel answer from it without waiting.
import { Array as Arr, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, FiberSet, Layer, Match, Option, Ref, Schema, Scope, Semaphore } from "effect"
import { currentPlace, type Place } from "@dotfiles/decider/sabbath"
import { admit, Admission, holdUntil, type PoolWidth, QUOTA_RECHECK_MS, type Quote, quoteOf, type Seat } from "./admission.ts"
import { type Account, accountsOf, type Login, pacedGroup, READ_EVERY_MS, reportLines, type Window } from "./logins.ts"
import { AgentExited, AgentFailed, AgyCli, type SharedReading, UsageShare, type NeedsSignIn, Agents, Cells, type Conversation, LoginHomes, type ModelsRead, PoolLaw, PoolQuota, RESTART_NOTICE, Sessions, SessionFailed, type SessionMessage, type TurnEnd, UsageLog, UsageRead } from "./service.ts"
import * as Transcript from "./transcript.ts"
import { planRefusal } from "@dotfiles/decider/agy-models"
import type { Said } from "./acp.ts"

/** The ids a models read listed: none when it listed none or could not list (a sign-in it needs says so elsewhere). */
const listedOf = (read: ModelsRead): ReadonlyArray<string> => {
  if (read._tag !== "Listed") return []
  return read.models
}
import type { ToolCall, ToolHandle, Transcript as Written } from "./transcript.ts"
import { type StepModel, stepModelOf, type StepUsage, stepUsageOf } from "./step.ts"
import type { Call, Reply } from "./spool.ts"
import { Outcome, outcomeOf, type Tokens, tokensOf } from "./turn.ts"
import { reportLine, type Turn } from "./usage.ts"

/** The words a worker that ran out of quota is prompted with once it is back. */
export const GO_ON = "Your quota is back. Go on with your task where you stopped."

/** A worker's state. */
export const State = Schema.Literals(["latched", "running", "held", "completed", "error", "cancelled"])
export type State = typeof State.Type

/** agy's restarts after it ended mid-turn with no progress, one wait each; one more end with none ends the turn. */
export const RESTART_BACKOFF: ReadonlyArray<number> = [5_000, 30_000, 120_000]

/**
 * The most times one task runs on agy, whatever progress each run made: two of the runs RESTART_BACKOFF allows in a
 * row without progress. A long task survives occasional deaths; one whose agy keeps dying after some work fails once.
 */
export const AGY_RUNS_PER_TASK = 2 * (RESTART_BACKOFF.length + 1)

/** The prompt that follows a restart of agy mid-turn. */
export const CUT_OFF = "Your previous attempt at this turn was cut off (agy stopped and was started again); the lane may hold partial work from it. Look at what is there and carry on."

/**
 * The harness's own reports to a session, which are not a task: a background result (a shell's, an image's, a
 * subagent's: `<background-result …>…</background-result>`) and the wakes' settled-handles letter. Each arrives as a
 * synthetic message that resumes the session, so it starts (or continues) a turn of whoever runs it.
 */
const BACKGROUND_RESULT = /<background-result\b[^>]*>[\s\S]*?<\/background-result>/g

/** The handle registry's letter (mods/wake/handle.ts `HANDLES_LETTER`, kept in step by hand: this domain imports no other mod): its first line, with its counts and what still runs at the cap, then each line it names. */
const HANDLES_LETTER = /^\d+ handles? settled(?:: [^.\n]*)?(?:; \d+ still running after [^.\n]*)?\. Read each with `await tools\.handles\.get\(id\)`\.(?:\n(?:- |… and )[^\n]*)*/gm

/** Whether a turn's prompt carries no task, only the harness's notices of work already done. */
export const noticesOnly = (prompt: string): boolean =>
  prompt.replace(BACKGROUND_RESULT, "").replace(HANDLES_LETTER, "").trim() === ""

/** The words a message carries: a user's task, a notice, or the reply an assistant wrote. */
const wordsOf = (message: SessionMessage): string => Option.getOrElse(Option.fromUndefinedOr(message.text), () => "")

/** A message that is one of the harness's notices of the worker's own background work ending (never the restart notice). */
const isNotice = (message: SessionMessage): boolean =>
  message.type !== "assistant" && message.notice !== RESTART_NOTICE && wordsOf(message).trim() !== "" && noticesOnly(wordsOf(message))

/**
 * What a session's own messages say its turn is: the task to run on agy, the results to give it, or the reply a period
 * of nothing new answers with. `at` is the task's place among the session's messages: its runs on agy are counted
 * together (AGY_RUNS_PER_TASK), the runs that give it results included.
 */
export const Decision = Schema.TaggedUnion({
  /** The latest task, which no reply follows: the turn a restart cut (or a notice woke) must run it on agy. */
  Run: { task: Schema.String, at: Schema.Number },
  /**
   * The results of the worker's background work that arrived after its latest reply and that agy has not been given: the
   * turn runs on agy with them as its prompt (as a regular session is woken with them), and agy's new reply answers.
   */
  React: { task: Schema.String, at: Schema.Number, reply: Schema.String, notice: Schema.String },
  /** Nothing new since the latest task's reply: the turn answers with that reply (none: no task at all, or a cancel). */
  Answer: { text: Schema.Option(Schema.String) },
})
export type Decision = typeof Decision.Type

/**
 * The session's decision, read from its own messages. Its latest task (the last user message that is not one of the
 * harness's notices) governs:
 * - a reply after it (an assistant message with words whose step ended with a finish other than the host's "error") is
 *   its answer. The period after the latest such reply holds only the host's notices. When one of them is a result of the
 *   worker's own background work (a shell's, an image's, a subagent's end, the settled-handles letter), agy has not been
 *   given it (each reply follows what it was given), so the turn runs on agy with those results, as a regular session is
 *   woken with them: a worker that ended its turn to wait on a build goes on with the build's result. They run while
 *   nothing settled after them or a restart notice follows the last step that settled (a restart cut their run, which
 *   ran it once and never ended); a step that settled with no answer and no restart after it (a cancel, a failure) was
 *   their end, and nothing is written. A period with no such result (a restart's notice, a wake with nothing new, a
 *   result already given and answered) answers with that reply;
 * - with no such reply, the task runs on agy while nothing after it settled (the turn that runs it, or a step a restart
 *   left unfinished, which the host continues as itself), or when the host's restart notice (RESTART_NOTICE) follows the
 *   last step that settled after it: a restart cut that step (settled as interrupted, finish "error"), before agy wrote
 *   anything or after its first words, and those words are no answer;
 * - a step that settled with no answer and no restart after it (a cancel, a failure on agy, an empty reply) is the end
 *   the parent was already given: a later notice writes nothing and starts no agy.
 * Never a reply older than the task. A session with no task at all (a host that resumed it on notices alone) has
 * nothing to run and no reply to give.
 */
export const decideIn = (messages: ReadonlyArray<SessionMessage>): Decision => {
  const at = messages.findLastIndex((message) => message.type === "user" && !noticesOnly(wordsOf(message)))
  const asked = Option.flatMap(Option.liftPredicate(at, (index) => index >= 0), (index) => Option.map(Arr.get(messages, index), wordsOf))
  if (Option.isNone(asked)) return Decision.cases.Answer.make({ text: Option.none() })
  const after = messages.slice(at + 1)
  const finished = (message: SessionMessage) => message.type === "assistant" && Option.isSome(Option.fromUndefinedOr(message.finish))
  // Whether a period's work is still to run: nothing in it settled, or a restart cut the step that settled last.
  const unsettled = (period: ReadonlyArray<SessionMessage>) => {
    const settled = period.findLastIndex(finished)
    return settled < 0 || period.slice(settled + 1).some((message) => message.notice === RESTART_NOTICE)
  }
  const replied = after.findLastIndex((message) => finished(message) && wordsOf(message).trim() !== "" && message.finish !== "error")
  if (replied < 0) {
    if (unsettled(after)) return Decision.cases.Run.make({ task: asked.value, at })
    return Decision.cases.Answer.make({ text: Option.none() })
  }
  const reply = Option.getOrElse(Option.map(Arr.get(after, replied), wordsOf), () => "")
  const period = after.slice(replied + 1)
  const results = period.flatMap((message) => Option.toArray(Option.map(Option.liftPredicate(message, isNotice), wordsOf)))
  if (results.length === 0) return Decision.cases.Answer.make({ text: Option.some(reply) })
  if (unsettled(period)) return Decision.cases.React.make({ task: asked.value, at, reply, notice: results.join("\n\n") })
  return Decision.cases.Answer.make({ text: Option.none() })
}

interface Worker {
  readonly state: State
  readonly model: string
  readonly note: string
  readonly conversation: Option.Option<string>
  /** The login it runs on, once placed. */
  readonly login: Option.Option<string>
  /** Its child session's folder, where agy runs. */
  readonly directory: string
  /** How its last turn ended, in its own words: what a later turn of only the harness's notices answers with, so the
   * session's report keeps the result the worker gave. */
  readonly result: string
}

/** A child's agy conversation, kept from one turn to the next, with the scope that holds its process group. */
/** What agy is asked in a turn: `text` on the worker's own conversation, `fresh` on a new one, which has lost what came before. */
interface Prompt {
  readonly text: string
  readonly fresh: string
}

/** The results given to a new conversation (the worker's own could not be loaded again): its task and its reply come first. */
export const freshReact = (task: string, reply: string, notice: string) =>
  `${task}\n\nYou answered that task in a conversation that is gone now:\n${reply}\n\nThis result of your background work has arrived since:\n${notice}`

interface Kept {
  readonly conversation: Conversation
  readonly scope: Scope.Closeable
  readonly label: string
}

/** The tokens a turn's prompts used, and their cost in USD when agy reported one. */
export interface Spent {
  readonly tokens: Tokens
  readonly cost: Option.Option<number>
}

/**
 * The step's usage while a prompt runs: what the turn's earlier prompts spent and, for this one, the token figures agy
 * gave, else the tokens in its context now as input (the figure the host's live context reads).
 */
const liveUsage = (was: Spent, said: Extract<Said, { _tag: "Usage" }>): StepUsage => {
  const now = Option.match(said.tokens, {
    onSome: tokensOf,
    onNone: () => ({ ...NOTHING_SPENT.tokens, input: Option.getOrElse(said.used, () => 0) }),
  })
  const tokens = { input: was.tokens.input + now.input, output: was.tokens.output + now.output, cacheRead: was.tokens.cacheRead + now.cacheRead, cacheWrite: was.tokens.cacheWrite + now.cacheWrite, thought: was.tokens.thought + now.thought }
  return stepUsageOf(tokens, was.cost)
}

const NOTHING_SPENT: Spent = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0 }, cost: Option.none() }

/** `was` and a prompt's end added up. */
const spentWith = (was: Spent, end: TurnEnd): Spent => {
  const more = Option.match(end.usage, { onNone: () => NOTHING_SPENT.tokens, onSome: tokensOf })
  return {
    tokens: { input: was.tokens.input + more.input, output: was.tokens.output + more.output, cacheRead: was.tokens.cacheRead + more.cacheRead, cacheWrite: was.tokens.cacheWrite + more.cacheWrite, thought: was.tokens.thought + more.thought },
    cost: Option.match(Option.fromUndefinedOr(end.cost), { onNone: () => was.cost, onSome: (cost) => Option.some(Option.getOrElse(was.cost, () => 0) + cost) }),
  }
}

/** What a turn came to: its outcome and the tokens it used. */
interface Ran {
  readonly outcome: Outcome
  readonly spent: Spent
}

/** How a turn meets a hold and writes its reply: the host's turn's. */
export interface TurnHooks {
  /** Holds the turn until `until` (epoch ms), saying why; called before any text. */
  readonly hold: (reason: string, until: number) => Effect.Effect<void>
  readonly text: (delta: string) => Effect.Effect<void>
  /** Where agy's thinking goes, when the host's turn takes it (the transcript seam). */
  readonly reasoning: Option.Option<(delta: string) => Effect.Effect<void>>
  /** Where agy's tool calls go, when the host's turn takes them (the transcript seam). */
  readonly tool: Option.Option<(call: ToolCall) => Effect.Effect<ToolHandle>>
  /** Where the step's model goes, before its first write, when the host's turn takes it. */
  readonly model: Option.Option<(model: StepModel) => Effect.Effect<void>>
  /** Where the step's usage so far goes, after each prompt, when the host's turn takes it. */
  readonly usage: Option.Option<(usage: StepUsage) => Effect.Effect<void>>
}

/** One turn of the external agent: the child session, the prompt, and the host's channels. */
export interface TurnInput {
  readonly sessionID: string
  readonly prompt: string
  readonly text: (delta: string) => Effect.Effect<void>
  readonly hold: (reason: string, until: number) => Effect.Effect<void>
  /** The turn's thinking channel, on a host with the transcript seam. */
  readonly reasoning?: (delta: string) => Effect.Effect<void>
  /** The turn's tool-call channel, on a host with the transcript seam. */
  readonly tool?: (call: ToolCall) => Effect.Effect<ToolHandle>
  /** The turn's model channel (the step's model), on a host that takes it. */
  readonly stepModel?: (model: StepModel) => Effect.Effect<void>
  /** The turn's usage channel (the step's usage so far), on a host that takes it. */
  readonly stepUsage?: (usage: StepUsage) => Effect.Effect<void>
  /** The agy model the caller chose; the child's last, else agy's default, when none. */
  readonly model: Option.Option<string>
}

/** What is known of a login between reads. */
interface Known {
  readonly signedOut: boolean
  readonly reading: Option.Option<{ readonly at: number; readonly windows: ReadonlyArray<Window> }>
  readonly notRead: Option.Option<string>
  readonly exhaustedUntil: Option.Option<number>
  readonly attempted: Option.Option<number>
  /** Why agy is not set up here, as the last read found. */
  readonly unavailable: Option.Option<string>
  /** When a turn found its home with no sign-in: passed over by a start until a sign-in is made since (its mark). */
  readonly foundSignedOut: Option.Option<number>
  /** The models a turn found this login refuses, each until the refusal is forgotten (`PoolLaw.refusalMs`). */
  readonly refused?: ReadonlyMap<string, number>
}

const UNKNOWN: Known = { signedOut: false, reading: Option.none(), notRead: Option.none(), exhaustedUntil: Option.none(), attempted: Option.none(), unavailable: Option.none(), foundSignedOut: Option.none() }

/** The agy workers. */
export class Workers extends Context.Service<
  Workers,
  {
    /** One turn of a child session the host's subagent tool started on the external agent "agy"; what it used. */
    readonly turn: (input: TurnInput) => Effect.Effect<Spent, { readonly message: string }>
    /**
     * The host's subagent tool asks before it answers a start (or a follow-up) of child `sessionID`: held, with why and
     * until when, or none to run now: the decision on what is known now (no read);
     * the child counts as starting from then, so the next start's answer counts it. Its turn waits out the hold itself.
     */
    readonly admit: (sessionID: string) => Effect.Effect<Option.Option<{ readonly reason: string; readonly until: number }>>
    /**
     * What a start would get now, asked and not taken: `admit`'s decision for a new child, with nothing recorded, no seat
     * taken and no read begun; and the logins' labels, which the asker keeps out of what it says.
     */
    readonly quote: Effect.Effect<{ readonly quote: Quote; readonly labels: ReadonlyArray<string> }>
    /** A model a caller named, checked against the models agy offers; an unknown one is refused with the list. */
    readonly checkModel: (model: Option.Option<string>) => Effect.Effect<void, SessionFailed>
    /**
     * The child session was stopped, removed or archived: its kept agy conversation ends (session/cancel, then its
     * process group); a later turn of the child opens a new one. Nothing for a session with none.
     */
    readonly release: (sessionID: string) => Effect.Effect<void>
    /** Whether this instance runs the worker a call came from: only that instance answers it (the server loads the plugin once per folder). */
    readonly owns: (call: Call) => Effect.Effect<boolean>
    readonly answer: (call: Call) => Effect.Effect<Reply>
    /** The pool report's agy rows: each login's, then the tokens counted. Never waits on a read. */
    readonly lines: Effect.Effect<ReadonlyArray<string>>
    /** The logins as the pool's status accounts, for the /pool panel. Never waits on a read. */
    readonly accounts: Effect.Effect<ReadonlyArray<Account>>
    /** Every turn counted (kept KEEP_MS), each with the login it ran on when known: what the pool keeps as agy spends. */
    readonly turns: Effect.Effect<ReadonlyArray<Turn>>
  }
>()("@dotfiles/opencode-acp-agent/Workers") {}

/** How the workers are configured: the place whose Sabbath holds them, and agy's restarts' waits (RESTART_BACKOFF). */
export interface Config {
  readonly place?: Place
  readonly restartBackoff?: ReadonlyArray<number>
}

export const layer = (config: Config = {}) =>
  // The configured place, through the one accessor; a test may name one.
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const agents = yield* Agents
      const cells = yield* Cells
      const sessions = yield* Sessions
      const pool = yield* PoolQuota
      const law = yield* PoolLaw
      const usage = yield* UsageLog
      const homes = yield* LoginHomes
      const cli = yield* AgyCli
      const share = yield* UsageShare
      const workers = yield* Ref.make(new Map<string, Worker>())
      const known = yield* Ref.make(new Map<string, Known>())
      const backoff = Option.getOrElse(Option.fromUndefinedOr(config.restartBackoff), () => RESTART_BACKOFF)
      const kept = yield* Ref.make(new Map<string, Kept>())
      // Each worker's cells run in its task so far, by code: a run that ran one new since agy last started made progress;
      // the same cell run again after agy died (its last prompt given again) is work already done.
      const cellCalls = yield* Ref.make(new Map<string, ReadonlySet<string>>())
      const cellsOf = (sessionID: string) => Effect.map(Ref.get(cellCalls), (all) => all.get(sessionID)?.size ?? 0)
      const forgetCells = (sessionID: string) => Ref.update(cellCalls, (all) => new Map(Array.from(all).filter(([id]) => id !== sessionID)))
      // Each worker's latest task (its place among the session's messages) and its runs on agy so far, over all the turns
      // that run it: a restart's rerun and the runs that give it results count with its own.
      const taskRuns = yield* Ref.make(new Map<string, { readonly at: number; readonly runs: Ref.Ref<number> }>())
      const runsOf = (sessionID: string, at: number) =>
        Effect.gen(function* () {
          const had = Option.filter(Option.fromUndefinedOr((yield* Ref.get(taskRuns)).get(sessionID)), (one) => one.at === at && at >= 0)
          if (Option.isSome(had)) return had.value.runs
          const runs = yield* Ref.make(0)
          yield* Ref.update(taskRuns, (all) => new Map(all).set(sessionID, { at, runs }))
          return runs
        })
      // The model each child was asked to run on, for its later turns.
      const chosen = yield* Ref.make(new Map<string, string>())
      // The models each login's agy offers, as its last session listed them.
      const offered = yield* Ref.make(new Map<string, ReadonlyArray<string>>())
      // The kept conversations end with the plugin.
      yield* Effect.addFinalizer(() => Effect.flatMap(Ref.get(kept), (map) => Effect.forEach(map.keys(), close, { discard: true })))
      const background = yield* FiberSet.make()
      // One placement at a time, so two starts never both take the last room; one look at which reads to begin at a time.
      const gate = yield* Semaphore.make(1)
      const reading = yield* Semaphore.make(1)
      const answering = yield* Semaphore.make(1)
      // Completed (and replaced) each time a worker ends or a login changes, so a held start looks again.
      const freed = yield* Ref.make(yield* Deferred.make<void>())
      // Each child's turn on now: where its cells end their calls in its transcript.
      const scribes = yield* Ref.make<ReadonlyMap<string, Written>>(new Map())

      const update = (sessionID: string, change: Partial<Worker>) =>
        Ref.update(workers, (map) =>
          Option.match(Option.fromUndefinedOr(map.get(sessionID)), {
            onNone: () => map,
            onSome: (worker) => new Map(map).set(sessionID, { ...worker, ...change }),
          }),
        )

      const know = (label: string, change: (was: Known) => Known) =>
        Ref.update(known, (map) => new Map(map).set(label, change(Option.getOrElse(Option.fromUndefinedOr(map.get(label)), () => UNKNOWN))))

      const wake = Effect.gen(function* () {
        const next = yield* Deferred.make<void>()
        yield* Deferred.done(yield* Ref.getAndSet(freed, next), Exit.void)
      })

      const active = (worker: Worker) => worker.state === "running" || worker.state === "held"

      /** One login's usage read, when it is due (or `force`d): its reading kept, its unread notes renewed, held starts woken. */
      const readOne = (label: string, force: Option.Option<string>) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const was = Option.getOrElse(Option.fromUndefinedOr((yield* Ref.get(known)).get(label)), () => UNKNOWN)
          // At most every READ_EVERY_MS; one that needs a sign-in also at once after a sign-in made since its
          // last read (signin.ts leaves its mark in the login's home, which is looked at, not read with agy).
          const markedAt = yield* Effect.when(cli.signedInAt(homes.home(label)), Effect.succeed(was.signedOut)).pipe(Effect.map(Option.flatten))
          const signedInSince = Option.exists(markedAt, (at) => Option.exists(was.attempted, (tried) => at >= tried))
          const due = Option.contains(force, label) || signedInSince || Option.match(was.attempted, { onNone: () => true, onSome: (at) => now - at >= READ_EVERY_MS })
          if (!due) return
          // Another instance's reading (this server's other load, or another server) taken since: used, no agy
          // runs. A forced read wants a new one; after a sign-in, only one taken since it.
          const since = Math.max(now - READ_EVERY_MS, Option.getOrElse(Option.liftPredicate(Option.getOrElse(markedAt, () => 0), () => signedInSince), () => 0))
          const shared = Option.filter(yield* share.last(label), (one) => !Option.contains(force, label) && one.at > since)
          const taken = yield* Option.match(shared, {
            onSome: (one) => Effect.succeed(Option.some(one)),
            onNone: () =>
              Effect.gen(function* () {
                // One instance reads a login at a time; one that finds it claimed waits for its reading.
                if (!(yield* share.claim(label, now))) return Option.none<SharedReading>()
                // Another instance may have read and published between the look above and this claim (its
                // publish ends its claim): its reading is used and the claim given up, so the login is read once.
                const published = Option.filter(yield* share.last(label), (one) => !Option.contains(force, label) && one.at > since)
                if (Option.isSome(published)) return yield* Effect.as(share.release(label), published)
                yield* know(label, (known) => ({ ...known, attempted: Option.some(now) }))
                const fresh = { read: yield* cli.usage(homes.home(label)), at: yield* Clock.currentTimeMillis }
                yield* share.publish(label, fresh)
                return Option.some(fresh)
              }),
          })
          if (Option.isNone(taken)) return
          const { read, at } = taken.value
          yield* know(label, (known) => ({ ...known, attempted: Option.some(Math.max(at, Option.getOrElse(known.attempted, () => 0))) }))
          yield* know(label, (known) =>
            UsageRead.match(read, {
              Read: ({ windows }) => ({ ...known, signedOut: false, notRead: Option.none(), unavailable: Option.none(), reading: Option.some({ at, windows: windows.filter(pacedGroup) }) }),
              SignedOut: () => ({ ...known, signedOut: true, notRead: Option.some("the login needs a sign-in"), unavailable: Option.none() }),
              NotRead: ({ why }) => ({ ...known, notRead: Option.some(why), unavailable: Option.none() }),
              Unavailable: ({ why }) => ({ ...known, unavailable: Option.some(why) }),
            }),
          )
          yield* wake
        })

      // Each login's read in flight, so a login is read once at a time. Every read runs in the plugin's background set,
      // never on its caller's fiber, so it ends with the plugin's scope whichever path began it: a start's admit, a
      // turn's claim (on a fiber the host's runner owns, which the plugin's scope never interrupts) or a report.
      const inFlight = yield* Ref.make<ReadonlyMap<string, Deferred.Deferred<void>>>(new Map())
      // Said when the plugin's scope begins to close, before its reads are ended: whether a server's ending reached it.
      yield* Effect.addFinalizer(() =>
        Effect.flatMap(Ref.get(inFlight), (reads) => Effect.logInfo(`acp-agent: the plugin's scope closes; usage reads in flight: ${Array.from(reads.keys()).join(", ") || "none"}`)),
      )

      /**
       * Begin the logins' due (or `force`d) reads, each login on its own, in the background; drops logins no longer
       * there. The reads it began or found running, to wait on as the caller needs.
       */
      const begin = (force: Option.Option<string>) =>
        reading.withPermits(1)(
          Effect.gen(function* () {
            const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
            yield* Ref.update(known, (map) => new Map(Array.from(map).filter(([label]) => labels.includes(label))))
            const running = yield* Ref.get(inFlight)
            return yield* Effect.forEach(labels, (label) =>
              Option.match(Option.fromUndefinedOr(running.get(label)), {
                onSome: (ends) => Effect.succeed(ends),
                onNone: () =>
                  Effect.gen(function* () {
                    // Listed before it starts: a read may end before its fork returns.
                    const ends = yield* Deferred.make<void>()
                    yield* Ref.update(inFlight, (map) => new Map(map).set(label, ends))
                    const done = Effect.andThen(
                      Ref.update(inFlight, (map) => new Map(Array.from(map).filter(([one, read]) => one !== label || read !== ends))),
                      Deferred.done(ends, Exit.void),
                    )
                    yield* FiberSet.run(background, Effect.ensuring(readOne(label, force), done))
                    return ends
                  }),
              }),
            )
          }),
        )

      /** Read the logins' usage that is due (or `force`d), every login at once, and wait for every read. */
      const refresh = (force: Option.Option<string>) => Effect.flatMap(begin(force), (reads) => Effect.forEach(reads, Deferred.await, { discard: true }))

      const views = Effect.gen(function* () {
        const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const map = yield* Ref.get(known)
        const all = Array.from((yield* Ref.get(workers)).values()).filter(active)
        return labels.map((label): Login => {
          const kept = Option.getOrElse(Option.fromUndefinedOr(map.get(label)), () => UNKNOWN)
          return { label, signedOut: kept.signedOut, reading: kept.reading, notRead: kept.notRead, exhaustedUntil: kept.exhaustedUntil, unavailable: kept.unavailable, running: all.filter((worker) => Option.contains(worker.login, label)).length }
        })
      })

      /**
       * The logins as a start sees them: each one's workers (running, held, or admitted and not yet running, `except`
       * left out) and what a turn found of it. No read.
       */
      const seats = (except: string) =>
        Effect.gen(function* () {
          const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          const map = yield* Ref.get(known)
          const everyWorker = yield* Ref.get(workers)
          const others = Array.from(everyWorker.entries()).filter(([id, worker]) => id !== except && (active(worker) || worker.state === "latched")).map(([, worker]) => worker)
          const conversations = yield* Ref.get(kept)
          return yield* Effect.forEach(labels, (label) =>
            Effect.gen(function* () {
              const found = Option.getOrElse(Option.fromUndefinedOr(map.get(label)), () => UNKNOWN)
              // Found signed out by a turn, and no sign-in made since (bun cmd/pool/signin.ts leaves its mark in the home: a look, no agy run).
              const mark = yield* Effect.when(cli.signedInAt(homes.home(label)), Effect.succeed(Option.isSome(found.foundSignedOut))).pipe(Effect.map(Option.flatten))
              const signedOut = Option.exists(found.foundSignedOut, (found) => !Option.exists(mark, (at) => at >= found))
              // The children whose conversation is kept on it, as a pooled provider's cache lives on an account: placement spreads them.
              const live = new Set([...conversations].flatMap(([id, one]) => Option.toArray(Option.liftPredicate(id, () => id !== except && one.label === label))))
              for (const [id, worker] of everyWorker) if (id !== except && (active(worker) || worker.state === "latched") && Option.contains(worker.login, label)) live.add(id)
              return {
                label, running: others.filter((worker) => Option.contains(worker.login, label)).length, signedOut, outUntil: found.exhaustedUntil, unavailable: found.unavailable,
                live: live.size, refused: Option.getOrElse(Option.fromUndefinedOr(found.refused), (): ReadonlyMap<string, number> => new Map()),
              } satisfies Seat
            }),
          )
        })

      /** The decision for `sessionID` on what is known now and the pool's widths: no usage read. */
      const decide = (sessionID: string, widths: Effect.Effect<Option.Option<PoolWidth>>, model: Option.Option<string> = Option.none()) =>
        Effect.gen(function* () {
          return admit({
            now: yield* Clock.currentTimeMillis, logins: yield* seats(sessionID), place: config.place ?? currentPlace(), pool: yield* widths, law: law.place,
            ...Option.match(model, { onNone: () => ({}), onSome: (asked) => ({ model: asked }) }),
          })
        })
      const judge = (sessionID: string, model: Option.Option<string> = Option.none()) => decide(sessionID, pool.widths(sessionID), model)

      /**
       * The worker's session note for a decision: one placed while the pool tracks no agy login here says it runs unpaced,
       * where its start is read (its answer and observation), and the server logs it once; any other clears it.
       */
      const noteUntracked = Effect.fn("AcpWorkers.noteUntracked")(function* (sessionID: string, decided: Admission) {
        const line = Admission.match(decided, {
          Admitted: ({ label, untracked }) => Option.map(Option.fromUndefinedOr(untracked), (why) => `agy: ${why}, so it started unpaced on login ${label}`),
          Held: () => Option.none<string>(),
        })
        yield* setNote(sessionID, line)
      })

      /** The session's note set (or cleared), logged once at info when it changed to a line. */
      const setNote = (sessionID: string, note: Option.Option<string>) =>
        Effect.flatMap(sessions.note(sessionID, note), (changed) =>
          Effect.forEach(Option.toArray(Option.filter(note, () => changed)), (line) => Effect.logInfo(`acp-agent: ${sessionID}: ${line}`), { discard: true }),
        )

      /**
       * Wait until the worker is admitted, then take its login and a running slot in one step; the login's label. Each
       * hold goes through `hooks.hold` (an external agent's turn shows it as the step's routing hold), and ends early
       * when a worker ends or a login changes.
       */
      const claim = (sessionID: string, hooks: TurnHooks, model: Option.Option<string> = Option.none()): Effect.Effect<string> =>
        Effect.gen(function* () {
          const waiting = yield* Ref.get(freed)
          const decision = yield* gate.withPermits(1)(
            Effect.tap(judge(sessionID, model), (decided) =>
              Admission.match(decided, {
                Admitted: ({ label, forced }) => update(sessionID, { state: "running", login: Option.some(label), note: `starting agy on ${label}${Option.match(Option.fromUndefinedOr(forced), { onNone: () => "", onSome: (words) => `; ${words}` })}` }),
                Held: (held) => update(sessionID, { state: "latched", login: Option.none(), note: held.reason }),
              }),
            ),
          )
          yield* noteUntracked(sessionID, decision)
          if (decision._tag === "Admitted") return decision.label
          const now = yield* Clock.currentTimeMillis
          const until = holdUntil(decision, now)
          yield* Effect.raceFirst(hooks.hold(decision.reason, until), Deferred.await(waiting))
          return yield* claim(sessionID, hooks, model)
        })

      const count = Effect.fn("AcpWorkers.count")(function* (sessionID: string, label: string, conversation: Conversation, end: TurnEnd) {
        const at = yield* Clock.currentTimeMillis
        yield* Effect.forEach(Option.toArray(end.usage), (said) => usage.add({ at, sessionID, model: conversation.model, tokens: tokensOf(said), login: label }), { discard: true })
      })

      const exhausted = Effect.fn("AcpWorkers.exhausted")(function* (sessionID: string, label: string, outcome: Extract<Outcome, { _tag: "Exhausted" }>, hooks: TurnHooks) {
        const now = yield* Clock.currentTimeMillis
        const until = Option.getOrElse(Option.fromUndefinedOr(outcome.resetAt), () => now + QUOTA_RECHECK_MS)
        const quota = yield* usage.quota
        yield* usage.setQuota({ ...quota, outUntil: until, lastReset: until })
        yield* know(label, (was) => ({ ...was, exhaustedUntil: Option.some(until) }))
        yield* pool.record(outcome.text)
        const note = `agy's quota on ${label} is used up; held until its reset`
        yield* update(sessionID, { state: "held", note })
        // The share and refresh time as agy says them now, at once, whatever the last read's age.
        yield* refresh(Option.some(label))
        yield* hooks.hold(note, Math.max(until, now + 1_000))
        yield* update(sessionID, { state: "running", note: "quota back; going on" })
      })

      /** Prompt until a turn ends done or failed, adding up its tokens; a quota end holds, then prompts GO_ON. */
      const turns = (sessionID: string, label: string, conversation: Conversation, text: string, hooks: TurnHooks, spent: Ref.Ref<Spent>, written: Written): Effect.Effect<Outcome, AgentFailed | AgentExited> =>
        Effect.gen(function* () {
          const end = yield* conversation.prompt(text, written.said)
          yield* count(sessionID, label, conversation, end)
          const sofar = yield* Ref.updateAndGet(spent, (was) => spentWith(was, end))
          // The step's usage so far, so the host's live figures move with it.
          yield* Effect.forEach(Option.toArray(hooks.usage), (report) => report(stepUsageOf(sofar.tokens, sofar.cost)), { discard: true })
          const outcome = outcomeOf(end.stopReason, end.text, end.error, yield* Clock.currentTimeMillis)
          if (outcome._tag !== "Exhausted") return outcome
          yield* exhausted(sessionID, label, outcome, hooks)
          return yield* turns(sessionID, label, conversation, GO_ON, hooks, spent, written)
        })

      /**
       * Whether a turn that failed on `label` was the login refusing the turn's model (the pool's one class,
       * `PoolLaw.refuses`: a 403, or a `permission_error`, never a 401 or 429): then that model
       * is held on that login alone for `PoolLaw.refusalMs`, the login serves its other models, and the turn's conversation
       * there ends. Any other 4xx holds nothing and is logged with its status and error type, the login by its hashed id
       * only: never the error's text or the login's label.
       */
      const refusedHere = Effect.fn("AcpWorkers.refusedHere")(function* (sessionID: string, label: string, outcome: Outcome) {
        if (outcome._tag !== "Failed") return false
        const status = Option.map(Option.fromNullishOr(/\b(4\d\d)\b/u.exec(outcome.reason)), (match) => Number(match[1]))
        if (Option.isNone(status)) return false
        const errorType = Option.flatMap(Option.fromNullishOr(/\b([a-z]+(?:_[a-z]+)*_error)\b/u.exec(outcome.reason)), (match) => Option.fromUndefinedOr(match[1]))
        const model = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID)), (worker) => worker.model), () => "agy")
        const said = `a turn of ${model} answered ${status.value} (${Option.getOrElse(errorType, () => "no error type")})`
        if (!law.refuses(status.value, errorType)) {
          yield* Effect.logWarning(`acp-agent: ${law.account(label)} on agy: ${said}, no refusal the pool knows: nothing held`)
          return false
        }
        const until = (yield* Clock.currentTimeMillis) + law.refusalMs
        yield* know(label, (was) => ({ ...was, refused: new Map([...Option.getOrElse(Option.fromUndefinedOr(was.refused), (): ReadonlyMap<string, number> => new Map()), [model, until]]) }))
        yield* Effect.logWarning(`acp-agent: held ${law.account(label)} on agy for ${model} alone (unauthorized) until ${DateTime.formatIso(DateTime.makeUnsafe(until))}: ${said}: the account refuses the model`)
        yield* close(sessionID)
        yield* update(sessionID, { state: "latched", login: Option.none(), note: `this login refuses ${model}; placing it again` })
        return true
      })

      /** End a kept conversation: agy's session/cancel, then its process group (the scope's end). */
      const close = (sessionID: string) =>
        Effect.gen(function* () {
          const was = Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID))
          yield* Ref.update(kept, (map) => {
            const next = new Map(map)
            next.delete(sessionID)
            return next
          })
          yield* Effect.forEach(Option.toArray(was), (one) => Effect.andThen(one.conversation.cancel, Scope.close(one.scope, Exit.void)), { discard: true })
        })

      /**
       * The child's agy conversation: the one kept from its last turn (on the model asked, if one is), else one on
       * `label`, kept for its next: `resume`'s loaded again when agy can, or a new one.
       */
      const conversationOf = (sessionID: string, label: string, cwd: string, resume: Option.Option<string>, model: Option.Option<string>): Effect.Effect<Kept, AgentFailed | AgentExited | NeedsSignIn> =>
        Effect.gen(function* () {
          const had = Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID))
          if (Option.isSome(had) && Option.match(model, { onNone: () => true, onSome: (asked) => asked === had.value.conversation.model })) return had.value
          // Another model asked of a kept conversation: the same conversation, loaded again on it.
          const from = Option.orElse(resume, () => Option.map(had, (one) => one.conversation.conversationId))
          yield* close(sessionID)
          const scope = yield* Scope.make()
          // A boxed worker's conversation is on its box workspace; one whose box cannot say it never starts.
          const box = yield* Option.match(Option.fromUndefinedOr(sessions.placed), {
            onNone: () => Effect.succeed(Option.none<string>()),
            onSome: (placed) => placed(sessionID).pipe(Effect.mapError((failed) => new AgentFailed({ message: failed.message }))),
          })
          const conversation = yield* agents.open({ cwd, home: homes.home(label), resume: from, model, ...Option.match(box, { onNone: () => ({}), onSome: () => ({ box }) }) }).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          )
          const made: Kept = { conversation, scope, label }
          yield* Ref.update(kept, (map) => new Map(map).set(sessionID, made))
          return made
        })

      /**
       * One turn of a worker's child session: admitted (holding through `hooks` until it is), on its kept conversation or a new one on the
       * login it is placed on, its reply streamed through `hooks.text`. A login whose home turns out to have no sign-in
       * is held for one and the turn placed again. A stop ends its conversation.
       */
      const runTurn = (sessionID: string, prompt: Prompt, cwd: string, hooks: TurnHooks, asked: Option.Option<string>, runs: Ref.Ref<number>): Effect.Effect<Ran, AgentFailed> => {
        const once: Effect.Effect<Ran, AgentFailed> = Effect.gen(function* () {
          // The model asked of this turn, else the one asked of the child before: kept for its later turns.
          const before = yield* Ref.get(chosen)
          const model = Option.orElse(asked, () => Option.fromUndefinedOr(before.get(sessionID)))
          yield* Effect.forEach(Option.toArray(model), (one) => Ref.update(chosen, (all) => new Map(all).set(sessionID, one)), { discard: true })
          // The session is agy's from its first turn, held or not.
          yield* sessions.runsOn(sessionID, Option.none())
          const placed = yield* claim(sessionID, hooks, model)
          const label = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID)), (one) => one.label), () => placed)
          yield* pool.started(sessionID)
          const spent = yield* Ref.make<Spent>(NOTHING_SPENT)
          // Whether any of the reply reached the host: after that, a restart waits without the host's hold.
          const streamed = yield* Ref.make(false)
          const hooked: TurnHooks = { ...hooks, text: (delta) => Effect.andThen(Ref.set(streamed, true), hooks.text(delta)) }
          // What agy does in the turn goes into the child's transcript as it comes; its cells end their calls there.
          // agy's usage while a prompt runs: the step's live figures, on what the turn's earlier prompts spent.
          const live = (said: Extract<Said, { _tag: "Usage" }>) =>
            Effect.forEach(Option.toArray(hooks.usage), (report) => Effect.flatMap(Ref.get(spent), (was) => report(liveUsage(was, said))), { discard: true })
          const written = yield* Transcript.make({ text: hooked.text, reasoning: hooks.reasoning, tool: hooks.tool, usage: live })
          yield* Ref.update(scribes, (all) => new Map(all).set(sessionID, written))
          /**
           * One run of agy on the turn: `restart` after agy ended mid-turn, `deaths` in a row with no progress (a new
           * cell or the reply's first words; a cell run again is none). When agy ends again it is started again after a
           * hold (5 s, 30 s, 2 min), on the same conversation loaded again (else a new one, given the prompt again with a
           * word that it was cut off). A fourth end in a row with no progress, or an end on the task's
           * AGY_RUNS_PER_TASK-th run whatever its progress, fails the turn once, saying how many times agy was started and why
           * it stopped: else agy that dies after each bit of work is started again without end.
           */
          const attempt = (restart: Option.Option<string>, deaths: number): Effect.Effect<Outcome, AgentFailed | NeedsSignIn> =>
            Effect.gen(function* () {
              const had = Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID))
              const made = yield* conversationOf(sessionID, label, cwd, restart, model).pipe(
                Effect.catchTag("AgentExited", (exited) => Effect.fail(new AgentFailed({ message: exited.message }))),
              )
              const { conversation } = made
              // Only the three run (decider/agy-models.ts): a conversation agy opened or loaded on another model (its
              // default, or a worker's from before the rule) is refused before its prompt is sent.
              const off = Option.flatMap(Option.liftPredicate(conversation.model, (one) => one !== ""), planRefusal)
              if (Option.isSome(off)) return yield* new AgentFailed({ message: off.value })
              // The worker's own conversation (kept from its last turn, or loaded again) has what came before; a new one
              // is given the prompt's fresh form.
              const asked = Option.match(Option.liftPredicate(prompt.text, () => Option.contains(had, made) || conversation.resumed), { onSome: (text) => text, onNone: () => prompt.fresh })
              const quota = yield* usage.quota
              yield* Effect.forEach(Option.toArray(conversation.tier), (tier) => usage.setQuota({ ...quota, tier }), { discard: true })
              yield* Ref.update(offered, (map) => new Map(map).set(label, conversation.models))
              yield* update(sessionID, { state: "running", model: conversation.model, conversation: Option.some(conversation.conversationId), login: Option.some(label), note: `working on ${label}` })
              yield* sessions.runsOn(sessionID, Option.liftPredicate(conversation.model, (one) => one !== ""))
              // The step runs on agy's model, named before anything is written: the child shows it as it runs.
              yield* Effect.forEach(Option.toArray(Option.liftPredicate(conversation.model, (one) => one !== "")), (one) => Option.match(hooks.model, { onNone: () => Effect.void, onSome: (name) => name(stepModelOf(one)) }), { discard: true })
              const text = Option.match(restart, {
                onNone: () => asked,
                onSome: () => Option.getOrElse(Option.liftPredicate(CUT_OFF, () => conversation.resumed), () => `${prompt.fresh}\n\n${CUT_OFF}`),
              })
              const cellsBefore = yield* cellsOf(sessionID)
              const wroteBefore = yield* Ref.get(streamed)
              const started = yield* Ref.updateAndGet(runs, (n) => n + 1)
              return yield* turns(sessionID, label, conversation, text, hooked, spent, written).pipe(
                Effect.tapErrorTag("AgentFailed", () => close(sessionID)),
                Effect.catchTag("AgentExited", (exited) =>
                  Effect.gen(function* () {
                    yield* close(sessionID)
                    yield* written.restarted(`agy exited before this call finished (${exited.message}); it is started again`)
                    const progressed = (yield* cellsOf(sessionID)) !== cellsBefore || (yield* Ref.get(streamed)) !== wroteBefore
                    const run = Option.getOrElse(Option.liftPredicate(1, () => progressed), () => deaths + 1)
                    const why = Option.match(Option.liftPredicate(run, (inARow) => inARow > backoff.length), {
                      onSome: () => Option.some(`it stopped ${run} times in a row without progress`),
                      onNone: () => Option.liftPredicate(`a task runs on agy at most ${AGY_RUNS_PER_TASK} times`, () => started >= AGY_RUNS_PER_TASK),
                    })
                    if (Option.isSome(why))
                      return yield* new AgentFailed({
                        message: `the worker failed: agy was started ${started} times on this task and ${why.value}, so the turn ends here; the lane may hold partial work. Its last end: ${exited.message}`,
                      })
                    const wait = Option.getOrElse(Arr.get(backoff, run - 1), () => 120_000)
                    const reason = `agy exited mid-turn (${exited.message}); starting it again in ${Math.round(wait / 1000)} s, on the same conversation`
                    yield* update(sessionID, { state: "held", note: reason })
                    const now = yield* Clock.currentTimeMillis
                    // The host's hold comes before any text; once some was written, the turn waits on its own.
                    if (yield* Ref.get(streamed)) yield* Effect.sleep(Duration.millis(wait))
                    else yield* hooked.hold(reason, now + wait)
                    return yield* attempt(Option.some(conversation.conversationId), run)
                  }),
                ),
              )
            })
          const turn = Effect.gen(function* () {
            const outcome = yield* attempt(Option.none(), 0)
            return { outcome, spent: yield* Ref.get(spent) }
          })
          return yield* turn.pipe(
            Effect.ensuring(Effect.andThen(pool.ended(sessionID), wake)),
            Effect.ensuring(Ref.update(scribes, (all) => Option.match(Option.liftPredicate(all.get(sessionID), (kept) => kept === written), { onNone: () => all, onSome: () => new Map(Array.from(all).filter(([id]) => id !== sessionID)) }))),
            // A login that refuses the turn's model fails over, as a pooled provider's request does: the refusal is
            // remembered for that login and model, and the turn is placed again (another login, or held until one opens).
            Effect.flatMap((ran) =>
              Effect.flatMap(refusedHere(sessionID, label, ran.outcome), (refused) =>
                Match.value(refused).pipe(Match.when(true, () => runTurn(sessionID, prompt, cwd, hooks, model, runs)), Match.orElse(() => Effect.succeed(ran))))),
            Effect.catchTag("NeedsSignIn", () =>
              Effect.gen(function* () {
                const found = yield* Clock.currentTimeMillis
                yield* know(label, (was) => ({ ...was, signedOut: true, notRead: Option.some("the login needs a sign-in"), foundSignedOut: Option.some(found) }))
                yield* update(sessionID, { state: "latched", login: Option.none(), note: `agy login ${label} needs a sign-in; placing it again` })
                yield* wake
                return yield* runTurn(sessionID, prompt, cwd, hooks, model, runs)
              }),
            ),
          )
        })
        return once.pipe(Effect.onInterrupt(() => close(sessionID)))
      }

      const finish = Effect.fn("AcpWorkers.finish")(function* (sessionID: string, state: "completed" | "error" | "cancelled", text: string) {
        yield* Effect.logInfo(`acp-agent: worker ${sessionID} ended ${state}`)
        yield* update(sessionID, { state, note: Option.getOrElse(Arr.head(text.split("\n")), () => ""), result: text })
        yield* wake
      })

      /**
       * One turn of the external agent "agy" (the host's subagent tool runs it): its holds the host's routing holds, its reply the child's. The conversation is kept for the child's next turn.
       */
      const turn = Effect.fn("AcpWorkers.turn")(function* (input: TurnInput) {
        // The harness reports its own background work to the session as synthetic messages, each of which resumes a turn:
        // a shell's, an image's or a subagent's `<background-result>`, and the wakes' settled-handles letter. None is a
        // task ("they are not the user speaking"), so a turn of them ends at once, writing nothing: agy is not started
        // for the reports, and the step's report keeps the worker's own answer. Run agy on one and its step started,
        // wrote nothing and never ended, so a child that had already finished its work read "running" for ever and its
        // parent never heard the result it had been given. The turn's own prompt cannot tell: for a period that carried
        // only those notices the host hands an external agent the latest task again (runner/llm.ts `turnInput`: the
        // users after the last reply, else the latest one), so agy was started on the task it had already finished.
        //
        // A restart mid-turn is the other side of the same read: its cut step leaves a text-less assistant row, so the
        // period after the session's last reply is the user's task with no answer of its own. That task must run on agy
        // (the host resumed the child on a notice; its own words are what agy is given), never be answered with the
        // reply an earlier turn left, or the parent hears the work before it as this turn's result.
        const read = yield* sessions.messages(input.sessionID)
        const decision = Option.match(read, {
          // The host that does not answer the messages read: its prompt alone says whether the turn carries a task.
          onNone: (): Decision =>
            Option.match(Option.liftPredicate(input.prompt, noticesOnly), {
              onSome: () => Decision.cases.Answer.make({ text: Option.none() }),
              onNone: () => Decision.cases.Run.make({ task: input.prompt, at: -1 }),
            }),
          onSome: decideIn,
        })
        if (decision._tag === "Answer") {
          // The result the worker gave is written again, so the step's report carries it rather than an empty reply. The
          // session's own messages keep it (the reply that follows its latest task, never one older), and say when there is
          // none to give (a cancel or a failure the parent already heard): nothing is written. This server's memory of the
          // worker answers only for a host whose messages the turn cannot read.
          const remembered = Option.filter(Option.map(Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID)), (worker) => worker.result), (text) => text !== "")
          const kept = Option.match(read, { onNone: () => remembered, onSome: () => decision.text })
          yield* Effect.forEach(Option.toArray(kept), (text) => input.text(text), { discard: true })
          yield* wake
          return NOTHING_SPENT
        }
        // What agy is asked: the results it was not given yet, on its own conversation (a new one is told the task and
        // its reply first); else the host's own words for the task, or, when its prompt carries only the notices, the
        // unanswered task the session's messages keep.
        const task = Option.match(Option.liftPredicate(input.prompt, noticesOnly), { onSome: () => decision.task, onNone: () => input.prompt })
        const prompt: Prompt = Match.value(decision).pipe(
          Match.tag("React", (react) => ({ text: react.notice, fresh: freshReact(react.task, react.reply, react.notice) })),
          Match.orElse(() => ({ text: task, fresh: task })),
        )
        const known = Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID))
        if (Option.isNone(known)) {
          const where = yield* sessions.info(input.sessionID).pipe(Effect.mapError((failed) => ({ message: failed.message })))
          yield* Ref.update(workers, (map) =>
            new Map(map).set(input.sessionID, { directory: where.directory, state: "latched", model: "agy", note: "starting agy", conversation: Option.none(), login: Option.none(), result: "" }),
          )
        }
        yield* checkModel(input.model).pipe(Effect.mapError((refused) => ({ message: refused.message })))
        const cwd = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID)), (worker) => worker.directory), () => ".")
        // The host shows a held Step until its next Step, which an external turn never starts: each hold's end, early on a
        // wake or at its until, is marked on the child's session, so its observation reads it running again.
        const hold = (reason: string, until: number) =>
          input.hold(reason, until).pipe(Effect.ensuring(Effect.flatMap(Clock.currentTimeMillis, (at) => sessions.holdEnded(input.sessionID, at))))
        // The task's runs on agy, re-placements and the runs that give it results included: AGY_RUNS_PER_TASK at most.
        const runs = yield* runsOf(input.sessionID, decision.at)
        const ran = yield* runTurn(input.sessionID, prompt, cwd, { hold, text: input.text, reasoning: Option.fromUndefinedOr(input.reasoning), tool: Option.fromUndefinedOr(input.tool), model: Option.fromUndefinedOr(input.stepModel), usage: Option.fromUndefinedOr(input.stepUsage) }, input.model, runs).pipe(
          Effect.ensuring(forgetCells(input.sessionID)),
          Effect.mapError((failed) => ({ message: `agy could not run: ${failed.message}` })),
          Effect.catchDefect((defect) => Effect.fail({ message: `The agy worker failed: ${String(defect)}` })),
          Effect.onInterrupt(() => finish(input.sessionID, "cancelled", "Stopped.")),
          Effect.tapError((failed) => Effect.andThen(finish(input.sessionID, "error", failed.message), close(input.sessionID))),
        )
        if (ran.outcome._tag === "Failed") {
          yield* close(input.sessionID)
          yield* finish(input.sessionID, "error", ran.outcome.reason)
          return yield* Effect.fail({ message: ran.outcome.reason })
        }
        yield* finish(input.sessionID, "completed", ran.outcome.text)
        return ran.spent
      })

      /**
       * A model the caller named, checked against the models agy offers: those its sessions listed, else `agy models`
       * on a login, read once and kept. An unknown one is refused with the list; one named while agy lists none is
       * left to agy (its `session/set_model` answer).
       */
      const checkModel = Effect.fn("AcpWorkers.checkModel")(function* (asked: Option.Option<string>) {
        if (Option.isNone(asked)) return
        const refused = planRefusal(asked.value)
        if (Option.isSome(refused)) return yield* new SessionFailed({ message: refused.value })
        const listed = () => Effect.map(Ref.get(offered), (map) => [...new Set([...map.values()].flat())])
        if ((yield* listed()).length === 0) {
          const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          const knownNow = yield* Ref.get(known)
          const first = Arr.head(labels.filter((label) => !Option.exists(Option.fromUndefinedOr(knownNow.get(label)), (was) => was.signedOut)))
          // In the plugin's background set, so the agy that lists them ends with the plugin, not with the caller's fiber.
          yield* Effect.forEach(
            Option.toArray(first),
            (label) =>
              Effect.flatMap(Effect.flatMap(FiberSet.run(background, cli.models(homes.home(label))), Fiber.join), (read) => Ref.update(offered, (map) => new Map(map).set(label, listedOf(read)))),
            { discard: true },
          )
        }
        const all = yield* listed()
        if (all.length > 0 && !all.includes(asked.value)) return yield* new SessionFailed({ message: `agy offers no model "${asked.value}". It offers: ${all.join(", ")}.` })
      })

      const owns = (call: Call) =>
        Ref.get(workers).pipe(Effect.map((map) => Array.from(map.values()).some((worker) => Option.contains(worker.conversation, call.conversationId))))

      const answer = Effect.fn("AcpWorkers.answer")(function* (call: Call) {
        const map = yield* Ref.get(workers)
        const owner = Arr.findFirst(Array.from(map.entries()), ([, worker]) => Option.contains(worker.conversation, call.conversationId))
        if (Option.isNone(owner)) return { id: call.id, ok: false, text: "This cell belongs to no running agy worker." }
        yield* Ref.update(cellCalls, (all) => new Map(all).set(owner.value[0], new Set([...(all.get(owner.value[0]) ?? []), call.code])))
        const ran = yield* cells.run(owner.value[0], call.code)
        // The cell's call in the child's transcript ends with what it answered and the kernel's record of its calls.
        const scribe = Option.fromUndefinedOr((yield* Ref.get(scribes)).get(owner.value[0]))
        yield* Effect.forEach(Option.toArray(scribe), (written) => written.cell(call.code, ran), { discard: true })
        return { id: call.id, ok: ran.ok, text: ran.text }
      })

      /** A read of what is due, in the background: a report never waits on agy. */
      const freshen = begin(Option.none()).pipe(Effect.asVoid)

      /** The counted tokens' line, once a turn was counted or a quota seen; none before. */
      const counted = Effect.gen(function* () {
        const turns = yield* usage.turns
        const quota = yield* usage.quota
        const now = yield* Clock.currentTimeMillis
        const seen = turns.length > 0 || Object.keys(quota).length > 0
        return Option.map(Option.liftPredicate(quota, () => seen), (said) => reportLine(turns, said, now))
      })

      const lines = Effect.gen(function* () {
        yield* freshen
        return [...reportLines(yield* views, yield* Clock.currentTimeMillis), ...Option.toArray(yield* counted)]
      })

      const accounts = Effect.gen(function* () {
        yield* freshen
        return accountsOf(yield* views, yield* Clock.currentTimeMillis)
      })

      const admitChild = Effect.fn("AcpWorkers.admit")(function* (sessionID: string) {
        const where = yield* sessions.info(sessionID).pipe(Effect.option)
        const decision = yield* answering.withPermits(1)(
          Effect.gen(function* () {
            const map = yield* Ref.get(workers)
            const had = Option.fromUndefinedOr(map.get(sessionID))
            // A child already running (its turn claimed a slot first) is admitted; one its turn holds says that hold.
            if (Option.exists(had, active)) return Admission.cases.Admitted.make({ label: Option.getOrElse(Option.flatMap(had, (worker) => worker.login), () => "") })
            // An admitted start holds its login's room until its turn claims it (or a release withdraws it).
            const decided = yield* judge(sessionID)
            const login = Admission.match(decided, { Admitted: ({ label }) => Option.some(label), Held: () => Option.none<string>() })
            const note = Admission.match(decided, { Admitted: ({ forced }) => `starting agy${Option.match(Option.fromUndefinedOr(forced), { onNone: () => "", onSome: (words) => `; ${words}` })}`, Held: (held) => held.reason })
            yield* Ref.update(workers, (all) =>
              new Map(all).set(sessionID, Option.match(had, {
                onNone: (): Worker => ({
                  directory: Option.match(where, { onNone: () => ".", onSome: (info) => info.directory }),
                  state: "latched",
                  model: "agy",
                  note,
                  conversation: Option.none(),
                  login,
                  result: "",
                }),
                onSome: (worker): Worker => ({ ...worker, state: "latched", login, note }),
              })),
            )
            yield* noteUntracked(sessionID, decided)
            return decided
          }),
        )
        if (decision._tag === "Admitted") return Option.none()
        const now = yield* Clock.currentTimeMillis
        return Option.some({ reason: decision.reason, until: holdUntil(decision, now) })
      })

      /**
       * What a new start would get now (`admitChild`'s decision, asked and not taken): no worker is recorded, no seat or
       * slot is taken, no read is begun, and the pool is asked for its widths as a quote (nothing read or recorded there).
       * With the logins' labels, for the asker to keep them out of what it says.
       */
      const quote = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const decided = yield* decide("", pool.quoted)
        return { quote: quoteOf(decided, now), labels: yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])) }
      })

      /** The child was stopped, removed or archived: its kept agy ends, and a start admitted that never ran is withdrawn. */
      const release = (sessionID: string) =>
        Effect.andThen(
          Effect.andThen(close(sessionID), Ref.update(taskRuns, (all) => new Map(Array.from(all).filter(([id]) => id !== sessionID)))),
          Effect.gen(function* () {
            const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
            if (!Option.exists(worker, (kept) => kept.state === "latched")) return
            yield* update(sessionID, { state: "cancelled", note: "Stopped." })
            yield* wake
          }),
        )

      return Workers.of({ turn, admit: admitChild, quote, checkModel, release, owns, answer, lines, accounts, turns: usage.turns })
    }),
  )