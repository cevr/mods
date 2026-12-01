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
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, FiberMap, FiberSet, Layer, Option, Ref, Schema, Semaphore } from "effect"
import { KNOWLTON, type Place } from "@dotfiles/decider/sabbath"
import { admit, Admission, QUOTA_RECHECK_MS } from "./admission.ts"
import { type Account, accountsOf, type Login, pacedGroup, READ_EVERY_MS, reportLines, SIGN_IN_TICK_MS, type Window } from "./logins.ts"
import { type AgentFailed, AgyCli, Agents, Cells, EvenPace, type Conversation, LoginHomes, PoolQuota, Sessions, type SessionFailed, type TurnEnd, UsageLog, UsageRead } from "./service.ts"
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
    readonly stop: (parent: string, sessionID: string) => Effect.Effect<string>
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
      const background = yield* FiberSet.make()
      // One placement at a time, so two starts never both take the last room; one read round at a time.
      const gate = yield* Semaphore.make(1)
      const reading = yield* Semaphore.make(1)
      // Completed (and replaced) each time a worker ends or a login changes, so a held start looks again.
      const freed = yield* Ref.make(yield* Deferred.make<void>())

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

      /** The decision on what is known now, with no read. */
      const judge = Effect.gen(function* () {
        return admit({ now: yield* Clock.currentTimeMillis, running: yield* busy, logins: yield* views, place: config.place, pace: even.pace })
      })

      /** The decision after reading the logins' usage that is due. */
      const decide = Effect.andThen(refresh(Option.none()), judge)

      /** Wait until the worker is admitted, then take its login and a running slot in one step; the login's label. */
      const claim = (sessionID: string): Effect.Effect<string> =>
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
          const until = Option.getOrElse(Option.fromUndefinedOr(decision.until), () => now + QUOTA_RECHECK_MS)
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(Math.max(until - now, 1_000))), Deferred.await(waiting))
          return yield* claim(sessionID)
        })

      const count = Effect.fn("AcpWorkers.count")(function* (sessionID: string, conversation: Conversation, end: TurnEnd) {
        const at = yield* Clock.currentTimeMillis
        yield* Effect.forEach(Option.toArray(end.usage), (said) => usage.add({ at, sessionID, model: conversation.model, tokens: tokensOf(said) }), { discard: true })
      })

      const exhausted = Effect.fn("AcpWorkers.exhausted")(function* (sessionID: string, label: string, outcome: Extract<Outcome, { _tag: "Exhausted" }>) {
        const now = yield* Clock.currentTimeMillis
        const until = Option.getOrElse(Option.fromUndefinedOr(outcome.resetAt), () => now + QUOTA_RECHECK_MS)
        const quota = yield* usage.quota
        yield* usage.setQuota({ ...quota, outUntil: until, lastReset: until })
        yield* know(label, (was) => ({ ...was, exhaustedUntil: Option.some(until) }))
        yield* pool.record(outcome.text)
        yield* update(sessionID, { state: "held", note: `agy's quota on ${label} is used up; held until its reset` })
        // The share and refresh time as agy says them now, at once, whatever the last read's age.
        yield* refresh(Option.some(label))
        yield* Effect.sleep(Duration.millis(Math.max(until - now, 1_000)))
        yield* update(sessionID, { state: "running", note: "quota back; going on" })
      })

      /** Prompt until a turn ends done or failed; a quota end holds, then prompts GO_ON. */
      const turns = (sessionID: string, label: string, conversation: Conversation, text: string): Effect.Effect<Outcome, AgentFailed> =>
        Effect.gen(function* () {
          const end = yield* conversation.prompt(text)
          yield* count(sessionID, conversation, end)
          const outcome = outcomeOf(end.stopReason, end.text, end.error, yield* Clock.currentTimeMillis)
          if (outcome._tag !== "Exhausted") return outcome
          yield* exhausted(sessionID, label, outcome)
          return yield* turns(sessionID, label, conversation, GO_ON)
        })

      const finish = Effect.fn("AcpWorkers.finish")(function* (sessionID: string, state: "completed" | "error" | "cancelled", text: string) {
        const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
        yield* Effect.logInfo(`acp-agent: worker ${sessionID} ended ${state}`)
        yield* update(sessionID, { state, note: Option.getOrElse(Arr.head(text.split("\n")), () => "") })
        yield* pool.ended(sessionID)
        yield* wake
        yield* Effect.forEach(Option.toArray(worker), (kept) => sessions.deliver({ parent: kept.parent, child: sessionID, description: kept.description, state, text }), { discard: true })
      })

      /** One run on a placed login; a home with no sign-in holds that login and places the worker again. */
      const attempt = (sessionID: string, input: StartInput, cwd: string): Effect.Effect<void, AgentFailed> =>
        Effect.gen(function* () {
          const label = yield* claim(sessionID)
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* pool.started(sessionID)
              const conversation = yield* agents.open({ cwd, home: homes.home(label) })
              const quota = yield* usage.quota
              yield* Effect.forEach(Option.toArray(conversation.tier), (tier) => usage.setQuota({ ...quota, tier }), { discard: true })
              yield* update(sessionID, { model: conversation.model, conversation: Option.some(conversation.conversationId), note: `working on ${label}` })
              const outcome = yield* turns(sessionID, label, conversation, input.prompt)
              yield* Outcome.match(outcome, {
                Done: ({ text }) => finish(sessionID, "completed", text),
                Exhausted: ({ text }) => finish(sessionID, "error", text),
                Failed: ({ reason }) => finish(sessionID, "error", reason),
              })
            }),
          ).pipe(
            Effect.catchTag("NeedsSignIn", () =>
              Effect.gen(function* () {
                yield* know(label, (was) => ({ ...was, signedOut: true, notRead: Option.some("the login needs a sign-in") }))
                yield* pool.ended(sessionID)
                yield* update(sessionID, { state: "latched", login: Option.none(), note: `agy login ${label} needs a sign-in; placing it again` })
                yield* wake
                return yield* attempt(sessionID, input, cwd)
              }),
            ),
          )
        })

      const work = (sessionID: string, input: StartInput, cwd: string) =>
        attempt(sessionID, input, cwd).pipe(
          Effect.catchTag("AgentFailed", (failed) => finish(sessionID, "error", `agy could not run: ${failed.message}`)),
          Effect.catchDefect((defect) => finish(sessionID, "error", `The agy worker failed: ${String(defect)}`)),
          Effect.onInterrupt(() => finish(sessionID, "cancelled", "Stopped.")),
        )

      const start = Effect.fn("AcpWorkers.start")(function* (input: StartInput) {
        const child = yield* sessions.child(input.parent, input.description, input.cwd)
        // The answer says what the worker meets now, from what is known (no read: a start answers at once);
        // the worker itself is placed when it runs (claim), after the reads that are due.
        const decision = yield* judge
        const started = Admission.match(decision, {
          Admitted: (): Started => running(startWords(child.sessionID), child.sessionID),
          Held: (held): Started => ({ sessionID: child.sessionID, status: "latched", output: latchWords(child.sessionID, held), until: Option.fromUndefinedOr(held.until) }),
        })
        yield* Ref.update(workers, (map) =>
          new Map(map).set(child.sessionID, {
            parent: input.parent,
            description: input.description,
            state: "latched",
            model: "agy",
            note: Admission.match(decision, { Admitted: () => "starting agy", Held: (held) => held.reason }),
            conversation: Option.none(),
            login: Option.none(),
          }),
        )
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

      return Workers.of({ start, stop, list, owns, answer, lines, accounts })
    }),
  )
