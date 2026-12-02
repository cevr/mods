// The agy workers. A start answers at once with the worker's child session.
// The worker then runs in the background: it is latched while the Sabbath, the
// cap of CAP workers, or its logins hold it, and it runs on the login it is
// placed on (admission.ts), over ACP in its lane, with the code cell bound to
// its child session as its one tool. Its last answer goes to the parent as a
// background result. A stop ends its agy process group. Each turn's tokens and
// model go to the usage record. A turn that finds the quota used up holds the
// worker until the reset, then it goes on. A login whose home turns out to
// have no sign-in is held for one, and the worker is placed again.
//
// Each login's `/usage` is read at most every READ_EVERY_MS (one that needs a
// sign-in also at once after a sign-in made with bun cmd/pool/signin.ts, whose
// mark is looked at every SIGN_IN_TICK_MS), and once more at once after a turn used up
// its quota. A reading is kept in memory, and the
// pool's report and panel answer from it without waiting.
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, FiberMap, FiberSet, Layer, Option, Ref, Schema, Scope, Semaphore } from "effect"
import { KNOWLTON, type Place } from "@dotfiles/decider/sabbath"
import { admit, Admission, QUOTA_RECHECK_MS } from "./admission.ts"
import { type Account, accountsOf, type Login, pacedGroup, READ_EVERY_MS, reportLines, type Window } from "./logins.ts"
import { AgentExited, AgentFailed, AgyCli, type SharedReading, UsageShare, type NeedsSignIn, Agents, Cells, EvenPace, type Conversation, LoginHomes, PoolQuota, Sessions, SessionFailed, type TurnEnd, UsageLog, UsageRead } from "./service.ts"
import * as Transcript from "./transcript.ts"
import type { Said } from "./acp.ts"
import type { ToolCall, ToolHandle, Transcript as Written } from "./transcript.ts"
import { type StepModel, stepModelOf, type StepUsage, stepUsageOf } from "./step.ts"
import type { Call, Reply } from "./spool.ts"
import { Outcome, outcomeOf, type Tokens, tokensOf } from "./turn.ts"
import { reportLine } from "./usage.ts"

/** The words a worker that ran out of quota is prompted with once it is back. */
export const GO_ON = "Your quota is back. Go on with your task where you stopped."

/** A worker's state, as `list` shows it. */
export const State = Schema.Literals(["latched", "running", "held", "completed", "error", "cancelled"])
export type State = typeof State.Type

/** One worker as `list` shows it. */
export interface Row {
  readonly sessionID: string
  readonly description: string
  readonly state: State
  readonly model: string
  readonly note: string
}

/** A start as it was asked. */
export interface StartInput {
  readonly parent: string
  readonly description: string
  readonly prompt: string
  readonly cwd: Option.Option<string>
  /** The agy model the caller chose; agy's default when none. */
  readonly model: Option.Option<string>
}

/** agy's restarts after it ended mid-turn with no progress, one wait each; one more end with none ends the turn. */
export const RESTART_BACKOFF: ReadonlyArray<number> = [5_000, 30_000, 120_000]

/** The prompt that follows a restart of agy mid-turn. */
export const CUT_OFF = "Your previous attempt at this turn was cut off (agy stopped and was started again); the lane may hold partial work from it. Look at what is there and carry on."

/** A start's answer, the subagent tool's shape: the child, running or latched with why and until when. */
export interface Started {
  readonly sessionID: string
  readonly status: "running" | "latched"
  readonly output: string
  readonly until: Option.Option<number>
}

interface Worker {
  readonly parent: string
  readonly description: string
  readonly state: State
  readonly model: string
  readonly note: string
  readonly conversation: Option.Option<string>
  /** The login it runs on, once placed. */
  readonly login: Option.Option<string>
  /** Its child session's folder, where agy runs. */
  readonly directory: string
  /** Started by the host's subagent tool (the external agent "agy"): the host hands its reply to the parent. */
  readonly external: boolean
}

/** A child's agy conversation, kept from one turn to the next, with the scope that holds its process group. */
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

/** How a turn meets a hold and writes its reply: the host's (an external agent's turn), or a start's own row. */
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

/** One turn of the external agent: the child session, its parent, the prompt, and the host's channels. */
export interface TurnInput {
  readonly sessionID: string
  readonly parent: Option.Option<string>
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
}

const UNKNOWN: Known = { signedOut: false, reading: Option.none(), notRead: Option.none(), exhaustedUntil: Option.none(), attempted: Option.none(), unavailable: Option.none() }

/** The agy workers. */
export class Workers extends Context.Service<
  Workers,
  {
    readonly start: (input: StartInput) => Effect.Effect<Started, SessionFailed>
    /** One turn of a child session the host's subagent tool started on the external agent "agy"; what it used. */
    readonly turn: (input: TurnInput) => Effect.Effect<Spent, { readonly message: string }>
    readonly stop: (parent: string, sessionID: string) => Effect.Effect<string>
    /**
     * The host's subagent tool asks before it answers a start (or a follow-up) of child `sessionID`: held, with why and
     * until when, or none to run now. The same decision as an acp_agent start's answer, on what is known now (no read);
     * the child counts as starting from then, so the next start's answer counts it. Its turn waits out the hold itself.
     */
    readonly admit: (sessionID: string) => Effect.Effect<Option.Option<{ readonly reason: string; readonly until: number }>>
    /** A model a caller named, checked against the models agy offers; an unknown one is refused with the list. */
    readonly checkModel: (model: Option.Option<string>) => Effect.Effect<void, SessionFailed>
    /**
     * The child session was stopped, removed or archived: its kept agy conversation ends (session/cancel, then its
     * process group); a later turn of the child opens a new one. Nothing for a session with none.
     */
    readonly release: (sessionID: string) => Effect.Effect<void>
    readonly list: (parent: string) => Effect.Effect<ReadonlyArray<Row>>
    /** Whether this instance runs the worker a call came from: only that instance answers it (the server loads the plugin once per folder). */
    readonly owns: (call: Call) => Effect.Effect<boolean>
    readonly answer: (call: Call) => Effect.Effect<Reply>
    /** The pool report's agy rows: each login's, then the tokens counted. Never waits on a read. */
    readonly lines: Effect.Effect<ReadonlyArray<string>>
    /** The logins as the pool's status accounts, for the /pool panel. Never waits on a read. */
    readonly accounts: Effect.Effect<ReadonlyArray<Account>>
  }
>()("@dotfiles/opencode-acp-agent/Workers") {}

/** How the workers are configured: the place whose Sabbath holds them, and agy's restarts' waits (RESTART_BACKOFF). */
export interface Config {
  readonly place: Place
  readonly restartBackoff?: ReadonlyArray<number>
}

const running = (output: string, sessionID: string): Started => ({ sessionID, status: "running", output, until: Option.none() })

const startWords = (sessionID: string) =>
  [
    `The agy worker is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it ends.`,
    "DO NOT sleep, poll or duplicate its work. acp_agent({ action: \"stop\", sessionID }) stops it.",
  ].join("\n")

const latchWords = (sessionID: string, admission: Extract<Admission, { _tag: "Held" }>) =>
  [
    `The agy worker is latched (sessionID: ${sessionID}): ${admission.reason}`,
    "It starts by itself when the hold opens, and its result wakes you as a background subagent's does. Do not start it again or poll.",
  ].join("\n")

export const layer = (config: Config = { place: KNOWLTON }) =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const agents = yield* Agents
      const cells = yield* Cells
      const sessions = yield* Sessions
      const pool = yield* PoolQuota
      const usage = yield* UsageLog
      const homes = yield* LoginHomes
      const cli = yield* AgyCli
      const share = yield* UsageShare
      const even = yield* EvenPace
      const workers = yield* Ref.make(new Map<string, Worker>())
      const known = yield* Ref.make(new Map<string, Known>())
      const fibers = yield* FiberMap.make<string>()
      const backoff = Option.getOrElse(Option.fromUndefinedOr(config.restartBackoff), () => RESTART_BACKOFF)
      const kept = yield* Ref.make(new Map<string, Kept>())
      // Each worker's cell calls so far: a turn that made one since agy last started made progress.
      const cellCalls = yield* Ref.make(new Map<string, number>())
      const cellsOf = (sessionID: string) => Effect.map(Ref.get(cellCalls), (all) => all.get(sessionID) ?? 0)
      // The model each child was asked to run on, for its later turns.
      const chosen = yield* Ref.make(new Map<string, string>())
      // The models each login's agy offers, as its last session listed them.
      const offered = yield* Ref.make(new Map<string, ReadonlyArray<string>>())
      // The kept conversations end with the plugin.
      yield* Effect.addFinalizer(() => Effect.flatMap(Ref.get(kept), (map) => Effect.forEach(map.keys(), close, { discard: true })))
      const background = yield* FiberSet.make()
      // One placement at a time, so two starts never both take the last room; one read round at a time.
      const gate = yield* Semaphore.make(1)
      const reading = yield* Semaphore.make(1)
      const answering = yield* Semaphore.make(1)
      // Completed (and replaced) each time a worker ends or a login changes, so a held start looks again.
      const freed = yield* Ref.make(yield* Deferred.make<void>())
      // The starts whose end was told their parent.
      const told = yield* Ref.make<ReadonlySet<string>>(new Set())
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
      const busy = Effect.map(Ref.get(workers), (map) => Array.from(map.values()).filter(active).length)

      /** Read the logins' usage that is due (or `force`d), one login after another; drops logins no longer there. */
      const refresh = (force: Option.Option<string>) =>
        reading.withPermits(1)(
          Effect.gen(function* () {
            const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
            yield* Ref.update(known, (map) => new Map(Array.from(map).filter(([label]) => labels.includes(label))))
            yield* Effect.forEach(labels, (label) =>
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
              }),
              { discard: true },
            )
          }),
        )

      const views = Effect.gen(function* () {
        const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const map = yield* Ref.get(known)
        const all = Array.from((yield* Ref.get(workers)).values()).filter(active)
        return labels.map((label): Login => {
          const kept = Option.getOrElse(Option.fromUndefinedOr(map.get(label)), () => UNKNOWN)
          return { label, signedOut: kept.signedOut, reading: kept.reading, notRead: kept.notRead, exhaustedUntil: kept.exhaustedUntil, unavailable: kept.unavailable, running: all.filter((worker) => Option.contains(worker.login, label)).length }
        })
      })

      /** Workers started and not yet admitted: each takes a running slot before a start made after it. */
      const ahead = Effect.map(Ref.get(workers), (map) => Array.from(map.values()).filter((worker) => worker.state === "latched").length)

      /** A start's answer, on what is known now: the workers not yet admitted count as running, as they run first. */
      const foresee = Effect.gen(function* () {
        return admit({ now: yield* Clock.currentTimeMillis, running: (yield* busy) + (yield* ahead), logins: yield* views, place: config.place, pace: even.pace })
      })

      /** The decision on what is known now, with no read. */
      const judge = Effect.gen(function* () {
        return admit({ now: yield* Clock.currentTimeMillis, running: yield* busy, logins: yield* views, place: config.place, pace: even.pace })
      })

      /** The decision after reading the logins' usage that is due. */
      const decide = Effect.andThen(refresh(Option.none()), judge)

      /**
       * Wait until the worker is admitted, then take its login and a running slot in one step; the login's label. Each
       * hold goes through `hooks.hold` (an external agent's turn shows it as the step's routing hold), and ends early
       * when a worker ends or a login changes.
       */
      const claim = (sessionID: string, hooks: TurnHooks): Effect.Effect<string> =>
        Effect.gen(function* () {
          const waiting = yield* Ref.get(freed)
          const decision = yield* gate.withPermits(1)(
            Effect.tap(decide, (decided) =>
              Admission.match(decided, {
                Admitted: ({ label }) => update(sessionID, { state: "running", login: Option.some(label), note: `starting agy on ${label}` }),
                Held: (held) => update(sessionID, { state: "latched", note: held.reason }),
              }),
            ),
          )
          if (decision._tag === "Admitted") return decision.label
          const now = yield* Clock.currentTimeMillis
          const until = Math.max(Option.getOrElse(Option.fromUndefinedOr(decision.until), () => now + QUOTA_RECHECK_MS), now + 1_000)
          yield* Effect.raceFirst(hooks.hold(decision.reason, until), Deferred.await(waiting))
          return yield* claim(sessionID, hooks)
        })

      const count = Effect.fn("AcpWorkers.count")(function* (sessionID: string, conversation: Conversation, end: TurnEnd) {
        const at = yield* Clock.currentTimeMillis
        yield* Effect.forEach(Option.toArray(end.usage), (said) => usage.add({ at, sessionID, model: conversation.model, tokens: tokensOf(said) }), { discard: true })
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
          yield* count(sessionID, conversation, end)
          const sofar = yield* Ref.updateAndGet(spent, (was) => spentWith(was, end))
          // The step's usage so far, so the host's live figures move with it.
          yield* Effect.forEach(Option.toArray(hooks.usage), (report) => report(stepUsageOf(sofar.tokens, sofar.cost)), { discard: true })
          const outcome = outcomeOf(end.stopReason, end.text, end.error, yield* Clock.currentTimeMillis)
          if (outcome._tag !== "Exhausted") return outcome
          yield* exhausted(sessionID, label, outcome, hooks)
          return yield* turns(sessionID, label, conversation, GO_ON, hooks, spent, written)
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
          const conversation = yield* agents.open({ cwd, home: homes.home(label), resume: from, model }).pipe(
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          )
          const made: Kept = { conversation, scope, label }
          yield* Ref.update(kept, (map) => new Map(map).set(sessionID, made))
          return made
        })

      /**
       * One turn of a worker's child session, the one path every worker runs on (an external agent's turn, an
       * acp_agent start): admitted (holding through `hooks` until it is), on its kept conversation or a new one on the
       * login it is placed on, its reply streamed through `hooks.text`. A login whose home turns out to have no sign-in
       * is held for one and the turn placed again. A stop ends its conversation.
       */
      const runTurn = (sessionID: string, prompt: string, cwd: string, hooks: TurnHooks, asked: Option.Option<string>): Effect.Effect<Ran, AgentFailed> => {
        const once: Effect.Effect<Ran, AgentFailed> = Effect.gen(function* () {
          // The model asked of this turn, else the one asked of the child before: kept for its later turns.
          const before = yield* Ref.get(chosen)
          const model = Option.orElse(asked, () => Option.fromUndefinedOr(before.get(sessionID)))
          yield* Effect.forEach(Option.toArray(model), (one) => Ref.update(chosen, (all) => new Map(all).set(sessionID, one)), { discard: true })
          // The session is agy's from its first turn, on either start path (the subagent tool or acp_agent), held or not.
          yield* sessions.runsOn(sessionID, Option.none())
          const placed = yield* claim(sessionID, hooks)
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
           * One run of agy on the turn: `restart` after agy ended mid-turn, `deaths` in a row with no progress. When
           * agy ends again it is started again after a hold (5 s, 30 s, 2 min), on the same conversation loaded again
           * (else a new one, given the prompt again with a word that it was cut off). The child never errors for it:
           * only a fourth end in a row with no progress ends the turn, with a reply that says what is known.
           */
          const attempt = (restart: Option.Option<string>, deaths: number): Effect.Effect<Outcome, AgentFailed | NeedsSignIn> =>
            Effect.gen(function* () {
              const { conversation } = yield* conversationOf(sessionID, label, cwd, restart, model).pipe(
                Effect.catchTag("AgentExited", (exited) => Effect.fail(new AgentFailed({ message: exited.message }))),
              )
              const quota = yield* usage.quota
              yield* Effect.forEach(Option.toArray(conversation.tier), (tier) => usage.setQuota({ ...quota, tier }), { discard: true })
              yield* Ref.update(offered, (map) => new Map(map).set(label, conversation.models))
              yield* update(sessionID, { state: "running", model: conversation.model, conversation: Option.some(conversation.conversationId), login: Option.some(label), note: `working on ${label}` })
              yield* sessions.runsOn(sessionID, Option.liftPredicate(conversation.model, (one) => one !== ""))
              // The step runs on agy's model, named before anything is written: the child shows it as it runs.
              yield* Effect.forEach(Option.toArray(Option.liftPredicate(conversation.model, (one) => one !== "")), (one) => Option.match(hooks.model, { onNone: () => Effect.void, onSome: (name) => name(stepModelOf(one)) }), { discard: true })
              const text = Option.match(restart, {
                onNone: () => prompt,
                onSome: () => Option.getOrElse(Option.liftPredicate(CUT_OFF, () => conversation.resumed), () => `${prompt}\n\n${CUT_OFF}`),
              })
              const cellsBefore = yield* cellsOf(sessionID)
              const wroteBefore = yield* Ref.get(streamed)
              return yield* turns(sessionID, label, conversation, text, hooked, spent, written).pipe(
                Effect.tapErrorTag("AgentFailed", () => close(sessionID)),
                Effect.catchTag("AgentExited", (exited) =>
                  Effect.gen(function* () {
                    yield* close(sessionID)
                    yield* written.restarted(`agy exited before this call finished (${exited.message}); it is started again`)
                    const progressed = (yield* cellsOf(sessionID)) !== cellsBefore || (yield* Ref.get(streamed)) !== wroteBefore
                    const run = Option.getOrElse(Option.liftPredicate(1, () => progressed), () => deaths + 1)
                    if (run > backoff.length) {
                      const words = `agy stopped ${run} times in a row without progress, so this turn ends here; the lane may hold partial work. Its last end: ${exited.message}`
                      yield* hooked.text(words)
                      return Outcome.cases.Done.make({ text: words })
                    }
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
            Effect.catchTag("NeedsSignIn", () =>
              Effect.gen(function* () {
                yield* know(label, (was) => ({ ...was, signedOut: true, notRead: Option.some("the login needs a sign-in") }))
                yield* update(sessionID, { state: "latched", login: Option.none(), note: `agy login ${label} needs a sign-in; placing it again` })
                yield* wake
                return yield* runTurn(sessionID, prompt, cwd, hooks, model)
              }),
            ),
          )
        })
        return once.pipe(Effect.onInterrupt(() => close(sessionID)))
      }

      const finish = Effect.fn("AcpWorkers.finish")(function* (sessionID: string, state: "completed" | "error" | "cancelled", text: string) {
        const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
        // A start's one turn ends once: its first end is told, and a later one (a stop landing as its end is told) is not.
        const own = Option.filter(worker, (kept) => !kept.external)
        if (Option.isSome(own) && !(yield* Ref.modify(told, (ended) => [!ended.has(sessionID), new Set(ended).add(sessionID)]))) return
        yield* Effect.logInfo(`acp-agent: worker ${sessionID} ended ${state}`)
        yield* update(sessionID, { state, note: Option.getOrElse(Arr.head(text.split("\n")), () => "") })
        yield* wake
        yield* Effect.forEach(Option.toArray(own), (kept) => sessions.deliver({ parent: kept.parent, child: sessionID, description: kept.description, state, text }), { discard: true })
      })

      /** An acp_agent start's hold: the worker's row says it, and the start waits it out. */
      const rowHooks = (sessionID: string): TurnHooks => ({
        hold: (reason, until) =>
          Effect.gen(function* () {
            yield* update(sessionID, { note: reason })
            const now = yield* Clock.currentTimeMillis
            yield* Effect.sleep(Duration.millis(Math.max(until - now, 0)))
          }),
        text: () => Effect.void,
        // An acp_agent start has no host turn to write into: its transcript is the host's own (a known follow-up).
        reasoning: Option.none(),
        tool: Option.none(),
        model: Option.none(),
        usage: Option.none(),
      })

      /** An acp_agent start's one turn, on the same path; it hands its answer to the parent and ends its agy. */
      const work = (sessionID: string, input: StartInput, cwd: string) =>
        runTurn(sessionID, input.prompt, cwd, rowHooks(sessionID), input.model).pipe(
          Effect.flatMap(({ outcome }) =>
            Outcome.match(outcome, {
              Done: ({ text }) => finish(sessionID, "completed", text),
              Exhausted: ({ text }) => finish(sessionID, "error", text),
              Failed: ({ reason }) => finish(sessionID, "error", reason),
            }),
          ),
          Effect.catchTag("AgentFailed", (failed) => finish(sessionID, "error", `agy could not run: ${failed.message}`)),
          Effect.catchDefect((defect) => finish(sessionID, "error", `The agy worker failed: ${String(defect)}`)),
          Effect.onInterrupt(() => finish(sessionID, "cancelled", "Stopped.")),
          Effect.ensuring(close(sessionID)),
        )

      /**
       * One turn of the external agent "agy" (the host's subagent tool runs it): the same path as a start, its holds
       * the host's routing holds, its reply the child's. The conversation is kept for the child's next turn.
       */
      const turn = Effect.fn("AcpWorkers.turn")(function* (input: TurnInput) {
        const known = Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID))
        if (Option.isNone(known)) {
          const where = yield* sessions.info(input.sessionID).pipe(Effect.mapError((failed) => ({ message: failed.message })))
          yield* Ref.update(workers, (map) =>
            new Map(map).set(input.sessionID, {
              parent: Option.getOrElse(input.parent, () => ""),
              description: where.title,
              directory: where.directory,
              state: "latched",
              model: "agy",
              note: "starting agy",
              conversation: Option.none(),
              login: Option.none(),
              external: true,
            }),
          )
        }
        // A child the host's admit counted first is known by then, without its parent: the turn names it.
        if (Option.exists(known, (worker) => worker.parent === "") && Option.isSome(input.parent)) yield* update(input.sessionID, { parent: input.parent.value })
        yield* checkModel(input.model).pipe(Effect.mapError((refused) => ({ message: refused.message })))
        const cwd = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID)), (worker) => worker.directory), () => ".")
        const ran = yield* runTurn(input.sessionID, input.prompt, cwd, { hold: input.hold, text: input.text, reasoning: Option.fromUndefinedOr(input.reasoning), tool: Option.fromUndefinedOr(input.tool), model: Option.fromUndefinedOr(input.stepModel), usage: Option.fromUndefinedOr(input.stepUsage) }, input.model).pipe(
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
        const listed = () => Effect.map(Ref.get(offered), (map) => [...new Set([...map.values()].flat())])
        if ((yield* listed()).length === 0) {
          const labels = yield* homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          const knownNow = yield* Ref.get(known)
          const first = Arr.head(labels.filter((label) => !Option.exists(Option.fromUndefinedOr(knownNow.get(label)), (was) => was.signedOut)))
          yield* Effect.forEach(Option.toArray(first), (label) => Effect.flatMap(cli.models(homes.home(label)), (models) => Ref.update(offered, (map) => new Map(map).set(label, models))), { discard: true })
        }
        const all = yield* listed()
        if (all.length > 0 && !all.includes(asked.value)) return yield* new SessionFailed({ message: `agy offers no model "${asked.value}". It offers: ${all.join(", ")}.` })
      })

      const start = Effect.fn("AcpWorkers.start")(function* (input: StartInput) {
        yield* checkModel(input.model)
        const child = yield* sessions.child(input.parent, input.description, input.cwd)
        // The answer says what the worker meets now, from what is known (no read: a start answers at once);
        // the worker itself is placed when it runs (claim), after the reads that are due.
        // One start answers at a time, its worker counted before the next one's answer: five starts at once answer
        // four running and the fifth latched, as the list shows them.
        const decision = yield* answering.withPermits(1)(
          Effect.tap(foresee, (decided) =>
            Ref.update(workers, (map) =>
              new Map(map).set(child.sessionID, {
                parent: input.parent,
                description: input.description,
                directory: child.directory,
                state: "latched",
                model: "agy",
                note: Admission.match(decided, { Admitted: () => "starting agy", Held: (held) => held.reason }),
                conversation: Option.none(),
                login: Option.none(),
                external: false,
              }),
            ),
          ),
        )
        const started = Admission.match(decision, {
          Admitted: (): Started => running(startWords(child.sessionID), child.sessionID),
          Held: (held): Started => ({ sessionID: child.sessionID, status: "latched", output: latchWords(child.sessionID, held), until: Option.fromUndefinedOr(held.until) }),
        })
        yield* FiberMap.run(fibers, child.sessionID, work(child.sessionID, input, child.directory))
        return started
      })

      const stop = Effect.fn("AcpWorkers.stop")(function* (parent: string, sessionID: string) {
        const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
        if (Option.isNone(worker) || worker.value.parent !== parent) return `No agy worker ${sessionID} of this session.`
        yield* FiberMap.remove(fibers, sessionID)
        return `Stopped agy worker ${sessionID}; its agy process is gone.`
      })

      const list = Effect.fn("AcpWorkers.list")(function* (parent: string) {
        const map = yield* Ref.get(workers)
        return Array.from(map.entries())
          .filter(([, worker]) => worker.parent === parent)
          .map(([sessionID, worker]) => ({ sessionID, description: worker.description, state: worker.state, model: worker.model, note: worker.note }))
      })

      const owns = (call: Call) =>
        Ref.get(workers).pipe(Effect.map((map) => Array.from(map.values()).some((worker) => Option.contains(worker.conversation, call.conversationId))))

      const answer = Effect.fn("AcpWorkers.answer")(function* (call: Call) {
        const map = yield* Ref.get(workers)
        const owner = Arr.findFirst(Array.from(map.entries()), ([, worker]) => Option.contains(worker.conversation, call.conversationId))
        if (Option.isNone(owner)) return { id: call.id, ok: false, text: "This cell belongs to no running agy worker." }
        yield* Ref.update(cellCalls, (all) => new Map(all).set(owner.value[0], (all.get(owner.value[0]) ?? 0) + 1))
        const ran = yield* cells.run(owner.value[0], call.code)
        // The cell's call in the child's transcript ends with what it answered and the kernel's record of its calls.
        const scribe = Option.fromUndefinedOr((yield* Ref.get(scribes)).get(owner.value[0]))
        yield* Effect.forEach(Option.toArray(scribe), (written) => written.cell(call.code, ran), { discard: true })
        return { id: call.id, ok: ran.ok, text: ran.text }
      })

      /** A read of what is due, in the background: a report never waits on agy. */
      const freshen = FiberSet.run(background, refresh(Option.none())).pipe(Effect.asVoid)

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
            const others = Array.from(map.entries()).filter(([id]) => id !== sessionID).map(([, worker]) => worker)
            const decided = admit({
              now: yield* Clock.currentTimeMillis,
              running: others.filter(active).length + others.filter((worker) => worker.state === "latched").length,
              logins: yield* views,
              place: config.place,
              pace: even.pace,
            })
            const note = Admission.match(decided, { Admitted: () => "starting agy", Held: (held) => held.reason })
            yield* Ref.update(workers, (all) =>
              new Map(all).set(sessionID, Option.match(had, {
                onNone: (): Worker => ({
                  parent: "",
                  description: Option.match(where, { onNone: () => "", onSome: (info) => info.title }),
                  directory: Option.match(where, { onNone: () => ".", onSome: (info) => info.directory }),
                  state: "latched",
                  model: "agy",
                  note,
                  conversation: Option.none(),
                  login: Option.none(),
                  external: true,
                }),
                onSome: (worker): Worker => ({ ...worker, state: "latched", note }),
              })),
            )
            return decided
          }),
        )
        if (decision._tag === "Admitted") return Option.none()
        const now = yield* Clock.currentTimeMillis
        return Option.some({ reason: decision.reason, until: Math.max(Option.getOrElse(Option.fromUndefinedOr(decision.until), () => now + QUOTA_RECHECK_MS), now + 1_000) })
      })

      /** The child was stopped, removed or archived: its kept agy ends, and a start admitted that never ran is withdrawn. */
      const release = (sessionID: string) =>
        Effect.andThen(
          close(sessionID),
          Effect.gen(function* () {
            const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
            if (!Option.exists(worker, (kept) => kept.state === "latched")) return
            yield* update(sessionID, { state: "cancelled", note: "Stopped." })
            yield* wake
          }),
        )

      return Workers.of({ start, turn, stop, admit: admitChild, checkModel, release, list, owns, answer, lines, accounts })
    }),
  )
