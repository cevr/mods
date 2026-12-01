// The agy workers: a start answers at once with the worker's child session;
// the worker then runs in the background, held (latched) while the Sabbath,
// agy's quota or the cap of CAP workers holds it, over ACP in its lane, its
// one tool the code cell bound to its child session. Its last answer goes to
// the parent as a background result; a stop ends its agy process group. Each
// turn's tokens and model go to the usage record, and a turn that finds the
// quota used up holds the worker until the reset, then goes on.
import { Array as Arr, Clock, Context, Duration, Effect, FiberMap, Layer, Option, Ref, Schema, Semaphore } from "effect"
import { KNOWLTON, type Place } from "@dotfiles/decider/sabbath"
import { admit, Admission, CAP, QUOTA_RECHECK_MS } from "./admission.ts"
import { type AgentFailed, Agents, Cells, type Conversation, PoolQuota, Sessions, type SessionFailed, type TurnEnd, UsageLog } from "./service.ts"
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
}

/** The agy workers. */
export class Workers extends Context.Service<
  Workers,
  {
    readonly start: (input: StartInput) => Effect.Effect<Started, SessionFailed>
    readonly stop: (parent: string, sessionID: string) => Effect.Effect<string>
    readonly list: (parent: string) => Effect.Effect<ReadonlyArray<Row>>
    readonly answer: (call: Call) => Effect.Effect<Reply>
    readonly line: Effect.Effect<Option.Option<string>>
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
      const workers = yield* Ref.make(new Map<string, Worker>())
      const fibers = yield* FiberMap.make<string>()
      const slots = yield* Semaphore.make(CAP)

      const update = (sessionID: string, change: Partial<Worker>) =>
        Ref.update(workers, (map) =>
          Option.match(Option.fromUndefinedOr(map.get(sessionID)), {
            onNone: () => map,
            onSome: (worker) => new Map(map).set(sessionID, { ...worker, ...change }),
          }),
        )

      const busy = Effect.map(Ref.get(workers), (map) => Array.from(map.values()).filter((worker) => worker.state === "running" || worker.state === "held").length)

      const decide = Effect.fn("AcpWorkers.decide")(function* () {
        const quota = yield* usage.quota
        return admit({ now: yield* Clock.currentTimeMillis, running: yield* busy, quotaUntil: Option.fromUndefinedOr(quota.outUntil), place: config.place })
      })

      /** Wait while the Sabbath or the quota holds; the cap is the slots' to hold. */
      const waitOpen: Effect.Effect<void> = Effect.gen(function* () {
        const decision = yield* decide()
        if (decision._tag === "Held" && decision.hold !== "cap") {
          const now = yield* Clock.currentTimeMillis
          const until = Option.getOrElse(Option.fromUndefinedOr(decision.until), () => now + QUOTA_RECHECK_MS)
          yield* Effect.sleep(Duration.millis(Math.max(until - now, 1_000)))
          return yield* waitOpen
        }
      })

      const count = Effect.fn("AcpWorkers.count")(function* (sessionID: string, conversation: Conversation, end: TurnEnd) {
        const at = yield* Clock.currentTimeMillis
        yield* Effect.forEach(Option.toArray(end.usage), (said) => usage.add({ at, sessionID, model: conversation.model, tokens: tokensOf(said) }), { discard: true })
      })

      const exhausted = Effect.fn("AcpWorkers.exhausted")(function* (sessionID: string, outcome: Extract<Outcome, { _tag: "Exhausted" }>) {
        const now = yield* Clock.currentTimeMillis
        const until = Option.getOrElse(Option.fromUndefinedOr(outcome.resetAt), () => now + QUOTA_RECHECK_MS)
        const quota = yield* usage.quota
        yield* usage.setQuota({ ...quota, outUntil: until, lastReset: until })
        yield* pool.record(outcome.text)
        yield* update(sessionID, { state: "held", note: "agy's quota is used up; held until its reset" })
        yield* Effect.sleep(Duration.millis(Math.max(until - now, 1_000)))
        yield* waitOpen
        yield* update(sessionID, { state: "running", note: "quota back; going on" })
      })

      /** Prompt until a turn ends done or failed; a quota end holds, then prompts GO_ON. */
      const turns = (sessionID: string, conversation: Conversation, text: string): Effect.Effect<Outcome, AgentFailed> =>
        Effect.gen(function* () {
          const end = yield* conversation.prompt(text)
          yield* count(sessionID, conversation, end)
          const outcome = outcomeOf(end.stopReason, end.text, end.error, yield* Clock.currentTimeMillis)
          if (outcome._tag !== "Exhausted") return outcome
          yield* exhausted(sessionID, outcome)
          return yield* turns(sessionID, conversation, GO_ON)
        })

      const finish = Effect.fn("AcpWorkers.finish")(function* (sessionID: string, state: "completed" | "error" | "cancelled", text: string) {
        const worker = Option.fromUndefinedOr((yield* Ref.get(workers)).get(sessionID))
        yield* Effect.logInfo(`acp-agent: worker ${sessionID} ended ${state}`)
        yield* update(sessionID, { state, note: Option.getOrElse(Arr.head(text.split("\n")), () => "") })
        yield* pool.ended(sessionID)
        yield* Effect.forEach(Option.toArray(worker), (kept) => sessions.deliver({ parent: kept.parent, child: sessionID, description: kept.description, state, text }), { discard: true })
      })

      const work = (sessionID: string, input: StartInput, cwd: string) =>
        Effect.gen(function* () {
          yield* waitOpen
          yield* slots.withPermits(1)(
            Effect.scoped(
              Effect.gen(function* () {
                yield* update(sessionID, { state: "running", note: "starting agy" })
                yield* pool.started(sessionID)
                const conversation = yield* agents.open({ cwd })
                const quota = yield* usage.quota
                yield* Effect.forEach(Option.toArray(conversation.tier), (tier) => usage.setQuota({ ...quota, tier }), { discard: true })
                yield* update(sessionID, { model: conversation.model, conversation: Option.some(conversation.conversationId), note: "working" })
                const outcome = yield* turns(sessionID, conversation, input.prompt)
                yield* Outcome.match(outcome, {
                  Done: ({ text }) => finish(sessionID, "completed", text),
                  Exhausted: ({ text }) => finish(sessionID, "error", text),
                  Failed: ({ reason }) => finish(sessionID, "error", reason),
                })
              }),
            ),
          )
        }).pipe(
          Effect.catchTag("AgentFailed", (failed) => finish(sessionID, "error", `agy could not run: ${failed.message}`)),
          Effect.catchDefect((defect) => finish(sessionID, "error", `The agy worker failed: ${String(defect)}`)),
          Effect.onInterrupt(() => finish(sessionID, "cancelled", "Stopped.")),
        )

      const start = Effect.fn("AcpWorkers.start")(function* (input: StartInput) {
        const child = yield* sessions.child(input.parent, input.description, input.cwd)
        const cwd = child.directory
        const decision = yield* decide()
        const started = Admission.match(decision, {
          Admitted: (): Started => running(startWords(child.sessionID), child.sessionID),
          Held: (held): Started => ({ sessionID: child.sessionID, status: "latched", output: latchWords(child.sessionID, held), until: Option.fromUndefinedOr(held.until) }),
        })
        yield* Ref.update(workers, (map) =>
          new Map(map).set(child.sessionID, {
            parent: input.parent,
            description: input.description,
            state: started.status,
            model: "agy",
            note: Admission.match(decision, { Admitted: () => "starting agy", Held: (held) => held.reason }),
            conversation: Option.none(),
          }),
        )
        yield* FiberMap.run(fibers, child.sessionID, work(child.sessionID, input, cwd))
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

      const answer = Effect.fn("AcpWorkers.answer")(function* (call: Call) {
        const map = yield* Ref.get(workers)
        const owner = Arr.findFirst(Array.from(map.entries()), ([, worker]) => Option.contains(worker.conversation, call.conversationId))
        if (Option.isNone(owner)) return { id: call.id, ok: false, text: "This cell belongs to no running agy worker." }
        const ran = yield* cells.run(owner.value[0], call.code)
        return { id: call.id, ok: ran.ok, text: ran.text }
      })

      /** The report's agy line, once a turn was counted or a quota seen; none before. */
      const line = Effect.gen(function* () {
        const counted = yield* usage.turns
        const quota = yield* usage.quota
        const now = yield* Clock.currentTimeMillis
        const seen = counted.length > 0 || Object.keys(quota).length > 0
        return Option.map(Option.liftPredicate(quota, () => seen), (said) => reportLine(counted, said, now))
      })

      return Workers.of({ start, stop, list, answer, line })
    }),
  )
