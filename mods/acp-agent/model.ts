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
// sign-in every SIGN_IN_TICK_MS), and once more at once after a turn used up
// its quota. A reading is kept in memory, and the
// pool's report and panel answer from it without waiting.
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, FiberMap, FiberSet, Layer, Option, Ref, Schema, Scope, Semaphore } from "effect"
import { KNOWLTON, type Place } from "@dotfiles/decider/sabbath"
import { admit, Admission, QUOTA_RECHECK_MS } from "./admission.ts"
import { type Account, accountsOf, type Login, pacedGroup, READ_EVERY_MS, reportLines, SIGN_IN_TICK_MS, type Window } from "./logins.ts"
import { type AgentFailed, AgyCli, type NeedsSignIn, Agents, Cells, EvenPace, type Conversation, LoginHomes, PoolQuota, Sessions, type SessionFailed, type TurnEnd, UsageLog, UsageRead } from "./service.ts"
import type { Call, Reply } from "./spool.ts"
import { Outcome, outcomeOf, tokensOf } from "./turn.ts"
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
}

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

/** The tokens a turn's prompts used. */
interface Spent {
  readonly input: number
  readonly output: number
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
}

/** One turn of the external agent: the child session, its parent, the prompt, and the host's channels. */
export interface TurnInput {
  readonly sessionID: string
  readonly parent: Option.Option<string>
  readonly prompt: string
  readonly text: (delta: string) => Effect.Effect<void>
  readonly hold: (reason: string, until: number) => Effect.Effect<void>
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
    readonly turn: (input: TurnInput) => Effect.Effect<{ readonly inputTokens: number; readonly outputTokens: number }, { readonly message: string }>
    readonly stop: (parent: string, sessionID: string) => Effect.Effect<string>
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

/** How the workers are configured: the place whose Sabbath holds them. */
export interface Config {
  readonly place: Place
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
      const even = yield* EvenPace
      const workers = yield* Ref.make(new Map<string, Worker>())
      const known = yield* Ref.make(new Map<string, Known>())
      const fibers = yield* FiberMap.make<string>()
      const kept = yield* Ref.make(new Map<string, Kept>())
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
                // One that needs a sign-in is read every tick: a sign-in made in another process tells nothing else.
                const every = Option.getOrElse(Option.liftPredicate(SIGN_IN_TICK_MS, () => was.signedOut), () => READ_EVERY_MS)
                const due = Option.contains(force, label) || Option.match(was.attempted, { onNone: () => true, onSome: (at) => now - at >= every })
                if (!due) return
                yield* know(label, (known) => ({ ...known, attempted: Option.some(now) }))
                const read = yield* cli.usage(homes.home(label))
                const at = yield* Clock.currentTimeMillis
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
      const turns = (sessionID: string, label: string, conversation: Conversation, text: string, hooks: TurnHooks, spent: Ref.Ref<Spent>): Effect.Effect<Outcome, AgentFailed> =>
        Effect.gen(function* () {
          const end = yield* conversation.prompt(text, hooks.text)
          yield* count(sessionID, conversation, end)
          yield* Effect.forEach(Option.toArray(end.usage), (said) => Ref.update(spent, (was) => ({ input: was.input + tokensOf(said).input, output: was.output + tokensOf(said).output })), { discard: true })
          const outcome = outcomeOf(end.stopReason, end.text, end.error, yield* Clock.currentTimeMillis)
          if (outcome._tag !== "Exhausted") return outcome
          yield* exhausted(sessionID, label, outcome, hooks)
          return yield* turns(sessionID, label, conversation, GO_ON, hooks, spent)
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

      /** The child's agy conversation: the one kept from its last turn, else a new one on `label`, kept for its next. */
      const conversationOf = (sessionID: string, label: string, cwd: string): Effect.Effect<Kept, AgentFailed | NeedsSignIn> =>
        Effect.gen(function* () {
          const had = Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID))
          if (Option.isSome(had)) return had.value
          const scope = yield* Scope.make()
          const conversation = yield* agents.open({ cwd, home: homes.home(label) }).pipe(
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
      const runTurn = (sessionID: string, prompt: string, cwd: string, hooks: TurnHooks): Effect.Effect<Ran, AgentFailed> => {
        const once: Effect.Effect<Ran, AgentFailed> = Effect.gen(function* () {
          const placed = yield* claim(sessionID, hooks)
          const label = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(kept)).get(sessionID)), (one) => one.label), () => placed)
          yield* pool.started(sessionID)
          const turn = Effect.gen(function* () {
            const { conversation } = yield* conversationOf(sessionID, label, cwd)
            const quota = yield* usage.quota
            yield* Effect.forEach(Option.toArray(conversation.tier), (tier) => usage.setQuota({ ...quota, tier }), { discard: true })
            yield* update(sessionID, { model: conversation.model, conversation: Option.some(conversation.conversationId), login: Option.some(label), note: `working on ${label}` })
            const spent = yield* Ref.make<Spent>({ input: 0, output: 0 })
            const outcome = yield* turns(sessionID, label, conversation, prompt, hooks, spent).pipe(Effect.tapError(() => close(sessionID)))
            return { outcome, spent: yield* Ref.get(spent) }
          })
          return yield* turn.pipe(
            Effect.ensuring(Effect.andThen(pool.ended(sessionID), wake)),
            Effect.catchTag("NeedsSignIn", () =>
              Effect.gen(function* () {
                yield* know(label, (was) => ({ ...was, signedOut: true, notRead: Option.some("the login needs a sign-in") }))
                yield* update(sessionID, { state: "latched", login: Option.none(), note: `agy login ${label} needs a sign-in; placing it again` })
                yield* wake
                return yield* runTurn(sessionID, prompt, cwd, hooks)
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
      })

      /** An acp_agent start's one turn, on the same path; it hands its answer to the parent and ends its agy. */
      const work = (sessionID: string, input: StartInput, cwd: string) =>
        runTurn(sessionID, input.prompt, cwd, rowHooks(sessionID)).pipe(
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
        const cwd = Option.getOrElse(Option.map(Option.fromUndefinedOr((yield* Ref.get(workers)).get(input.sessionID)), (worker) => worker.directory), () => ".")
        const ran = yield* runTurn(input.sessionID, input.prompt, cwd, { hold: input.hold, text: input.text }).pipe(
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
        return { inputTokens: ran.spent.input, outputTokens: ran.spent.output }
      })

      const start = Effect.fn("AcpWorkers.start")(function* (input: StartInput) {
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
        const ran = yield* cells.run(owner.value[0], call.code)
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

      return Workers.of({ start, turn, stop, release: close, list, owns, answer, lines, accounts })
    }),
  )
