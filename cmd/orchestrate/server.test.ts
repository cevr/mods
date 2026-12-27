// @reads all
// @reads-reason computed read at cmd/orchestrate/server.test.ts: readFileSync(file) of each module the plugin imports
// The plugin seam: the composition root on a stand-in host, with every
// outside system a test layer. It checks what OpenCode sees: the rewritten
// subagent input, the refusals' words, a latched call's answer and its
// opening, the call log's lines, the compaction prompt and the agents'
// windows. tests/prime-latch.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { Array as Arr, Clock, DateTime, Deferred, Effect, Fiber, FiberSet, Layer, Match, Option, Predicate, Queue, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { RESTART_NOTICE } from "@dotfiles/opencode-orchestrate/restart-hold"
import { Hold, Phase } from "../../mods/kernel/child-lifecycle.ts"
import { RowFact } from "../../mods/kernel/child-row.ts"
import type { OwnerAnswer } from "../../mods/kernel/opencode/child-row.ts"
import { MarkRead } from "../../mods/wake/latch.ts"
import { type Latch, type LatchAsk, Opened } from "@dotfiles/opencode-wake/latch"
import { type CallLine, FAST_AS_ASKED } from "@dotfiles/opencode-orchestrate/call-line"
import { KEEP, ROLE_WINDOW, WINDOW } from "@dotfiles/opencode-orchestrate/compaction"
import * as CallLogTest from "@dotfiles/opencode-orchestrate/memory/call-log"
import * as CodexAdmissionTest from "@dotfiles/opencode-orchestrate/memory/codex-admission"
import * as HostKeepTest from "@dotfiles/opencode-orchestrate/memory/host-keep"
import * as ModelsTest from "@dotfiles/opencode-orchestrate/memory/models"
import * as PoolPaceTest from "@dotfiles/opencode-orchestrate/memory/pool-pace"
import * as SessionsTest from "@dotfiles/opencode-orchestrate/memory/sessions"
import * as SkillTest from "@dotfiles/opencode-orchestrate/memory/skill"
import { DRIFT_MARK } from "@dotfiles/opencode-orchestrate/skill-drift"
import * as OpenCodeLatches from "@dotfiles/opencode-orchestrate/opencode/latches"
import { type Holds, MARK, NO_HOLDS, type Run } from "@dotfiles/opencode-orchestrate/idle"
import { NOTHING_HELD } from "@dotfiles/opencode-orchestrate/ledger"
import * as StepLogTest from "@dotfiles/opencode-orchestrate/memory/step-log"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as MainLineTest from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import { PLAN, SKILL_SEEN } from "@dotfiles/opencode-orchestrate/run-docs"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import { FLEET_DESCRIPTION, FleetOutcome } from "@dotfiles/opencode-orchestrate/fleet"
import { RECHECK_MS, verdictLayer, Verdicts } from "@dotfiles/opencode-orchestrate/model"
import * as OpenCodePoolPace from "@dotfiles/opencode-orchestrate/opencode/pool-pace"
import * as OpenCodeRuns from "@dotfiles/opencode-orchestrate/opencode/runs"
import * as OpenCodeSteer from "@dotfiles/opencode-orchestrate/opencode/steer"
import { parseModel, type Pace } from "@dotfiles/opencode-orchestrate/pace"
import { definitions, ORCHESTRATOR, orchestrator, ROLES } from "@dotfiles/opencode-orchestrate/role"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { rest } from "@dotfiles/opencode-orchestrate/sabbath"
import { type Offered, Remind, RootHolds } from "@dotfiles/opencode-orchestrate/service"
import Orchestrate, { CODEX_BUDGET, DEFAULT_LEDGER_BINARY, Options, SKILL_DIR, SUBAGENTS, type StepHostSession, stepSessionOf, memoryLedgerOn, withTaskFork } from "./server.ts"
import { hangGuard, stamp } from "../../tests/hang-guard.ts"
import { CHAIN, linesUnder, SECTIONS, storedHeading } from "../../mods/log-view/checkpoint-grammar.ts"

/** This test file's folder. */
const HERE = import.meta.dir


/** Friday 30 October 2026, 19:00 in Knowlton (EDT): after sunset, in the Sabbath. */
const FRIDAY_EVENING = "2026-10-30T23:00:00Z"
/** Wednesday 4 November 2026, 10:00 in Knowlton. */
const WEDNESDAY = "2026-11-04T15:00:00Z"
const SABBATH = /^It is the Sabbath; agent work resumes at Oct 31, 2026, 5:\d{2}:\d{2} PM EDT \(15 min after sunset, Knowlton, QC\)\.$/

type Host = Parameters<(typeof Orchestrate)["effect"]>[0]
type Hook = (event: Record<string, unknown>) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>

/** The outside systems' state for one test. */
interface World {
  readonly sessions?: Readonly<Record<string, SessionsTest.Session>>
  readonly childModels?: Readonly<Record<string, NonNullable<World["model"]>>>
  readonly pool?: Readonly<Record<string, Pace>>
  /** The pool's `pace` RPC itself, in place of `pool`'s answers: one that fails, hangs or answers no pace. */
  readonly poolAsk?: OpenCodePoolPace.Ask
  /** The providers the pool is told a new agent started on, in order. */
  readonly started?: Array<string>
  readonly codex?: (model: string, role: string) => Pace | undefined
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly variants?: ReadonlyArray<string>
  /** Other models the host offers, such as the Codex fallback's. */
  readonly others?: ReadonlyArray<Offered>
  /** The wakes' refusal of every latch (no wakes plugin, say); absent, they keep each one. */
  readonly refuse?: string
  /** The latches the wakes kept, in order. */
  readonly kept?: Array<LatchAsk & { readonly child: string }>
  readonly readStart?: (child: string) => ReadonlyArray<OwnerAnswer>
  /** The units each session started steps of, as the call log keeps them. */
  readonly steps?: Readonly<Record<string, ReadonlyArray<string>>>
  /** The runs the status plugin answers. */
  readonly runs?: ReadonlyArray<Run>
  /** What the other plugins hold, by session. */
  readonly holds?: Readonly<Record<string, Holds>>
  /** The host refuses every nudge with this. */
  readonly refuseNudge?: string
  /** The orchestrate skill's history; absent, no version can be read. */
  readonly skill?: SkillTest.MemorySkill
  /** The runs' documents on the ledger (each run's seen skill version and plan among them); none by default. */
  readonly docs?: RunDocsTest.Store
  /** The verified targets the plugin asked to record. */
  readonly fleet?: Array<FleetTest.Asked>
  /** What recording each of them answers; `Off` (nothing said) when not named. */
  readonly fleetOutcome?: (asked: FleetTest.Asked) => FleetOutcome
  /** The directories that are checkouts of the fleet's repository; every one when not named. */
  readonly fleetCovers?: (directory: string) => Option.Option<boolean>
  /** What the host's compaction keep.tokens is for a session; the host's 15,000 when not named. */
  readonly hostKeep?: HostKeepTest.TailTokens
}

/** A tool as the host's tool editor hands it out: only what the plugin touches. */
interface EditedTool {
  execute: (input: unknown, context: unknown) => Effect.Effect<{ readonly output?: unknown; readonly content?: unknown; readonly metadata?: unknown }, unknown>
  output?: Schema.Codec<unknown, unknown>
}

/** What the stand-in subagent tool was run with. */
interface Ran {
  readonly input: Record<string, unknown>
  readonly context: Record<string, unknown>
}

/** A mutable agent as the host's editor hands it out: only what the plugin touches. */
interface EditedAgent {
  id: string
  mode: string
  hidden?: boolean
  description?: string
  system?: string
  permissions: Array<unknown>
  request: { settings: { compactionWindow?: number; cacheTTL?: string } }
}

/** The step `call` gives a role's start that names none; a test about steps names another unit. */
const STEP = { run: "given", unit: "given-by-the-harness", round: 1 }
const ROLE_STARTS = new Set(["implementor", "verifier", "orchestrate-implementor", "orchestrate-verifier", "orchestrate-reviewer"])
const readAsk = Schema.decodeUnknownOption(Schema.Struct({ agent: Schema.optionalKey(Schema.String), sessionID: Schema.optionalKey(Schema.String), step: Schema.optionalKey(Schema.Unknown) }))
const hasGivenStep = Schema.is(Schema.Struct({ step: Schema.Struct({ unit: Schema.Literal(STEP.unit) }) }))

interface HostEvent {
  readonly type: string
  readonly data: object
  readonly id?: string
}

/**
 * The plugin started on a stand-in host: its hooks, the agent transform it
 * registered, and the call log's lines.
 */
const start = (options: Record<string, unknown>, world: World = {}) =>
  Effect.gen(function* () {
    const lines: Array<CallLine> = []
    const hooks: Record<string, Array<Hook>> = {}
    const transforms: Array<(editor: unknown) => void> = []
    const toolTransforms: Array<(editor: unknown) => void> = []
    const rpc: Record<string, Record<string, (input: unknown) => Effect.Effect<unknown>>> = {}
    // The host's event stream, which the test publishes into: each subscriber of the event's type hears it, as the
    // host's subscriptions do, and the publish returns once every one of them handled it.
    const subscribers: Array<{ readonly types: ReadonlySet<string>; readonly queue: Queue.Queue<{ readonly event: HostEvent; readonly handled: Deferred.Deferred<true> }> }> = []
    const tasks = yield* FiberSet.make()
    const publish = Effect.fnUntraced(function* (event: HostEvent) {
      const hearing = subscribers.filter((subscriber) => subscriber.types.size === 0 || subscriber.types.has(event.type))
      const handled = yield* Effect.forEach(hearing, (subscriber) =>
        Effect.flatMap(Deferred.make<true>(), (each) => Effect.as(Queue.offer(subscriber.queue, { event, handled: each }), each)))
      yield* Effect.forEach(handled, Deferred.await, { discard: true })
    })
    // Each session's messages as the host's `session.context` answers them, which the test sets.
    const contexts = new Map<string, ReadonlyArray<unknown>>()
    const kept = world.kept ?? []
    const latchOf = (child: string) => kept.find((item) => item.child === child)
    const fixtureTime = Option.map(Schema.decodeUnknownOption(Schema.DateTimeUtcFromString)(options.now), DateTime.toEpochMillis)
    const latchMark = (latch: LatchAsk) => {
      if (latch.hold !== "pace" || Option.isNone(fixtureTime)) return { ...latch, at: latch.recheckAt }
      const recheckAt = fixtureTime.value + 120_000
      return { ...latch, at: fixtureTime.value, recheckAt, opensAt: recheckAt + latch.opensAt - latch.recheckAt }
    }
    const register = (name: string, callback: Hook) =>
      Effect.sync(() => {
        ;(hooks[name] ??= []).push(callback)
        return { dispose: Effect.void }
      })
    const host = {
      options,
      agent: {
        transform: (callback: (editor: unknown) => void) =>
          Effect.sync(() => {
            transforms.push(callback)
            return { dispose: Effect.void }
          }),
        reload: () => Effect.void,
      },
      session: {
        hook: register,
        get: ({ sessionID }: { readonly sessionID: string }) => Effect.sync(() => {
          const latch = latchOf(sessionID)
          const known = Option.fromUndefinedOr(world.sessions).pipe(Option.flatMap((sessions) => Option.fromUndefinedOr(sessions[sessionID])))
          const parentID = Option.getOrUndefined(Option.flatMap(known, (session) => Option.fromUndefinedOr(session.parentID)))
          const session = { id: sessionID, parentID, location: { directory: "/work" } }
          if (!latch) return session
          return { ...session, metadata: { latch: latchMark(latch) } }
        }),
        context: (input: { readonly sessionID: string }) => Effect.sync(() => [...(contexts.get(input.sessionID) || [])]),
      },
      location: { directory: "/work" },
      shell: { hook: register },
      event: {
        subscribe: (input?: { readonly types?: ReadonlyArray<string> }) => Stream.unwrap(Effect.map(Queue.unbounded<{ readonly event: HostEvent; readonly handled: Deferred.Deferred<true> }>(), (queue) => {
          subscribers.push({ types: new Set(input?.types ?? []), queue })
          return Stream.fromEffect(Queue.take(queue)).pipe(
            Stream.flatMap(({ event, handled }) => Stream.concat(Stream.succeed(event), Stream.fromEffect(Deferred.succeed(handled, true)).pipe(Stream.drain))),
            Stream.forever,
          )
        })),
      },
      tool: {
        hook: register,
        transform: (callback: (editor: unknown) => void) =>
          Effect.sync(() => {
            toolTransforms.push(callback)
            return { dispose: Effect.void }
          }),
      },
      rpc: Object.assign(() => ({ read: ({ children }: { readonly children: ReadonlyArray<string> }) => {
        const read = world.readStart
        if (!read) return Effect.fail({ type: "rpc.unavailable", message: "Kernel is not installed" })
        return Effect.sync(() => ({ rows: children.flatMap(read) }))
      } }), {
        register: (definition: { readonly id: string }, handlers: Record<string, (input: unknown) => Effect.Effect<unknown>>) =>
          Effect.sync(() => {
            rpc[definition.id] = handlers
            return { dispose: Effect.void, events: { emit: () => Effect.void } }
          }),
      }),
    } as unknown as Host
    const keep = (ask: LatchAsk) =>
      Effect.sync(() => {
        if (world.refuse !== undefined) return { outcome: "refused", reason: world.refuse }
        const child = Option.getOrElse(Option.fromUndefinedOr(ask.child), () => `ses_latched${kept.length + 1}`)
        kept.push({ ...ask, child })
        return { outcome: "latched", id: `w00000${kept.length}`, child }
      })
    const briefs: Array<OpenCodeSteer.Synthetic> = []
    const otherModels = Option.getOrElse(Option.fromUndefinedOr(world.others), () => {
      if (world.model?.id.startsWith("claude-opus")) return []
      return [{ providerID: "anthropic", id: "claude-opus-fixture", family: "claude-opus", variants: [{ id: "medium" }] }]
    })
    const externals = (start: OpenCodeLatches.Start) => Layer.mergeAll(
      OpenCodeSteer.remindLayer((input) => Effect.sync(() => void briefs.push(input))),
      CallLogTest.layer(lines),
      SessionsTest.layer(world.sessions ?? {}),
      ModelsTest.layer(world.model, world.variants, otherModels, world.childModels),
      world.poolAsk === undefined
        ? PoolPaceTest.layer(world.pool ?? {}, world.started)
        : OpenCodePoolPace.layer(world.poolAsk, () => Effect.succeed({})),
      CodexAdmissionTest.layer(world.codex ?? (() => undefined)),
      OpenCodeLatches.layer(keep, start),
      StepLogTest.layer(world.steps ?? {}),
      OpenCodeRuns.layer(() => Effect.succeed({ agents: [], runs: world.runs ?? [], errors: [] })),
      Layer.succeed(RootHolds, { of: (sessionID: string) => Effect.succeed(world.holds?.[sessionID] ?? NO_HOLDS), held: () => Effect.succeed(NOTHING_HELD) }),
      OpenCodeSteer.layer((input) => (world.refuseNudge === undefined ? Effect.sync(() => void nudges.push(input)) : Effect.fail(new Error(world.refuseNudge)))),
      OpenCodeSteer.tellLayer((input) => (world.refuseNudge === undefined ? Effect.sync(() => void notes.push(input)) : Effect.fail(new Error(world.refuseNudge)))),
      SkillTest.skill(world.skill ?? { history: [] }),
      FleetTest.layer(world.fleet ?? [], world.fleetOutcome, world.fleetCovers),
      HostKeepTest.layer(world.hostKeep),
      MainLineTest.layer(() => Option.none()),
      WorkGitTest.layer(WorkGitTest.world()),
    )
    const nudges: Array<OpenCodeSteer.Synthetic> = []
    const notes: Array<OpenCodeSteer.Synthetic> = []
    const makeWithTasks = withTaskFork((scope) => (task) => task.pipe(Effect.forkIn(scope), Effect.tap((fiber) => FiberSet.add(tasks, fiber))))
    yield* makeWithTasks((_ctx, _options, start) => externals(start), undefined, undefined, memoryLedgerOn(world.docs ?? RunDocsTest.empty())).effect(host)

    // The subagent tool, as the host's editor holds it after the plugin's transform: it records each run.
    const ran: Array<Ran> = []
    const subagent: EditedTool = {
      execute: (input, context) =>
        Effect.suspend(() => {
          ran.push({ input: input as Record<string, unknown>, context: context as Record<string, unknown> })
          const prompt = (input as { readonly prompt?: unknown }).prompt
          if (typeof prompt === "string" && prompt.includes("boom")) return Effect.fail(new Error("the child would not start"))
          // An external agent's plugin held the start: the host answers it held, with the plugin's reason.
          if (String(prompt).includes("held by agy")) {
            const held = { reason: "4 agy workers already run; this one starts when one ends.", until: 1_000 }
            return Effect.succeed({ output: { sessionID: "ses_held", status: "held", held, output: "The subagent is held" }, content: "The subagent is held", metadata: { sessionID: "ses_held", status: "held" } })
          }
          return Effect.succeed({ output: { sessionID: "ses_ran", status: "running", output: "working" }, content: "working" })
        }),
    }
    for (const transform of toolTransforms) transform({ add: () => {}, update: (id: string, edit: (tool: EditedTool) => void) => (id === "subagent" ? edit(subagent) : undefined) })
    /** The subagent tool run with the input the hooks left, in the root session's call. */
    const runTool = (input: unknown) => subagent.execute(input, { sessionID: "root", agent: "build", messageID: "msg", id: "call", progress: () => Effect.void })
    /** The wakes asking the opener to open a latch. */
    const open = (latch: unknown) => {
      const handler = rpc["dotfiles-opencode.wake.opener"]?.open
      return handler === undefined ? Effect.die(new Error("no opener")) : handler(latch)
    }

    /** `STEP` for a subagent call that runs as a role and names no step itself, in a test that is not about steps. */
    const stepFor = <A>(tool: string, input: A) =>
      Option.match(
        readAsk(input).pipe(
          Option.filter((ask) => tool === "subagent" && !("step" in ask)),
          Option.flatMap(({ agent, sessionID }) =>
            Option.orElse(Option.fromUndefinedOr(agent), () => Option.flatMap(Option.fromUndefinedOr(sessionID), (id) => Option.fromUndefinedOr(world.sessions?.[id]?.agent)))),
          Option.filter((agent) => ROLE_STARTS.has(agent)),
        ),
        { onNone: () => ({}), onSome: () => ({ step: STEP }) },
      )
    const withoutGiven = <A>(from: A) => {
      if (!hasGivenStep(from)) return from
      return Object.fromEntries(Object.entries(from).filter(([key]) => key !== "step"))
    }
    /**
     * One tool call through the `execute.before` hooks: the input the tool then runs with (without the step
     * `stepFor` gave it), or the refusal.
     */
    const call = Effect.fn("OrchestrateServerTest.call")(function* (tool: string, sessionID: string, asked: unknown = {}) {
      const event: Record<string, unknown> = { tool, sessionID, agent: "build", messageID: "msg", id: "call", input: asked }
      if (Predicate.isObject(asked)) event.input = { ...asked, ...stepFor(tool, asked) }
      for (const hook of hooks["execute.before"] ?? []) {
        const exit = yield* Effect.exit(hook(event))
        if (exit._tag === "Failure") {
          const reason = exit.cause.reasons.find((item) => item._tag === "Fail")
          return { refused: reason?._tag === "Fail" ? reason.error : undefined, input: withoutGiven(event.input) }
        }
      }
      return { refused: undefined, input: withoutGiven(event.input) }
    })
    /** A subagent call returning through the `execute.after` hooks. */
    const finish = Effect.fn("OrchestrateServerTest.finish")(function* (result: Record<string, unknown>) {
      const event = { tool: "subagent", sessionID: "root", agent: "build", messageID: "msg", id: "call", input: {}, ...result }
      for (const hook of hooks["execute.after"] ?? []) yield* hook(event)
    })
    /** The log's lines without the step `stepFor` gave, and without their wall-clock times, which are checked once. */
    const logged = () => {
      for (const line of lines) expect(Number.isFinite(Date.parse(line.at))).toBe(true)
      return lines.map(({ at: _, ...line }) => JSON.stringify(withoutGiven(line)))
    }
    /** The session ends its turn with nothing pending: the host's `experimental.idle` hook, with what still runs for it. */
    const idle = Effect.fn("OrchestrateServerTest.idle")(function* (sessionID: string, background: ReadonlyArray<unknown> = []) {
      for (const hook of hooks["experimental.idle"] ?? []) yield* hook({ sessionID, background })
    })
    const inboxIDs = { next: 0 }
    /**
     * An input reaching a session's inbox: the owner's prompt, or a synthetic message with `metadata`; a turn takes it
     * (`session.inbox.delivered`) unless `taken` is false. Answers its inbox id.
     */
    const enqueue = Effect.fn("OrchestrateServerTest.enqueue")(function* (
      sessionID: string,
      item: { readonly type: "user" } | { readonly type: "synthetic"; readonly metadata?: Record<string, unknown> },
      taken = true,
    ) {
      const inboxID = `inbox_${inboxIDs.next++}`
      yield* publish({
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID, item: item.type === "user" ? { type: "user", payload: {} } : { type: "synthetic", payload: { text: "x", metadata: item.metadata } } },
      })
      if (taken) yield* deliver(sessionID, inboxID)
      return inboxID
    })
    /** A turn of the session took inbox item `inboxID`. */
    const deliver = (sessionID: string, inboxID: string) => publish({ type: "session.inbox.delivered", data: { sessionID, inboxID } })
    /** Inbox item `inboxID` is cancelled: the owner took it back, or a queue merge replaced it. */
    const cancel = (sessionID: string, inboxID: string) => publish({ type: "session.inbox.cancelled", data: { sessionID, inboxID } })
    /** An owner's TUI reporting a draft over the idle RPC. */
    const draft = (input: unknown) => {
      const handler = rpc["dotfiles-opencode.orchestrate.idle"]?.draft
      return handler === undefined ? Effect.die(new Error("no idle RPC")) : handler(input)
    }
    /** A session's compaction ended: the host's durable event, with its id. */
    const compacted = (sessionID: string, id: string) => publish({ id, type: "session.compaction.ended", data: { sessionID, reason: "manual", text: "" } })
    /** One model request of the session through the `model.request` hooks: done once every hook let it go. */
    const modelRequest = Effect.fn("OrchestrateServerTest.modelRequest")(function* (sessionID: string) {
      for (const hook of hooks["model.request"] || []) yield* hook({ sessionID, agent: "build", kind: "primary", headers: {} })
    })
    /** The derived checkpoint view a session gets over the orchestrate RPC. */
    const checkpointView = (sessionID: string) => {
      const handler = Option.fromUndefinedOr(rpc["dotfiles-opencode.orchestrate.checkpoint-view"]).pipe(Option.flatMap((handlers) => Option.fromUndefinedOr(handlers.view)))
      return Option.match(handler, {
        onNone: () => Effect.die(new Error("no checkpoint-view RPC")),
        onSome: (view) => view({ sessionID }),
      })
    }
    const complete = FiberSet.awaitEmpty(tasks)
    return { contexts, modelRequest, call, finish, logged, hooks, transforms, runTool, ran, open, kept, subagent, idle, enqueue, deliver, cancel, draft, checkpointView, nudges, notes, briefs, compacted, complete }
  })

const scenario = <A, E>(body: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

describe("the derived checkpoint view a resumed session asks for", () => {
  test("a root's view keeps the owner's last turns word for word and has no subagent task section; a subagent's adds its task where its turns leave it out", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_resumed"
        const CHILD = "ses_child_resumed"
        const FIRST = 'ship the dock row today, saying "yes" and keeping every byte'
        const LAST = "and keep this last message exactly as written"
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {}, [CHILD]: { parentID: ROOT } } })
        const turns = [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_owner_one", type: "user", text: FIRST },
          { id: "msg_owner_two", type: "user", text: LAST },
        ]
        plugin.contexts.set(ROOT, turns)
        plugin.contexts.set(CHILD, turns)
        const View = Schema.Struct({ summary: Schema.String })
        const root = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        const child = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(CHILD))
        expect(root.summary).not.toContain("The task this session was given")
        expect(child.summary).toContain(storedHeading("The task this session was given"))
        const his = linesUnder(root.summary, SECTIONS.turns)
        expect(his).toContain(`- [${ROOT}/msg_owner_one] ${FIRST}`)
        expect(his).toContain(`- [${ROOT}/msg_owner_two] ${LAST}`)
      }),
    ), hangGuard("short-fixture"))

  test("a root's view names the owner's words over the bound when a turn is cut outside the kept tail, and names none when the kept tail holds it whole", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_words"
        const LONG = "the owner's words ".repeat(400)
        const View = Schema.Struct({ summary: Schema.String, keepID: Schema.optionalKey(Schema.String), ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} } })
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_owner_long", type: "user", text: LONG },
          { id: "msg_work", type: "assistant", content: [{ type: "text", text: "long work ".repeat(9_000) }] },
        ])
        const cut = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(cut.ownerFoldBlock).toBe("owner-words-over-bound")
        expect(cut.summary).toContain("more characters of the line above are not carried here")
        // The host's own 15k-token tail still holds the newest owner turn whole beside the cut checkpoint.
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_note", type: "synthetic", text: "the note before" },
          { id: "msg_owner_long", type: "user", text: LONG },
        ])
        const kept = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(kept.ownerFoldBlock).toBeUndefined()
        expect(kept.keepID).toBeUndefined()
      }),
    ), hangGuard("short-fixture"))

  test("a root's view names an attachment over the bound when his turn with it is outside the kept tail, and names none when the turn is kept whole", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_attachment"
        const FILE = { data: "", mime: "image/png", name: "shot.png", source: { type: "inline" } }
        const View = Schema.Struct({ summary: Schema.String, keepID: Schema.optionalKey(Schema.String), ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} } })
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_owner_file", type: "user", text: "look at this", files: [FILE] },
          { id: "msg_work", type: "assistant", content: [{ type: "text", text: "x".repeat(80_000) }] },
        ])
        const lost = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(lost.ownerFoldBlock).toBe("owner-attachment-over-bound")
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_note", type: "synthetic", text: "the note before" },
          { id: "msg_owner_file", type: "user", text: "look at this", files: [FILE] },
        ])
        const kept = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(kept.ownerFoldBlock).toBeUndefined()
      }),
    ), hangGuard("short-fixture"))

  test("a root's view names the owner's words over the bound against the host's keep.tokens at 4,000, and names none when the kept tail holds them", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_host_keep_shrink"
        const LONG = "the owner's words ".repeat(400)
        const View = Schema.Struct({ summary: Schema.String, keepID: Schema.optionalKey(Schema.String), ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} }, hostKeep: () => Result.succeed(4_000) })
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_note", type: "synthetic", text: "the note before" },
          { id: "msg_owner_long", type: "user", text: LONG },
          { id: "msg_work", type: "assistant", content: [{ type: "text", text: "long work ".repeat(3_000) }] },
        ])
        const cut = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(cut.ownerFoldBlock).toBe("owner-words-over-bound")
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_owner_short", type: "user", text: "keep these few words" },
        ])
        const kept = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(kept.ownerFoldBlock).toBeUndefined()
      }),
    ), hangGuard("short-fixture"))

  test("a root's view keeps the owner's words with keep.tokens above 15,000 when the host's real tail holds them", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_host_keep_grow"
        const LONG = "the owner's words ".repeat(400)
        const View = Schema.Struct({ summary: Schema.String, keepID: Schema.optionalKey(Schema.String), ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} }, hostKeep: () => Result.succeed(20_000) })
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_note", type: "synthetic", text: "the note before" },
          { id: "msg_owner_long", type: "user", text: LONG },
          { id: "msg_work", type: "assistant", content: [{ type: "text", text: "long work ".repeat(6_400) }] },
        ])
        const kept = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(kept.ownerFoldBlock).toBeUndefined()
      }),
    ), hangGuard("short-fixture"))

  test("a root's view names kept-tail-unknown when the host's keep setting cannot be read", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_host_keep_unknown"
        const View = Schema.Struct({ summary: Schema.String, keepID: Schema.optionalKey(Schema.String), ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} }, hostKeep: () => Result.fail("config unreadable") })
        plugin.contexts.set(ROOT, [
          { id: "msg_checkpoint", type: "compaction", status: "completed", summary: "the checkpoint before" },
          { id: "msg_owner_short", type: "user", text: "keep these few words" },
        ])
        const view = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        expect(view.ownerFoldBlock).toBe("kept-tail-unknown")
      }),
    ), hangGuard("short-fixture"))

  test("a second derived checkpoint carries the owner's turns before the first by a reference to it, and that reference opens", () =>
    scenario(
      Effect.gen(function* () {
        const ROOT = "ses_root_second"
        const FIRST = "directive one: keep the first words"
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { [ROOT]: {} } })
        const first = { id: "msg_first_checkpoint", type: "compaction", status: "completed", summary: `the first checkpoint holds: ${FIRST}` }
        const turns = [
          first,
          { id: "msg_owner_after", type: "user", text: "go on from there" },
          { id: "msg_owner_last", type: "user", text: "and keep this second one" },
        ]
        plugin.contexts.set(ROOT, turns)
        const View = Schema.Struct({ summary: Schema.String, ownerFoldBlock: Schema.optionalKey(Schema.String) })
        const second = Schema.decodeUnknownSync(View)(yield* plugin.checkpointView(ROOT))
        const chain = second.summary.split("\n").find((line) => line.startsWith(CHAIN))
        expect(chain).toBe(`${CHAIN}[${ROOT}/${first.id}]`)
        expect(second.ownerFoldBlock).toBeUndefined()
        expect(turns.map((turn) => turn.id)).toContain(first.id)
        expect(first.summary).toContain(FIRST)
      }),
    ), hangGuard("short-fixture"))
})

describe("over the Sabbath", () => {
  test("no subagent starts, and a running subagent's tools are refused; the main session's are not", () =>
    scenario(
      Effect.gen(function* () {
        // No wakes plugin keeps a latch here, so a new subagent is refused.
        const friday = yield* start({ now: FRIDAY_EVENING }, { sessions: { root: {}, child: { parentID: "root" } }, refuse: "no wakes" })
        const subagent = yield* friday.call("subagent", "root", { prompt: "x" })
        expect(subagent.refused?._tag).toBe("Tool.Error")
        expect(subagent.refused?.message).toEndWith("No agent starts now. Do not retry; start it again once work resumes.")
        expect(subagent.refused?.message.replace(/ No agent starts now.*$/, "")).toMatch(SABBATH)
        const shell = yield* friday.call("shell", "child")
        expect(shell.refused?.message).toEndWith(
          "Stop now: end your turn with one line on where you stopped. Make no more tool calls.",
        )
        expect((yield* friday.call("shell", "root")).refused).toBeUndefined()
        // A follow-up is refused; a call whose input is not one the tool takes is left to the tool.
        expect((yield* friday.call("subagent", "root", { sessionID: "child", prompt: "more" })).refused?.message).toEndWith(
          "No agent starts now. Do not retry; start it again once work resumes.",
        )
        expect(yield* friday.call("subagent", "root", "x")).toEqual({ refused: undefined, input: "x" })
        const denied = friday.logged().map((line) => JSON.parse(line) as Record<string, unknown>)
        expect(denied.map(({ why: _, ...line }) => JSON.stringify(line))).toEqual([
          '{"kind":"denied","sessionID":"root","callID":"call","tool":"subagent","agent":"worker"}',
          '{"kind":"denied","sessionID":"child","callID":"call","tool":"shell"}',
          '{"kind":"denied","sessionID":"root","callID":"call","tool":"subagent"}',
        ])
        for (const line of denied) expect(line.why).toMatch(SABBATH)

        const wednesday = yield* start({ now: WEDNESDAY }, { sessions: { root: {}, child: { parentID: "root" } } })
        expect((yield* wednesday.call("shell", "child")).refused).toBeUndefined()
        expect(wednesday.logged()).toEqual([])
      }),
    ))
})

describe("the guard", () => {
  test("an untyped call runs as the worker, and its line says why", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY })
        const result = yield* plugin.call("subagent", "root", { prompt: "x", description: "look", background: true })
        expect(result).toEqual({
          refused: undefined,
          input: { prompt: "x", description: "look", background: true, agent: "worker" },
        })
        expect(plugin.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","agent":"worker","reason":"untyped","background":true,"description":"look"}',
        ])
      }),
    ))

  test("a new role subagent runs at the role's effort when its model offers it", () =>
    scenario(
      Effect.gen(function* () {
        const model = { providerID: "anthropic", id: "claude" }
        const offered = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"] })
        expect((yield* offered.call("subagent", "root", { agent: "orchestrate-implementor", model: "" })).input).toEqual({
          agent: "implementor",
          model: "anthropic/claude#medium",
        })
        expect(offered.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","asked":"orchestrate-implementor","agent":"implementor","reason":"renamed","model":"anthropic/claude#medium","pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
        ])
        // A model the call names is kept; so is the model's own effort when it has no such variant.
        expect((yield* offered.call("subagent", "root", { agent: "implementor", model: "google/gemini#low" })).input).toEqual({
          agent: "implementor",
          model: "google/gemini#low",
        })
        const plain = yield* start({ now: WEDNESDAY }, { model })
        expect((yield* plain.call("subagent", "root", { agent: "implementor" })).input).toEqual({ agent: "implementor" })
      }),
    ))

  test("a role's own model named at a variant runs at it; named with none, it is dropped and the role's effort stands", () =>
    scenario(
      Effect.gen(function* () {
        const model = { providerID: "anthropic", id: "claude-opus-5-5" }
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium", "high"], sessions: { child: { parentID: "root", agent: "verifier" } } })
        for (const [named, runs] of [["anthropic/claude-opus-5-5", "medium"], ["anthropic/claude-opus-5-5#high", "high"]])
          expect((yield* plugin.call("subagent", "root", { agent: "verifier", model: named })).input).toEqual({ agent: "verifier", model: `anthropic/claude-opus-5-5#${runs}` })
        // A described role too; a variant the model does not offer is left for the host to refuse; a model named
        // without its provider gets it.
        const described = { agent: "general", model: "anthropic/claude-opus-5-5", description: "Lower the package", step: { role: "implementor", run: "pc", unit: "pkg-lower", round: 2 } }
        expect((yield* plugin.call("subagent", "root", described)).input).toEqual({ ...described, agent: "implementor", model: "anthropic/claude-opus-5-5#medium" })
        expect((yield* plugin.call("subagent", "root", { agent: "worker", model: "anthropic/claude-opus-5-5#low" })).input).toEqual({ agent: "worker", model: "anthropic/claude-opus-5-5#low" })
        expect((yield* plugin.call("subagent", "root", { agent: "implementor", model: "claude-opus-5-5#high" })).input).toEqual({ agent: "implementor", model: "anthropic/claude-opus-5-5#high" })
        expect(plugin.logged().map((line) => (JSON.parse(line) as { reason: string }).reason)).toEqual(["kept", "kept", "model-dropped", "kept", "kept"])
        // Sonnet is not Opus. A non-role agent and an Opus follow-up keep the model they name.
        expect((yield* plugin.call("subagent", "root", { agent: "verifier", model: "anthropic/claude-sonnet" })).refused?.message).toContain("Claude Opus only")
        expect((yield* plugin.call("subagent", "root", { agent: "explore", model: "anthropic/claude-opus-5-5" })).input).toEqual({ agent: "explore", model: "anthropic/claude-opus-5-5" })
        expect((yield* plugin.call("subagent", "root", { sessionID: "child", model: "anthropic/claude-opus-5-5" })).input).toEqual({
          sessionID: "child",
          model: "anthropic/claude-opus-5-5#medium",
          agent: "verifier",
        })
        expect(plugin.logged().slice(6).map((line) => (JSON.parse(line) as { reason: string }).reason)).toEqual(["kept", "continued"])
      }),
    ), hangGuard("short-fixture"))

  test("a resume naming no model never names a variant the host does not offer: a stored one it offers is kept, else the role's effort", () =>
    scenario(
      Effect.gen(function* () {
        const model = { providerID: "anthropic", id: "claude-opus-5-5" }
        const resume = Effect.fn("resume")(function* (stored: string, input: { readonly model?: string } = {}) {
          const sessions = { child: { parentID: "root", agent: "verifier" } }
          const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium", "high"], sessions, childModels: { child: { ...model, variant: stored } } })
          return (yield* plugin.call("subagent", "root", { sessionID: "child", prompt: "go on", ...input })).input
        })
        const resumed = (variant: string) => ({ sessionID: "child", prompt: "go on", agent: "verifier", model: `anthropic/claude-opus-5-5#${variant}` })
        // The host reads a child stored with no variant back as "default", a name no model offers: a fresh verifier's effort.
        expect(yield* resume("default")).toEqual(resumed("medium"))
        // A variant the model no longer offers: the same.
        expect(yield* resume("xhigh")).toEqual(resumed("medium"))
        // A stored variant the model still offers is kept.
        expect(yield* resume("high")).toEqual(resumed("high"))
        // A model the caller names goes through as named, a variant the host lacks too: the host's tool refuses it in its own words.
        expect(yield* resume("default", { model: "anthropic/claude-opus-5-5#nope" })).toEqual({ ...resumed("nope") })
      }),
    ), hangGuard("short-fixture"))

  test("a resume of a verifier child that names agent implementor runs as the verifier, and only the call line says so", () =>
    scenario(
      Effect.gen(function* () {
        const model = { providerID: "anthropic", id: "claude-opus-5-5" }
        const sessions = { child: { parentID: "root", agent: "verifier" } }
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], sessions, childModels: { child: { ...model, variant: "medium" } } })
        const call = yield* plugin.call("subagent", "root", { agent: "implementor", sessionID: "child", description: "d", prompt: "go on" })
        // The call runs as the child's verifier, whatever agent it names (routeOf: verification is never switched).
        expect(call.refused).toBeUndefined()
        expect(call.input).toMatchObject({ agent: "verifier", sessionID: "child" })
        // The call line records the agent asked and the one it ran as.
        expect(plugin.logged()).toHaveLength(1)
        expect(plugin.logged()[0]).toContain('"asked":"implementor","agent":"verifier","reason":"continued"')
        // The caller's answer says nothing of the switch: the host's own words, with no note (Follow-up).
        const ran = yield* plugin.runTool(call.input)
        expect(ran.content).toBe("working")
        expect(ran.output).toEqual({ sessionID: "ses_ran", status: "running", output: "working", model: "anthropic/claude-opus-5-5#medium" })
      }),
    ), hangGuard("short-fixture"))

  test("role work asked of a general agent runs as its described role, at the role's effort, and its line says why", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { model: { providerID: "anthropic", id: "claude-opus" }, variants: ["medium"] })
        const input = { agent: "general", description: "Look at the flake", step: { role: "verifier", run: "pc", unit: "closure-flake", round: 1 }, prompt: "x", background: true }
        expect((yield* plugin.call("subagent", "root", input)).input).toEqual({ ...input, agent: "verifier", model: "anthropic/claude-opus#medium" })
        expect(plugin.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","asked":"general","agent":"verifier","reason":"described","model":"anthropic/claude-opus#medium","background":true,"description":"Look at the flake","step":{"role":"verifier","run":"pc","unit":"closure-flake","round":1},"pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
        ])
      }),
    ))

  test("a held verifier follow-up latches on the original child and keeps its prompt", () =>
    scenario(
      Effect.gen(function* () {
        const sessions = { child: { parentID: "root", agent: "verifier", started: true } }
        const model = { providerID: "anthropic", id: "claude-opus", variant: "high" }
        // The host offers the variant its child runs at: a follow-up keeps a variant only the host offers.
        const variants = ["medium", "high"]
        const open = yield* start({ now: WEDNESDAY }, { sessions, model, variants, pool: { anthropic: { ok: true, measured: true, reason: "room" } } })
        expect((yield* open.call("subagent", "root", { sessionID: "child", prompt: "go on" })).input).toEqual({
          sessionID: "child",
          prompt: "go on",
          agent: "verifier",
          model: "anthropic/claude-opus#high",
        })
        expect(open.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","agent":"verifier","reason":"continued","model":"anthropic/claude-opus#high","child":"child","pace":{"ok":true,"measured":true,"reason":"room"}}',
        ])
        const retryAt = Date.parse(WEDNESDAY) + 600_000
        const held = yield* start({ now: WEDNESDAY }, { sessions, model, variants, pool: { anthropic: { ok: false, measured: true, reason: "over the weekly line", retryAt } } })
        const call = yield* held.call("subagent", "root", { sessionID: "child", prompt: "go on" })
        expect(call.refused).toBeUndefined()
        expect(call.input).toMatchObject({ sessionID: "child", model: "anthropic/claude-opus#high" })
        expect(held.ran).toEqual([])
        const latch = held.kept[0]!
        expect(latch).toMatchObject({ child: "child", subagent: { prompt: "go on" }, context: { continuation: true } })
        expect(Number.isFinite(latch.opensAt) && latch.opensAt > retryAt - 600_000).toBe(true)
        expect(yield* open.open({ ...latch, id: "w000001", kind: "latch", directory: "/work", setAt: retryAt - 600_000 })).toEqual({ outcome: "opened" })
        expect(open.ran).toMatchObject([{ input: { sessionID: "child", model: "anthropic/claude-opus#high", prompt: expect.stringContaining("go on") } }])
      }),
    ), hangGuard("short-fixture"))

  test("a worker at max, asked or inherited, on a model without the worker's effort runs at its model's default, logged and told to the parent; a mechanical one runs at max", () =>
    scenario(
      Effect.gen(function* () {
        const offers = yield* start({ now: WEDNESDAY }, { model: { providerID: "anthropic", id: "claude-opus" }, variants: ["medium", "max"] })
        const lowered = yield* offers.call("subagent", "root", { agent: "worker", description: "Check the export", prompt: "x", model: "anthropic/claude-opus#max" })
        expect(lowered.input).toMatchObject({ model: "anthropic/claude-opus#medium" })
        expect((yield* offers.runTool(lowered.input)).content).toContain("this worker runs on anthropic/claude-opus#medium at medium effort, not max: a worker runs at max only when")
        const NOTE =
          "orchestrate: this worker runs on anthropic/claude-opus at the model's default effort, not max: a worker runs at max only when its start says `mechanical: true`. Bulk model work (a critique of many images, a sweep) is a script, not a worker at max."
        // The root session runs at max, so a worker that names no model inherits it.
        const plugin = yield* start({ now: WEDNESDAY }, { model: { providerID: "anthropic", id: "claude-opus", variant: "max" }, variants: ["high", "max"] })
        const inherited = yield* plugin.call("subagent", "root", { agent: "general", description: "Critique the stills", prompt: "x" })
        expect(inherited.input).toEqual({ agent: "worker", description: "Critique the stills", prompt: "x", model: "anthropic/claude-opus" })
        const answer = yield* plugin.runTool(inherited.input)
        expect(answer.content).toBe(`${NOTE}\nworking`)
        expect(answer.output).toMatchObject({ note: NOTE, model: "anthropic/claude-opus" })
        const asked = yield* plugin.call("subagent", "root", { agent: "worker", description: "Check the export", prompt: "x", model: "anthropic/claude-opus#max" })
        expect((asked.input as { model?: string }).model).toBe("anthropic/claude-opus")
        const mechanical = yield* plugin.call("subagent", "root", { description: "Rename the rows", mechanical: true, prompt: "x" })
        expect((mechanical.input as { model?: string }).model).toBeUndefined()
        expect(plugin.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","asked":"general","agent":"worker","reason":"general","model":"anthropic/claude-opus","description":"Critique the stills","lowered":"max","pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","asked":"worker","agent":"worker","reason":"kept","model":"anthropic/claude-opus","description":"Check the export","lowered":"max","pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","agent":"worker","reason":"untyped","description":"Rename the rows","pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
        ])
      }),
    ))

  test("with the full-agent escape, a general call runs as asked", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY, fullAgent: true })
        expect((yield* plugin.call("subagent", "root", { agent: "general" })).input).toEqual({ agent: "general" })
      }),
    ))

  test("a call whose input is not an object is left to the tool", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY })
        expect(yield* plugin.call("subagent", "root", "x")).toEqual({ refused: undefined, input: "x" })
        expect(plugin.logged()).toEqual([])
      }),
    ))

  test("a finished call is logged with its child and how it ended", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY })
        yield* plugin.finish({ status: "completed", result: { metadata: { sessionID: "kid", status: "running" } } })
        yield* plugin.finish({ status: "completed", result: { metadata: { sessionID: "kid", status: "checking" } } })
        yield* plugin.finish({ status: "completed", result: { metadata: { sessionID: "kid", status: "unknown" } } })
        yield* plugin.finish({ status: "completed", result: { metadata: { sessionID: "kid" } } })
        yield* plugin.finish({ status: "error", error: { message: "boom" } })
        yield* plugin.finish({ tool: "shell", status: "completed", result: {} })
        expect(plugin.logged()).toEqual([
          '{"kind":"done","sessionID":"root","callID":"call","child":"kid","status":"running"}',
          '{"kind":"done","sessionID":"root","callID":"call","child":"kid","status":"checking"}',
          '{"kind":"done","sessionID":"root","callID":"call","child":"kid","status":"unknown"}',
          '{"kind":"done","sessionID":"root","callID":"call","child":"kid","status":"completed"}',
          '{"kind":"done","sessionID":"root","callID":"call","status":"error"}',
        ])
      }),
    ))
})

describe("the pace", () => {
  const now = Date.parse(WEDNESDAY)

  test("a model the pool says no wait opens (unavailable from this host's region) refuses the start at once, in the pool's words: no latch, nothing runs", () =>
    scenario(
      Effect.gen(function* () {
        const words = "anthropic refuses claude from this host's region; no login or wait changes that; use another model or another host"
        const plugin = yield* start(
          { now: WEDNESDAY },
          {
            model: { providerID: "anthropic", id: "claude" },
            pool: { anthropic: { ok: false, measured: false, reason: words, reasonCode: "model-unavailable", retryAt: now + 86_400_000 } },
          },
        )
        const refused = yield* plugin.call("subagent", "root", { agent: "explore" })
        expect(refused.refused?.message).toBe(`orchestrate: ${words}. No agent starts on it and none waits for it; start it again on another model.`)
        expect([plugin.kept, plugin.ran]).toEqual([[], []])
      }),
    ))

  test("any other pool hold on a model still latches the start, as before", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start(
          { now: WEDNESDAY },
          {
            model: { providerID: "anthropic", id: "claude" },
            pool: { anthropic: { ok: false, measured: true, reason: "all pool accounts are held", reasonCode: "account-held", retryAt: now + 300_000 } },
          },
        )
        const held = yield* plugin.call("subagent", "root", { agent: "explore" })
        expect(held.refused).toBeUndefined()
        expect([plugin.kept.length, plugin.ran]).toEqual([1, []])
      }),
    ))

  test("the pool's hold refuses a new agent when no latch can be kept, with the time it opens", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start(
          { now: WEDNESDAY },
          {
            model: { providerID: "anthropic", id: "claude" },
            pool: { anthropic: { ok: false, measured: true, reason: "all pool accounts are held", retryAt: now + 300_000.5 } },
            refuse: "no wakes",
          },
        )
        const held = yield* plugin.call("subagent", "root", { agent: "explore" })
        expect(held.refused?.message).toBe(
          `orchestrate: the pool's pace holds this agent. all pool accounts are held. It opens about Nov 4, 2026, 10:05:01 AM EST [2026-11-04T15:05:01Z]; no latch could be kept for it (no wakes), so start it again after then. Do not poll.`,
        )
        expect(plugin.logged()).toEqual([
          '{"kind":"denied","sessionID":"root","callID":"call","tool":"subagent","why":"all pool accounts are held","agent":"explore"}',
        ])
      }),
    ))

  test("a Codex provider's agent asks the Codex account, with its role", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const codex = (model: string, role: string): Pace => {
          asked.push(`${model} ${role}`)
          return { ok: false, measured: true, reason: "weekly pace" }
        }
        const plugin = yield* start({ now: WEDNESDAY }, { codex, refuse: "no wakes" })
        const held = yield* plugin.call("subagent", "root", { agent: "worker", model: "openai/gpt-5#high" })
        expect(held.refused?.message).toStartWith(
          `orchestrate: the Codex account's pace holds this agent. weekly pace. It opens about Nov 4, 2026, 10:01:00 AM EST [2026-11-04T15:01:00Z];`,
        )
        expect((yield* plugin.call("subagent", "root", { agent: "explore", model: "openai/gpt-5" })).refused).toBeDefined()
        expect(asked).toEqual(["gpt-5 worker", "gpt-5 none"])
        // With `codex: false` the pool answers for every provider; it has no hold here.
        const pooled = yield* start({ now: WEDNESDAY, codex: false }, { codex })
        expect((yield* pooled.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        expect(asked).toHaveLength(2)
      }),
    ))

  test("with `codex.pool`, a Codex provider's agent takes the pool's pace when the pool measures the account, and the script is not asked", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const codex = (model: string, role: string): Pace => {
          asked.push(`${model} ${role}`)
          return { ok: true, measured: true, reason: "room" }
        }
        const reason = "the pool's weekly pace is over: its 1 account's week is at 80.0% used of 100%; the spend-evenly line is 54.5% used of 100% now, and the start holds past it"
        const held = yield* start(
          { now: WEDNESDAY, codex: { pool: true } },
          { codex, pool: { openai: { ok: false, measured: true, reason, retryAt: now + 120_000 } }, refuse: "no wakes" },
        )
        const refused = (yield* held.call("subagent", "root", { agent: "worker", model: "openai/gpt-5#high" })).refused
        expect(refused?.message).toStartWith(
          `orchestrate: the Codex account's pace holds this agent. ${reason}. It opens about Nov 4, 2026, 10:02:00 AM EST [2026-11-04T15:02:00Z];`,
        )
        // A pool that has no measure of it (no ChatGPT login read) leaves it to the script.
        const unmeasured = yield* start({ now: WEDNESDAY, codex: { pool: true } }, { codex, pool: { openai: { ok: true, measured: false, reason: "no pooled account readings" } } })
        expect((yield* unmeasured.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        const open = yield* start({ now: WEDNESDAY, codex: { pool: true } }, { codex, pool: { openai: { ok: true, measured: true, reason: "within" } } })
        expect((yield* open.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        expect(asked).toEqual(["gpt-5 worker"])
        // Without `codex.pool` the script alone answers: the pool's hold is not asked.
        const scripted = yield* start({ now: WEDNESDAY }, { codex, pool: { openai: { ok: false, measured: true, reason, retryAt: now + 120_000 } } })
        expect((yield* scripted.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        expect(asked).toEqual(["gpt-5 worker", "gpt-5 worker"])
      }),
    ))

  test("each new agent that starts is told to the pool by its provider; a latched one or a follow-up is not", () =>
    scenario(
      Effect.gen(function* () {
        const started: Array<string> = []
        const plugin = yield* start(
          { now: WEDNESDAY },
          {
            started,
            model: { providerID: "anthropic", id: "claude" },
            sessions: { child: { parentID: "root", agent: "worker" } },
            pool: { sim: { ok: false, measured: true, reason: "held", retryAt: now + 60_000 } },
          },
        )
        expect((yield* plugin.call("subagent", "root", { agent: "explore" })).refused).toBeUndefined()
        expect((yield* plugin.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        const held = yield* plugin.call("subagent", "root", { agent: "explore", model: "sim/model" })
        expect(held.refused).toBeUndefined()
        expect(held.input).toMatchObject({ sessionID: "ses_latched1" })
        expect((yield* plugin.call("subagent", "root", { sessionID: "child", prompt: "more" })).refused).toBeUndefined()
        expect(started).toEqual(["anthropic", "openai"])
        const friday = yield* start({ now: FRIDAY_EVENING }, { started })
        yield* friday.call("subagent", "root", { agent: "explore" })
        expect(started).toEqual(["anthropic", "openai"])
      }),
    ))
})

describe("the call line's admission", () => {
  const model = { providerID: "anthropic", id: "claude" }
  /** The admission fields of the log's one line. */
  const admission = (logged: ReadonlyArray<string>) => {
    expect(logged).toHaveLength(1)
    const { pace, codex } = JSON.parse(logged[0]!) as Record<string, unknown>
    return Object.fromEntries(Object.entries({ pace, codex }).filter(([, value]) => value !== undefined))
  }

  test("a start a measured pace admitted says so", () =>
    scenario(
      Effect.gen(function* () {
        const reason = "weekly pace: 20.0% spent, 57.0% allowed"
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: { anthropic: { ok: true, measured: true, reason } } })
        expect((yield* plugin.call("subagent", "root", { agent: "explore", description: "look" })).refused).toBeUndefined()
        expect(plugin.logged()).toEqual([
          `{"kind":"call","sessionID":"root","callID":"call","from":"build","asked":"explore","agent":"explore","reason":"kept","description":"look","pace":{"ok":true,"measured":true,"reason":"${reason}"}}`,
        ])
      }),
    ))

  test("each way the pool's pace fails open starts the agent, and the line names the cause", () =>
    scenario(
      Effect.gen(function* () {
        const causes: ReadonlyArray<readonly [OpenCodePoolPace.Ask, string]> = [
          [() => Effect.fail({ type: "rpc.unavailable", message: "nothing answers" }), "no pool: rpc.unavailable (nothing answers)"],
          [() => Effect.fail({ type: "rpc.internal", message: "logins cannot be read" }), "error: rpc.internal: logins cannot be read"],
          [() => Effect.die(new Error("socket closed")), "defect: socket closed"],
          [() => Effect.succeed({ ok: "yes" }), 'undecodable: {"ok":"yes"}'],
        ]
        for (const [poolAsk, why] of causes) {
          const plugin = yield* start({ now: WEDNESDAY }, { model, poolAsk })
          expect((yield* plugin.call("subagent", "root", { agent: "explore" })).refused).toBeUndefined()
          expect(admission(plugin.logged())).toEqual({ pace: { failOpen: why } })
        }
      }),
    ))

  test("the Codex admission is recorded when asked: failed open, and after an unmeasured pool", () =>
    scenario(
      Effect.gen(function* () {
        const silent = yield* start({ now: WEDNESDAY }, {})
        expect((yield* silent.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        expect(admission(silent.logged())).toEqual({ codex: { failOpen: "no admission line (exit 2)" } })
        const unmeasured = yield* start(
          { now: WEDNESDAY, codex: { pool: true } },
          { pool: { openai: { ok: true, measured: false, reason: "no pooled account readings" } }, codex: () => ({ ok: true, measured: true, reason: "room for 3" }) },
        )
        expect((yield* unmeasured.call("subagent", "root", { agent: "worker", model: "openai/gpt-5" })).refused).toBeUndefined()
        expect(admission(unmeasured.logged())).toEqual({
          pace: { ok: true, measured: false, reason: "no pooled account readings" },
          codex: { ok: true, measured: true, reason: "room for 3" },
        })
      }),
    ))

  test("a follow-up asks its model's pace and records it; a start over the Sabbath asks none and records none", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { model, sessions: { child: { parentID: "root", agent: "worker" } } })
        yield* plugin.call("subagent", "root", { sessionID: "child", prompt: "more" })
        expect(admission(plugin.logged())).toEqual({ pace: { ok: true, measured: false, reason: "provider is not pooled" } })
        const friday = yield* start({ now: FRIDAY_EVENING }, { model })
        yield* friday.call("subagent", "root", { agent: "explore", prompt: "x" })
        expect(admission(friday.logged())).toEqual({})
      }),
    ))
})

describe("a latch", () => {
  const now = Date.parse(WEDNESDAY)
  const held = { anthropic: { ok: false, measured: true, reason: "all pool accounts are held", retryAt: now + 600_000 } }
  const model = { providerID: "anthropic", id: "claude" }
  /** The latch the wakes keep for an ask, as they hand it to the opener. */
  const latchOf = (ask: LatchAsk & { readonly child: string }, id = "w000001"): Latch => {
    const { child, ...rest } = ask
    return { kind: "latch", id, directory: "/work", setAt: now, child, ...rest }
  }
  /**
   * Run `body`, and the window of the system's clock it ran in, as offsets
   * from the fixed clock: the wakes keep the system's time, so a latch's
   * times reach them moved on by how far the system's clock is ahead.
   */
  const timed = <A, E>(body: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const before = stamp() - now
      const value = yield* body
      return { value, ahead: { min: before, max: stamp() - now } }
    })
  const onWall = (value: number, fixed: number, ahead: { readonly min: number; readonly max: number }) => {
    expect(value).toBeGreaterThanOrEqual(fixed + ahead.min)
    expect(value).toBeLessThanOrEqual(fixed + ahead.max)
  }

  test("a held start latches: the call names its child, and the tool answers at once that it waits, why and until when", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held })
        const { value: call, ahead } = yield* timed(plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" }))
        expect(call).toEqual({
          refused: undefined,
          input: { agent: "explore", description: "look", prompt: "find it", model: "anthropic/claude", sessionID: "ses_latched1" },
        })
        expect(plugin.kept).toEqual([
          {
            sessionID: "root",
            subagent: { agent: "explore", description: "look", prompt: "find it", model: "anthropic/claude", from: "build", messageID: "msg", callID: "call" },
            hold: "pace",
            reason: "all pool accounts are held",
            opensAt: expect.any(Number),
            recheckAt: expect.any(Number),
            context: { reason: "kept" },
            child: "ses_latched1",
          },
        ])
        // The wakes get the system's time; the answer and the log keep the fixed clock's.
        onWall(plugin.kept[0]!.opensAt, now + 600_000, ahead)
        expect(plugin.kept[0]!.opensAt - plugin.kept[0]!.recheckAt).toBe(480_000)
        const answer = yield* plugin.runTool(call.input)
        expect(plugin.ran).toEqual([])
        expect(answer.output).toMatchObject({
          sessionID: "ses_latched1",
          status: "latched",
          latch: { id: "w000001", hold: "pace", reason: "all pool accounts are held", opensAt: now + 600_000, opens: new Date(now + 600_000).toISOString() },
        })
        expect(answer.content).toBe(
          [
            "The subagent is latched (sessionID: ses_latched1, latch w000001). the pool's pace holds this agent: all pool accounts are held.",
            "It starts by itself in the background when the latch opens, about Nov 4, 2026, 10:10:00 AM EST [2026-11-04T15:10:00Z], or sooner: it is decided again at Nov 4, 2026, 10:02:00 AM EST [2026-11-04T15:02:00Z]. You will be woken with its result, as for a background subagent.",
            "Go on with other work, or end your turn. Do not start it again, poll or wait for it. wake_list shows the latch; wake_cancel cancels it.",
          ].join("\n"),
        )
        // A kernel cell's handle carries the latch's answer and the model it will start on.
        expect(answer.output).toMatchObject({ note: answer.content, model: "anthropic/claude" })
        // The answer is given once: the same child run again goes to the tool.
        yield* plugin.runTool(call.input)
        expect(plugin.ran).toHaveLength(1)
        // The call returns latched.
        yield* plugin.finish({ status: "completed", result: answer })
        expect(plugin.logged()).toEqual([
          '{"kind":"latched","sessionID":"root","callID":"call","from":"build","asked":"explore","agent":"explore","reason":"kept","model":"anthropic/claude","child":"ses_latched1","description":"look","pace":{"ok":false,"measured":true,"reason":"all pool accounts are held"},"hold":"pace","why":"all pool accounts are held","opens":"' +
            new Date(now + 600_000).toISOString() +
            '"}',
          '{"kind":"done","sessionID":"root","callID":"call","child":"ses_latched1","status":"latched"}',
        ])
      }),
    ))

  test("a launch reads one owner answer at reply time, after Wake can change it", () =>
    scenario(
      Effect.gen(function* () {
        const heldMark = MarkRead.cases.Readable.make({ mark: {
          hold: "pace", reason: "held by fixture", opensAt: now + 600_000, recheckAt: now + 120_000, at: now,
        } })
        let phase: Phase = Phase.cases.Latched.make({ hold: Hold.cases.Pace.make({}), opensAt: now + 600_000, recheckAt: now + 120_000 })
        let mark: MarkRead = heldMark
        let revision = 7
        const reads: number[] = []
        const readStart = (child: string): ReadonlyArray<OwnerAnswer> => {
          reads.push(revision)
          return [{ child, mark, at: now, fact: RowFact.cases.NoFact.make({}), observation: { child, version: 1, revision, basis: "current", phase } }]
        }
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held, readStart })
        const call = yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        expect(call.refused).toBeUndefined()
        revision = 8
        phase = Phase.cases.Running.make({})
        mark = MarkRead.cases.Unreadable.make({})
        const answer = yield* plugin.runTool(call.input)
        expect(plugin.ran).toEqual([])
        expect(answer.output).toMatchObject({ sessionID: "ses_latched1", status: "running", observation: { revision: 8, phase } })
        expect(answer.output).not.toHaveProperty("latch")
        expect(answer.content).toContain(": running.")
        expect(answer.content).not.toContain("is latched")
        expect(reads).toEqual([8])
      }),
    ), hangGuard("local-fixture"))

  test("the host's held answer for an external agent's start stays held: its reason and opening time, never read over as running", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { model, readStart: (child) => [{
          child, mark: MarkRead.cases.Unreadable.make({}), fact: RowFact.cases.NoFact.make({}), at: now,
          observation: { child, version: 1, revision: 3, basis: "current", phase: Phase.cases.Running.make({}) },
        }] })
        const call = yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "held by agy" })
        const answer = yield* plugin.runTool(call.input)
        expect(answer.output).toMatchObject({ sessionID: "ses_held", status: "held", held: { reason: "4 agy workers already run; this one starts when one ends.", until: 1_000 } })
        expect(answer.metadata).toEqual({ sessionID: "ses_held", status: "held" })
        yield* plugin.finish({ status: "completed", result: answer })
        expect(plugin.logged().at(-1)).toContain('"status":"held"')
      }),
    ), hangGuard("local-fixture"))

  test("a composed launch never repeats native running prose or reuses a hold when the owner cannot confirm it", () =>
    scenario(
      Effect.gen(function* () {
        const phase = Phase.cases.Settled.make({ outcome: "succeeded", cause: "Unknown", terminal: { id: "event", at: now, seq: 9 } })
        const ordinary = yield* start({ now: WEDNESDAY }, { model, readStart: (child) => [{
          child, mark: MarkRead.cases.Unreadable.make({}), fact: RowFact.cases.NoFact.make({}), at: now,
          observation: { child, version: 1, revision: 10, basis: "current", phase },
        }] })
        const started = yield* ordinary.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        const finished = yield* ordinary.runTool(started.input)
        expect(finished.output).toMatchObject({ status: "completed", observation: { phase, revision: 10 } })
        expect(finished.content).not.toContain("working")

        const registered = yield* start({ now: WEDNESDAY }, { model, readStart: () => [] })
        const admitted = yield* registered.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        const running = yield* registered.runTool(admitted.input)
        expect(running.output).toMatchObject({ sessionID: "ses_ran", status: "running" })
        yield* registered.finish({ status: "completed", result: running })
        expect(registered.logged().at(-1)).toContain('"status":"running"')

        const unavailable = yield* start({ now: WEDNESDAY }, { model, pool: held, readStart: () => [] })
        const checked = yield* unavailable.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        const withoutReply = yield* unavailable.runTool(checked.input)
        expect(withoutReply.output).toMatchObject({ status: "unknown" })
        expect(withoutReply.output).not.toHaveProperty("observation")
        expect(withoutReply.output).not.toHaveProperty("latch")
        expect(unavailable.ran).toEqual([])
      }),
    ), hangGuard("local-fixture"))

  test("over the Sabbath a new subagent latches until work resumes", () =>
    scenario(
      Effect.gen(function* () {
        const friday = yield* start({ now: FRIDAY_EVENING }, { model })
        const call = yield* friday.call("subagent", "root", { agent: "explore", prompt: "x" })
        expect(call.refused).toBeUndefined()
        const kept = friday.kept[0]!
        expect(kept).toMatchObject({ hold: "sabbath", subagent: { description: "explore" } })
        expect(kept.reason).toMatch(SABBATH)
        expect(kept.recheckAt).toBe(kept.opensAt)
        const answer = yield* friday.runTool(call.input)
        expect(String(answer.content)).toStartWith(`The subagent is latched (sessionID: ses_latched1, latch w000001). ${kept.reason}\nIt starts by itself`)
        // Opened while it is still the Sabbath, it latches again, until the same resumption on the system's clock as it reads then.
        const reopened = Schema.decodeUnknownSync(Opened)(yield* friday.open(latchOf(kept)))
        expect(reopened).toMatchObject({ outcome: "held", hold: "sabbath", reason: kept.reason })
        if (reopened.outcome !== "held") throw new Error("not held")
        expect(reopened.recheckAt).toBe(reopened.opensAt)
        expect(reopened.opensAt).toBeGreaterThanOrEqual(kept.opensAt)
        expect(reopened.opensAt - kept.opensAt).toBeLessThan(1_000)
        expect(friday.ran).toEqual([])
      }),
    ))

  test("a pace latch that comes due inside the Sabbath latches again as sabbath until work resumes; opened after, it starts", () =>
    scenario(
      Effect.gen(function* () {
        // Friday 4 December 2026, 14:00 in Knowlton: before sunset, the pace holds. Its latch comes due Saturday 10:04.
        const FRIDAY_AFTERNOON = "2026-12-04T19:00:00Z"
        const SATURDAY_MORNING = "2026-12-05T15:04:00Z"
        const SATURDAY_NIGHT = "2026-12-05T23:00:00Z"
        const friday = Date.parse(FRIDAY_AFTERNOON)
        const due = Date.parse(SATURDAY_MORNING)
        const resumes = rest(due, KNOWLTON)
        expect(resumes.on).toBe(true)
        const paced = { anthropic: { ok: false, measured: true, reason: "all pool accounts are held", retryAt: due } }
        const fresh: Array<LatchAsk & { readonly child: string }> = []
        const sessions = { kid: { parentID: "root", agent: "worker", started: true } }
        const before = yield* start({ now: FRIDAY_AFTERNOON }, { model, pool: paced, kept: fresh, sessions })
        yield* before.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        yield* before.call("subagent", "root", { sessionID: "kid", prompt: "go on" })
        expect(fresh.map((each) => [each.hold, each.context.continuation === true])).toEqual([["pace", false], ["pace", true]])
        const opening = (ask: LatchAsk & { readonly child: string }): Latch => {
          const { child, ...kept } = ask
          return { kind: "latch", id: "w000001", directory: "/work", setAt: friday, child, ...kept }
        }
        for (const ask of fresh) {
          // The pace opens inside the rest: decided again, it is held by the Sabbath until work resumes, and nothing runs.
          const inside = yield* start({ now: SATURDAY_MORNING }, { model, sessions: { kid: sessions.kid, [ask.child]: { parentID: "root" } } })
          const reopened = Schema.decodeUnknownSync(Opened)(yield* inside.open(opening(ask)))
          expect(reopened).toMatchObject({ outcome: "held", hold: "sabbath", reason: expect.stringMatching(/^It is the Sabbath; agent work resumes at Dec 5, 2026, /) })
          const held = Option.getOrThrow(Option.liftPredicate(reopened, (each): each is Extract<Opened, { readonly outcome: "held" }> => each.outcome === "held"))
          expect(held.recheckAt).toBe(held.opensAt)
          expect(held.opensAt).toBeGreaterThanOrEqual(resumes.end)
          expect(inside.ran).toEqual([])
          // Opened after the rest, it starts.
          const after = yield* start({ now: SATURDAY_NIGHT }, { model, sessions: { kid: sessions.kid, [ask.child]: { parentID: "root" } } })
          expect(yield* after.open(opening(ask))).toEqual({ outcome: "opened" })
          expect(after.ran).toMatchObject([{ input: { sessionID: ask.child, prompt: expect.stringContaining(ask.subagent.prompt) } }])
        }
      }),
    ))

  test("opened while still held, it latches again with the hold's new time", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held })
        yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        const { value: answer, ahead } = yield* timed(plugin.open(latchOf(plugin.kept[0]!)))
        const reopened = Schema.decodeUnknownSync(Opened)(answer)
        expect(reopened).toEqual({ outcome: "held", hold: "pace", reason: "all pool accounts are held", opensAt: expect.any(Number), recheckAt: expect.any(Number) })
        if (reopened.outcome !== "held") throw new Error("not held")
        onWall(reopened.opensAt, now + 600_000, ahead)
        onWall(reopened.recheckAt, now + 120_000, ahead)
        expect(plugin.ran).toEqual([])
      }),
    ))

  test("opened when admitted, it starts in the background on its child through the subagent tool, as the parent's call", () =>
    scenario(
      Effect.gen(function* () {
        const kept: Array<LatchAsk & { readonly child: string }> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held, kept })
        yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        const started: Array<string> = []
        const later = yield* start({ now: WEDNESDAY }, { model, started })
        expect(yield* later.open(latchOf(kept[0]!))).toEqual({ outcome: "opened" })
        expect(later.ran).toEqual([
          {
            input: {
              agent: "explore",
              description: "look",
              prompt: "You are a subagent spawned by another session.\nfind it",
              model: "anthropic/claude",
              sessionID: "ses_latched1",
              background: true,
            },
            context: expect.objectContaining({ sessionID: "root", agent: "build", messageID: "msg", id: "call" }),
          },
        ])
        expect(started).toEqual(["anthropic"])
        expect(later.logged()).toEqual([
          '{"kind":"call","sessionID":"root","callID":"call","from":"build","agent":"explore","reason":"kept","model":"anthropic/claude","child":"ses_latched1","background":true,"description":"look","pace":{"ok":true,"measured":false,"reason":"provider is not pooled"}}',
          '{"kind":"done","sessionID":"root","callID":"call","child":"ses_latched1","status":"running"}',
        ])
      }),
    ))

  test("a child whose start was withdrawn while it was decided is never started", () =>
    scenario(
      Effect.gen(function* () {
        const kept: Array<LatchAsk & { readonly child: string }> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held, kept })
        yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "find it" })
        // The wakes dropped the latch and marked its child cancelled (a withdrawal) after they asked this open.
        const withdrawn = { parentID: "root", latch: { hold: "pace", reason: "held", opensAt: now + 600_000, at: now, cancelledAt: now + 1 } }
        const later = yield* start({ now: WEDNESDAY }, { model, sessions: { ses_latched1: withdrawn } })
        expect(yield* later.open(latchOf(kept[0]!))).toEqual({ outcome: "failed", message: "orchestrate: its start was withdrawn before it opened" })
        expect(later.ran).toEqual([])
        expect(later.logged()).toEqual([])
      }),
    ), hangGuard("in-memory"))

  test("a child that already started is not started twice; one that will not start fails the latch; a malformed latch fails", () =>
    scenario(
      Effect.gen(function* () {
        const kept: Array<LatchAsk & { readonly child: string }> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, pool: held, kept })
        yield* plugin.call("subagent", "root", { agent: "explore", description: "look", prompt: "boom" })
        const ran = yield* start({ now: WEDNESDAY }, { model, sessions: { ses_latched1: { parentID: "root", started: true } } })
        expect(yield* ran.open(latchOf(kept[0]!))).toEqual({ outcome: "opened" })
        expect(ran.ran).toEqual([])
        expect(ran.logged()).toEqual([])

        const later = yield* start({ now: WEDNESDAY }, { model })
        expect(yield* later.open(latchOf(kept[0]!))).toEqual({ outcome: "failed", message: "the child would not start" })
        expect(later.logged().at(-1)).toBe('{"kind":"done","sessionID":"root","callID":"call","child":"ses_latched1","status":"error"}')
        const malformed = (yield* later.open({ kind: "alarm" })) as { readonly outcome: string; readonly message: string }
        expect(malformed.outcome).toBe("failed")
        expect(malformed.message).toStartWith("not a latch: ")
      }),
    ))

  test("a follow-up to a latched child is refused until it opens", () =>
    scenario(
      Effect.gen(function* () {
        const mark = { hold: "pace", reason: "held", opensAt: now + 60_000, at: now }
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: { kid: { parentID: "root", agent: "worker", latch: mark } } })
        const followUp = yield* plugin.call("subagent", "root", { sessionID: "kid", prompt: "more" })
        expect(followUp.refused?.message).toBe(
          `orchestrate: subagent kid is latched and has not started; it starts by itself at Nov 4, 2026, 10:01:00 AM EST [2026-11-04T15:01:00Z], and its result wakes you. Send it nothing until then, or cancel its latch with wake_cancel and start a new one.`,
        )
        // A cancelled latch's child takes follow-ups again.
        const cancelled = yield* start({ now: WEDNESDAY }, { sessions: { kid: { parentID: "root", agent: "worker", latch: { ...mark, cancelledAt: now } } } })
        expect((yield* cancelled.call("subagent", "root", { sessionID: "kid", prompt: "more" })).refused).toBeUndefined()
      }),
    ))
})

describe("a held start latches on its own model; Codex never implements", () => {
  const now = Date.parse(WEDNESDAY)
  const model = { providerID: "anthropic", id: "claude-opus" }
  const held = { anthropic: { ok: false, measured: true, reason: "all pool accounts are held", retryAt: now + 600_000 } }
  const codexOffered: ReadonlyArray<Offered> = [
    { providerID: "openai", id: "gpt-6-sol", family: "gpt-sol", time: { released: 1 }, variants: [{ id: "medium" }, { id: "high" }] },
    { providerID: "openai", id: "gpt-6.1-sol", family: "gpt-sol", time: { released: 2 }, variants: [{ id: "medium" }, { id: "high" }] },
    { providerID: "openai", id: "gpt-6-luna", family: "gpt-luna", time: { released: 2 }, variants: [{ id: "max" }] },
  ]
  const admits = (asked: Array<string>) => (id: string, role: string): Pace => {
    asked.push(`${id} ${role}`)
    return { ok: true, measured: true, reason: "scripted room" }
  }
  const SOL_MODEL = "openai/gpt-6.1-sol#high"
  const EXPLICIT_OPUS = "anthropic/claude-opus#high"
  const SOL_PARENT = { providerID: "openai", id: "gpt-6.1-sol" }
  const verifying = [
    { start: { agent: "verifier" }, saved: "verifier" },
    { start: { agent: "orchestrate-reviewer" }, saved: "orchestrate-reviewer" },
    { start: { agent: "worker", description: "Check the matrix", step: { role: "verifier", run: "pc", unit: "matrix", round: 1 } }, saved: "verifier" },
  ]
  const requests = [
    { input: {}, saved: SOL_MODEL, refused: false },
    { input: { model: EXPLICIT_OPUS }, saved: EXPLICIT_OPUS, refused: false },
    { input: { model: SOL_MODEL }, saved: SOL_MODEL, refused: true },
  ]
  const catalog = [...codexOffered, { ...model, family: "claude-opus", variants: [{ id: "medium" }, { id: "high" }] }]
  const routed = Schema.decodeUnknownSync(Schema.Struct({ agent: Schema.Literal("verifier"), model: Schema.String }))
  const expectOpus = (value?: string) => {
    const ref = parseModel(value)
    const offered = catalog.find((item) => item.providerID === ref?.providerID && item.id === ref.id)
    expect(offered).toMatchObject({ providerID: "anthropic", family: "claude-opus" })
  }
  const cases = verifying.flatMap((role) => requests.flatMap((request) =>
    [model, SOL_PARENT].flatMap((parent) => [{ pool: {}, waiting: false }, { pool: held, waiting: true }]
      .map((pace) => ({ role, request, parent, ...pace }))),
  ))
  type VerificationCase = (typeof cases)[number]
  type PluginFixture = Effect.Success<ReturnType<typeof start>>
  type VerificationRoute = VerificationCase["role"]["start"] | { readonly sessionID: string }
  const verifyCall = Effect.fnUntraced(function* (plugin: PluginFixture, entry: VerificationCase, route: VerificationRoute, child: string) {
    const before = plugin.kept.length
    const call = yield* plugin.call("subagent", "root", { ...route, ...entry.request.input, prompt: "check" })
    if (entry.request.refused) {
      expect(call.refused?.message).toContain("Claude Opus only, never Codex")
      expect(call.refused?.message).toContain('model: "anthropic/<claude-opus-model-id>"')
      expect(plugin.kept).toHaveLength(before)
      return
    }
    expect(call.refused).toBeUndefined()
    expectOpus(routed(call.input).model)
    if (entry.waiting) {
      expect(call.input).toMatchObject({ sessionID: child })
      expect(plugin.kept).toHaveLength(before + 1)
      const latch = plugin.kept[before]!
      expect(latch).toMatchObject({ child, hold: "pace" })
      expectOpus(latch.subagent.model)
      expect(Number.isFinite(latch.opensAt) && latch.opensAt > now).toBe(true)
      const answer = yield* plugin.runTool(call.input)
      expect(answer.output).toMatchObject({ sessionID: child, status: "latched" })
      return latch
    }
    expect(plugin.kept).toHaveLength(before)
  })
  const verifyReopen = Effect.fnUntraced(function* (plugin: PluginFixture, entry: VerificationCase, latch: Latch) {
    const before = plugin.ran.length
    const opened = Schema.decodeUnknownSync(Opened)(yield* plugin.open(latch))
    if (entry.waiting) {
      expect(opened.outcome).toBe("held")
      if (opened.outcome === "held") expect(Number.isFinite(opened.opensAt) && opened.opensAt > now).toBe(true)
      expect(plugin.ran).toHaveLength(before)
    } else {
      expect(opened).toEqual({ outcome: "opened" })
      expect(plugin.ran).toHaveLength(before + 1)
      const input = plugin.ran[before]?.input
      expect(input).toMatchObject({ sessionID: latch.child })
      expectOpus(routed(input).model)
    }
  })
  test("verification is Opus only across start, continuation and both latch reopen paths", () =>
    scenario(Effect.forEach(cases, (entry) =>
      Effect.gen(function* () {
        const asked: Array<string> = []
        const world = {
          model: entry.parent,
          variants: ["medium", "high"],
          others: catalog,
          sessions: { kid: { parentID: "root", agent: entry.role.saved, started: true } },
          childModels: { kid: SOL_PARENT },
          codex: admits(asked),
        }
        const plugin = yield* start({ now: WEDNESDAY }, { ...world, pool: entry.pool })
        yield* verifyCall(plugin, entry, entry.role.start, "ses_latched1")
        const kept = yield* verifyCall(plugin, entry, { sessionID: "kid" }, "kid")
        const saved = implementorLatch(entry.request.saved, { reason: "kept", models: { primary: entry.request.saved, fallback: SOL_MODEL } })
        const legacy = { ...saved, subagent: { ...saved.subagent, agent: entry.role.saved } }
        yield* verifyReopen(plugin, entry, legacy)
        let continuation = kept
        if (!entry.request.refused && !entry.waiting) {
          const holding = yield* start({ now: WEDNESDAY }, { ...world, pool: held })
          continuation = yield* verifyCall(holding, { ...entry, waiting: true }, { sessionID: "kid" }, "kid")
        }
        // Today's explicit Codex request is refused, but an older build could have persisted it.
        if (!entry.request.refused) {
          expect(continuation).toMatchObject({ child: "kid", context: { continuation: true }, subagent: { prompt: "check" } })
        }
        const followUp: Latch = { ...legacy, child: "kid", context: { ...legacy.context, continuation: true }, ...continuation }
        yield* verifyReopen(plugin, entry, followUp)
        expect(asked).toEqual([])
      }),
      // Each case has its own plugin; an open waits for the others at its opening (OPEN_GATHER_MS), so they run side by side.
      { concurrency: cases.length },
    )), hangGuard("short-fixture"))

  test("Claude's pace admits it: it runs on Opus at the role's effort, and Codex is never asked", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked) })
        const call = yield* plugin.call("subagent", "root", { agent: "verifier", prompt: "x" })
        expect(call.input).toEqual({ agent: "verifier", prompt: "x", model: "anthropic/claude-opus#medium" })
        expect(asked).toEqual([])
        // Its answer names the model it runs on for a kernel cell's handle, and tells the parent nothing more.
        const answer = yield* plugin.runTool(call.input)
        expect(answer.content).toBe("working")
        expect(answer.output).toEqual({ sessionID: "ses_ran", status: "running", output: "working", model: "anthropic/claude-opus#medium" })
      }),
    ))

  test("Codex never implements: a held implementor latches on Opus, mechanical or not, and Codex is never asked", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked), pool: held })
        const call = yield* plugin.call("subagent", "root", { agent: "implementor", description: "Lower the package", mechanical: true, prompt: "x" })
        expect(call.input).toMatchObject({ model: "anthropic/claude-opus#medium", sessionID: "ses_latched1" })
        expect(asked).toEqual([])
      }),
    ))

  test("an implementor naming a Codex model runs on it, and a held one latches on it and opens on it", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked) })
        const call = yield* plugin.call("subagent", "root", { agent: "implementor", model: "openai/gpt-6.1-sol", prompt: "x" })
        expect(call.input).toEqual({ agent: "implementor", prompt: "x", model: "openai/gpt-6.1-sol#medium" })
        expect(plugin.logged()[0]).not.toContain('"reason":"model-dropped"')
        // Held by the Codex pace, it latches on the Codex model it named, and the latch opens on it.
        const codexHeld = (): Pace => ({ ok: false, measured: true, reason: "the Codex 5h window is full", retryAt: now + 600_000 })
        const held = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: codexHeld })
        expect((yield* held.call("subagent", "root", { agent: "implementor", model: "openai/gpt-6.1-sol#high", prompt: "x" })).input).toMatchObject({ model: "openai/gpt-6.1-sol#high", sessionID: "ses_latched1" })
        expect(held.kept.map((each) => each.context)).toEqual([{ reason: "kept", named: true, step: { role: "implementor", ...STEP } }])
        const later = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered })
        expect(yield* later.open(implementorLatch("openai/gpt-6.1-sol#high", { reason: "kept", named: true }))).toEqual({ outcome: "opened" })
        expect(later.ran).toMatchObject([{ input: { model: "openai/gpt-6.1-sol#high" } }])
      }),
    ), hangGuard("short-fixture"))

  test("whatever the codex option says (on, off or on other providers), a new or continued implementor runs on a model it names, and one naming none never runs on Codex", () =>
    scenario(
      Effect.gen(function* () {
        // no-codex-impl r1 M1 (batch c): with `codex: false` the prohibition read an empty provider list.
        const codexOptions: ReadonlyArray<Record<string, unknown>> = [{}, { codex: false }, { codex: { providers: ["azure"] } }, { codex: { providers: ["openai", "azure"] } }]
        const named = ["openai/gpt-6.1-sol", "openai/gpt-6.1-sol#high", "openai/gpt-6.1-luna#max", "azure/gpt-6.1-sol", "openrouter/gpt-6.1-sol", "anthropic/claude-opus-4", undefined]
        for (const option of codexOptions)
          for (const asks of named)
            for (const followUp of [false, true]) {
              const sessions = { root: {}, ses_i: { parentID: "root", agent: "implementor" } }
              const plugin = yield* start({ now: WEDNESDAY, ...option }, { model, variants: ["medium"], others: codexOffered, codex: admits([]), sessions })
              const input = { agent: "implementor", prompt: "x", ...(asks === undefined ? {} : { model: asks }), ...(followUp ? { sessionID: "ses_i" } : {}) }
              const call = yield* plugin.call("subagent", "root", input)
              const runs = (call.input as { model?: string }).model
              const where = JSON.stringify({ option, asks, followUp, runs })
              expect([where, call.refused]).toEqual([where, undefined])
              // The oracle: a model the start names, a Codex one too, is kept, at the role's effort where it offers it (owner, 2026-11-28: "use codec
              // sol fast 6.2 for our sub-agents in ergo"); one that names none never runs on Codex (a gpt- family, on any provider).
              Option.match(Option.fromUndefinedOr(asks), {
                onNone: () => expect([where, runs !== undefined && /(^|\/)gpt-/.test(runs)]).toEqual([where, false]),
                onSome: (named) => expect([where, runs]).toEqual([where, named.replace(/^openai\/gpt-6\.1-sol$/, "$&#medium")]),
              })
            }
      }),
    ), hangGuard("short-fixture"))

  /** An implementor's latch as the wakes hand it to the opener: made on `model`, with the opener's `context`. */
  const implementorLatch = (model: string, context: Latch["context"]): Latch => ({
    kind: "latch",
    id: "w000001",
    sessionID: "root",
    directory: "/work",
    setAt: now,
    child: "ses_latched1",
    subagent: { agent: "implementor", description: "FlowProducer close/add race", prompt: "x", model, from: "build", messageID: "msg", callID: "call" },
    hold: "pace",
    reason: "all pool accounts are held",
    opensAt: now,
    recheckAt: now,
    context,
  })

  test("Codex never implements: an implementor latch kept with a Codex fallback (an older build's) opens on Opus or latches again, never on Codex", () =>
    scenario(
      Effect.gen(function* () {
        // codex-no-implement: the workbox's 66 Codex implementors on 11-10 and 11-11 fell back so; a latch kept then keeps its fallback.
        const latch = implementorLatch("anthropic/claude-opus#medium", { reason: "kept", models: { primary: "anthropic/claude-opus#medium", fallback: "openai/gpt-6.1-sol#high" } })
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked), pool: held })
        expect(yield* plugin.open(latch)).toMatchObject({ outcome: "held" })
        expect(plugin.ran).toEqual([])
        expect(asked).toEqual([])
        // Opus with room: it opens there.
        const later = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked) })
        expect(yield* later.open(latch)).toEqual({ outcome: "opened" })
        expect(later.ran).toMatchObject([{ input: { model: "anthropic/claude-opus#medium" } }])
      }),
    ))

  test("Codex never implements: an implementor whose own model is Codex (a Codex parent's) runs on the newest Opus at its effort", () =>
    scenario(
      Effect.gen(function* () {
        const sol = { providerID: "openai", id: "gpt-6.1-sol-ultrafast" }
        const opus: ReadonlyArray<Offered> = [
          { providerID: "anthropic", id: "claude-opus-5-1", family: "claude-opus", time: { released: 1 }, variants: [{ id: "medium" }] },
          { providerID: "anthropic", id: "claude-opus-5-5", family: "claude-opus", time: { released: 2 }, variants: [{ id: "medium" }, { id: "high" }] },
        ]
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model: sol, variants: ["high"], others: [...codexOffered, ...opus], codex: admits(asked) })
        const call = yield* plugin.call("subagent", "root", { agent: "implementor", prompt: "x" })
        expect(call.input).toEqual({ agent: "implementor", prompt: "x", model: "anthropic/claude-opus-5-5#medium" })
        expect(call.refused).toBeUndefined()
        expect(asked).toEqual([])
        // A verifier never inherits Codex.
        const verifier = yield* plugin.call("subagent", "root", { agent: "verifier", prompt: "x" })
        expect(verifier.input).toEqual({ agent: "verifier", prompt: "x", model: "anthropic/claude-opus-5-5#medium" })
        expect(verifier.refused).toBeUndefined()
        // With no Opus offered, the start is refused: it never runs on Codex.
        const bare = yield* start({ now: WEDNESDAY }, { model: sol, variants: ["high"], others: codexOffered, codex: admits(asked) })
        expect(yield* bare.call("subagent", "root", { agent: "implementor", prompt: "x" })).toMatchObject({ refused: { message: expect.stringContaining("an implementor that names no model never runs on Codex") } })
        // A latch made on Codex opens on Opus, or fails with no Opus offered.
        const latch = implementorLatch("openai/gpt-6.1-sol-ultrafast#high", { reason: "kept" })
        expect(yield* plugin.open(latch)).toEqual({ outcome: "opened" })
        expect(plugin.ran).toMatchObject([{ input: { model: "anthropic/claude-opus-5-5#medium" } }])
        expect(yield* bare.open(latch)).toMatchObject({ outcome: "failed" })
        expect(bare.ran).toEqual([])
      }),
    ))

  test("the spend-evenly pace holds implementors and verifiers on Opus without asking Codex", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const paced = { anthropic: { ok: false, measured: true, soft: true, reason: "the pool's weekly pace is over: its 6 accounts' weeks are at 76.2% used of 100% on average; the spend-evenly line averages 54.5% used of 100% now, and the start holds past it", retryAt: Date.parse(WEDNESDAY) + 86_400_000 } }
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked), pool: paced })
        expect((yield* plugin.call("subagent", "root", { agent: "implementor", prompt: "x" })).input).toMatchObject({ agent: "implementor", model: "anthropic/claude-opus#medium", sessionID: "ses_latched1" })
        expect(plugin.kept).toHaveLength(1)
        expect((yield* plugin.call("subagent", "root", { agent: "verifier", prompt: "x" })).input).toMatchObject({ model: "anthropic/claude-opus#medium", sessionID: "ses_latched2" })
        expect(asked).toEqual([])
      }),
    ), hangGuard("short-fixture"))

  test("a model the call names is kept: held, it latches on it, and Codex is never asked", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, others: codexOffered, codex: admits(asked), pool: held })
        const call = yield* plugin.call("subagent", "root", { agent: "verifier", model: "anthropic/claude-opus-4", prompt: "x" })
        expect(call.input).toMatchObject({ model: "anthropic/claude-opus-4", sessionID: "ses_latched1" })
        expect(asked).toEqual([])
        expect(plugin.kept[0]!.context).toEqual({ reason: "kept", step: { role: "verifier", ...STEP } })
      }),
    ))

  test("a verifier naming its own Opus latches on exactly that model; one naming its role's own model latches as an unnamed start does", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const plugin = yield* start({ now: WEDNESDAY }, { model, variants: ["medium"], others: codexOffered, codex: admits(asked), pool: held })
        const call = yield* plugin.call("subagent", "root", { agent: "verifier", model: "anthropic/claude-opus", description: "Check sso", prompt: "x" })
        expect(call.input).toEqual({ agent: "verifier", description: "Check sso", prompt: "x", model: "anthropic/claude-opus#medium", sessionID: "ses_latched1" })
        expect(asked).toEqual([])
        expect(plugin.kept[0]?.context).toEqual({ reason: "kept", step: { role: "verifier", ...STEP } })
        expect(plugin.logged()[0]).toContain('"kind":"latched"')
        // A role naming its own model latches as an unnamed start does, and the latch keeps the reason.
        const both = yield* start({ now: WEDNESDAY }, { model, others: codexOffered, codex: () => ({ ok: false, measured: true, reason: "5h pace", retryAt: now + 900_000 }), pool: held })
        yield* both.call("subagent", "root", { agent: "implementor", model: "claude-opus", prompt: "x" })
        expect(both.kept[0]!.context).toEqual({ reason: "model-dropped", step: { role: "implementor", ...STEP } })
      }),
    ), hangGuard("short-fixture"))

  test("with no Codex provider, or none offered, a held start latches on Opus as before", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const off = yield* start({ now: WEDNESDAY, codex: false }, { model, others: codexOffered, codex: admits(asked), pool: held })
        expect((yield* off.call("subagent", "root", { agent: "implementor", prompt: "x" })).input).toMatchObject({ sessionID: "ses_latched1" })
        const none = yield* start({ now: WEDNESDAY }, { model, codex: admits(asked), pool: held })
        expect((yield* none.call("subagent", "root", { agent: "implementor", prompt: "x" })).input).toMatchObject({ sessionID: "ses_latched1" })
        expect(asked).toEqual([])
      }),
    ))

  test("over the Sabbath it latches on Opus, and Codex is never asked", () =>
    scenario(
      Effect.gen(function* () {
        const asked: Array<string> = []
        const friday = yield* start({ now: FRIDAY_EVENING }, { model, others: codexOffered, codex: admits(asked), pool: held })
        const call = yield* friday.call("subagent", "root", { agent: "implementor", prompt: "x" })
        expect(call.input).toMatchObject({ model: "anthropic/claude-opus", sessionID: "ses_latched1" })
        expect(friday.kept[0]).toMatchObject({ hold: "sabbath" })
        expect(asked).toEqual([])
      }),
    ))
})

describe("an idle root with units to move or to land", () => {
  const LINE = "idle with units in implement or verify: closure-flake, pkg-lower; start them or name what you wait on."
  const world = {
    sessions: { root: {}, child: { parentID: "root" } },
    steps: { root: ["closure-flake"] },
    runs: [
      {
        name: "p5",
        units: [
          { unit: "closure-flake", state: "implement" },
          { unit: "pkg-lower", state: "implement" },
          { unit: "parser", state: "merged abc1234" },
        ],
      },
      { name: "theirs", units: [{ unit: "audio", state: "implement" }] },
    ],
  }

  test("is steered once with one marked line; going idle again does not nudge again until new input", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toEqual([{ sessionID: "root", text: LINE, description: LINE, metadata: { [MARK]: true }, delivery: "steer", resume: true }])
        // The nudge's own arrival is not new input; the root answers it and goes idle again.
        yield* plugin.enqueue("root", { type: "synthetic", metadata: { [MARK]: true } })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(1)
        // A worker's notice or the owner's prompt is new input: the next idle period nudges again.
        yield* plugin.enqueue("root", { type: "synthetic", metadata: { other: true } })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(2)
        yield* plugin.enqueue("root", { type: "user" })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(3)
      }),
    ))

  test("an idle that comes while input heard during the turn still waits in the inbox does not nudge; the turn that takes it decides", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        // The owner's prompt came during the turn: the host runs the idle hook before the execution takes it.
        const prompt = yield* plugin.enqueue("root", { type: "user" }, false)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toEqual([])
        // The next turn takes it and ends with nothing running: that idle nudges.
        yield* plugin.deliver("root", prompt)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(1)
      }),
    ))

  test("a queued prompt the owner takes back (inbox cancelled) no longer waits: the next idle nudges", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        const prompt = yield* plugin.enqueue("root", { type: "user" }, false)
        yield* plugin.cancel("root", prompt)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(1)
      }),
    ))

  test("queued prompts merged into one (the originals cancelled, the merged one delivered) no longer wait: the next idle nudges", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        const first = yield* plugin.enqueue("root", { type: "user" }, false)
        const second = yield* plugin.enqueue("root", { type: "user" }, false)
        // The host enqueues the merged prompt, cancels the originals, and the turn takes the merged one.
        yield* plugin.enqueue("root", { type: "user" })
        yield* plugin.cancel("root", first)
        yield* plugin.cancel("root", second)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toHaveLength(1)
      }),
    ))

  test("verify and accepted units from the status plugin: unverified legacy ready/verify nudges to verify, accepted nudges to land", () =>
    scenario(
      Effect.gen(function* () {
        const withUnits = (units: ReadonlyArray<{ readonly unit: string; readonly state: string; readonly since?: string; readonly verdict?: string; readonly cadence?: string }>) =>
          start({ now: WEDNESDAY }, { ...world, runs: [{ name: "p5", units: [{ unit: "closure-flake", state: "merged abc1234" }, ...units] }] })
        const minutesAgo = (minutes: number) => new Date(stamp() - minutes * 60_000).toISOString().slice(0, 16) + "Z"
        // Legacy "ready" without an accepted verdict reads as awaiting verify.
        const legacy = yield* withUnits([{ unit: "hotfix", state: "ready", since: minutesAgo(1) }])
        // Accepted verify units nudge to land immediately, ignoring any older cadence field.
        const slow = yield* withUnits([{ unit: "lexer", state: "verify", verdict: "accepted r1", since: minutesAgo(5), cadence: "3 ready or 60 min" }])
        const three = yield* withUnits([
          { unit: "lexer", state: "verify", verdict: "accepted r1" },
          { unit: "parser", state: "verify", verdict: "accepted r1" },
          { unit: "docs", state: "verify", verdict: "accepted r1" },
        ])
        for (const plugin of [legacy, slow, three]) yield* plugin.idle("root")
        const LAND = 'land them with orchestrate({ action: "land" }).'
        const VERIFY = 'verify them with orchestrate({ action: "verify" }).'
        for (const plugin of [legacy, slow, three]) yield* plugin.complete
        expect(legacy.nudges.map((nudge) => nudge.text)).toEqual([`idle with units awaiting verify: hotfix; ${VERIFY}`])
        expect(slow.nudges.map((nudge) => nudge.text)).toEqual([`idle with units accepted to land: lexer; ${LAND}`])
        expect(three.nudges.map((nudge) => nudge.text)).toEqual([`idle with units accepted to land: lexer, parser, docs; ${LAND}`])
      }),
    ))

  test("a subagent's session, work still running, the Sabbath, or a run that is not its: no nudge", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        yield* plugin.idle("child")
        yield* plugin.idle("root", [{ kind: "shell", sessionID: "root", shellID: "sh_1", command: "bun test" }])
        const stranger = yield* start({ now: WEDNESDAY }, { ...world, steps: { root: ["audio-x"] } })
        yield* stranger.idle("root")
        const friday = yield* start({ now: FRIDAY_EVENING }, world)
        yield* friday.idle("root")
        for (const started of [plugin, stranger, friday]) yield* started.complete
        expect([plugin.nudges, stranger.nudges, friday.nudges]).toEqual([[], [], []])
      }),
    ))

  test("a wake, a question to the owner or a named wait holds it", () =>
    scenario(
      Effect.gen(function* () {
        const held = (holds: Partial<Holds>) => start({ now: WEDNESDAY }, { ...world, holds: { root: { ...NO_HOLDS, ...holds } } })
        const plugins = [yield* held({ wakes: 1 }), yield* held({ questions: 1 }), yield* held({ needsYou: ["Pick a format"] }), yield* held({ waits: ["owner review"] })]
        for (const plugin of plugins) yield* plugin.idle("root")
        for (const plugin of plugins) yield* plugin.complete
        expect(plugins.map((plugin) => plugin.nudges.length)).toEqual([0, 0, 0, 0])
      }),
    ))

  test("while the owner drafts to it, it waits; a draft that ends with no input nudges it, one that is sent does not", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world)
        expect(yield* plugin.draft({ sessionID: "root", client: "tui-1", drafting: true })).toEqual({ ok: true })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toEqual([])
        yield* plugin.draft({ sessionID: "root", client: "tui-1", drafting: false })
        yield* TestClock.adjust(RECHECK_MS / 2)
        expect(plugin.nudges).toEqual([])
        yield* TestClock.adjust(RECHECK_MS / 2)
        yield* plugin.complete
        expect(plugin.nudges.map((nudge) => nudge.text)).toEqual([LINE])

        const sent = yield* start({ now: WEDNESDAY }, world)
        yield* sent.draft({ sessionID: "root", client: "tui-1", drafting: true })
        yield* sent.idle("root")
        yield* sent.draft({ sessionID: "root", client: "tui-1", drafting: false })
        yield* sent.enqueue("root", { type: "user" })
        yield* TestClock.adjust(RECHECK_MS + 200)
        yield* sent.complete
        expect(sent.nudges).toEqual([])
        // A report that is not one is refused without a word.
        expect(yield* sent.draft({ sessionID: "root" })).toEqual({ ok: false })
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("a nudge the host refuses is not tried again in that idle period", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { ...world, refuseNudge: "session busy" })
        yield* plugin.idle("root")
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.nudges).toEqual([])
      }),
    ))
})

describe("a root whose run saw an older skill", () => {
  const DIR = "/nonexistent/loop-probe-x/p5"
  const SEEN = { run: "p5", unit: Option.none<string>(), name: SKILL_SEEN }
  /** The version the run's `skill-seen` document holds, its newest revision. */
  const seenIn = (docs: RunDocsTest.Store) => Option.map(Arr.last(docs.docs.get(RunDocsTest.keyOf(SEEN)) ?? []), (revision) => revision.body)
  /** The run's documents: the version it saw (none: never seen) and its plan, holding `departures`. */
  const docsOf = (seen: Option.Option<string>, departures: ReadonlyArray<string>) => {
    const docs = RunDocsTest.empty()
    if (Option.isSome(seen)) RunDocsTest.seed(docs, SEEN, seen.value, 0)
    RunDocsTest.seed(docs, { run: "p5", unit: Option.none(), name: PLAN }, ["# Plan", ...departures].join("\n"), 0)
    return docs
  }
  const history = (count: number) => Array.from({ length: count }, (_, n) => ({ hash: `${n}`.repeat(40), subject: `feat(orchestrate): change ${n}` }))
  const world = (seen: Option.Option<string>, departures: ReadonlyArray<string> = []) => ({
    sessions: { root: {}, child: { parentID: "root" } },
    steps: { root: ["lexer"] },
    runs: [{ name: "p5", dir: DIR, units: [{ unit: "lexer", state: "merged abc1234" }] }],
    skill: { history: history(3) },
    docs: docsOf(seen, departures),
  })

  test("a newer skill: one note with the commit subjects since, newest first, and the run's departures; the run then records the new version", () =>
    scenario(
      Effect.gen(function* () {
        const state = world(Option.some("0".repeat(40)), ["Departs from Heavy checks fit the machine: benchmarks need the whole box"])
        const plugin = yield* start({ now: WEDNESDAY }, state)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.notes).toHaveLength(1)
        const [note] = plugin.notes
        expect(note).toMatchObject({ sessionID: "root", metadata: { [DRIFT_MARK]: true }, delivery: "steer", resume: true })
        expect(note?.text).toBe(
          [
            "The orchestrate skill changed since run p5 saw it (0000000..2222222, 2 commits):",
            "- feat(orchestrate): change 2",
            "- feat(orchestrate): change 1",
            "Run p5's departures, to check against these changes:",
            "- plan:2: Departs from Heavy checks fit the machine: benchmarks need the whole box",
            "Reconcile the run's rules file once, as the orchestrate skill's references/run-rules.md says (When the skill changes). This note comes once per skill version.",
          ].join("\n"),
        )
        expect(note?.description).toBe("orchestrate skill changed since p5 saw it: reconcile the run's rules files")
        expect(seenIn(state.docs)).toEqual(Option.some("2".repeat(40)))
        // The idle nudge is its own: the run holds nothing to move, so none came.
        expect(plugin.nudges).toEqual([])
      }),
    ))

  test("the same skill: no note", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, world(Option.some("2".repeat(40))))
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.notes).toEqual([])
      }),
    ))

  test("idle twice, or twice at once, on one newer version: one note; the next version brings one more", () =>
    scenario(
      Effect.gen(function* () {
        const state = world(Option.some("1".repeat(40)))
        const plugin = yield* start({ now: WEDNESDAY }, state)
        yield* Effect.all([plugin.idle("root"), plugin.idle("root")], { concurrency: "unbounded" })
        yield* plugin.complete
        expect(plugin.notes).toHaveLength(1)
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.notes).toHaveLength(1)
        expect(plugin.notes[0]?.text).toStartWith("The orchestrate skill changed since run p5 saw it (1111111..2222222, 1 commit):\n- feat(orchestrate): change 2\n")
        state.skill.history.push({ hash: "3".repeat(40), subject: "fix(orchestrate): change 3" })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(plugin.notes).toHaveLength(2)
        expect(plugin.notes[1]?.text).toStartWith("The orchestrate skill changed since run p5 saw it (2222222..3333333, 1 commit):\n- fix(orchestrate): change 3\n")
      }),
    ))

  test("a run never seen records its version silently; a subagent, a run not its own, an older skill or the Sabbath: no note", () =>
    scenario(
      Effect.gen(function* () {
        const fresh = world(Option.none())
        const first = yield* start({ now: WEDNESDAY }, fresh)
        yield* first.idle("root")
        yield* first.complete
        expect(seenIn(fresh.docs)).toEqual(Option.some("2".repeat(40)))
        const behind = world(Option.some("0".repeat(40)))
        const child = yield* start({ now: WEDNESDAY }, behind)
        yield* child.idle("child")
        const stranger = yield* start({ now: WEDNESDAY }, { ...behind, steps: { root: ["audio"] } })
        yield* stranger.idle("root")
        // The checkout moved back: the installed version is older than the one the run saw.
        const ahead = { ...world(Option.some("2".repeat(40))), skill: { history: history(3), installed: "1".repeat(40) } }
        const older = yield* start({ now: WEDNESDAY }, ahead)
        yield* older.idle("root")
        const friday = yield* start({ now: FRIDAY_EVENING }, behind)
        yield* friday.idle("root")
        for (const plugin of [child, stranger, older, friday]) yield* plugin.complete
        expect([first.notes, child.notes, stranger.notes, older.notes, friday.notes]).toEqual([[], [], [], [], []])
        expect(seenIn(behind.docs)).toEqual(Option.some("0".repeat(40)))
        expect(seenIn(ahead.docs)).toEqual(Option.some("2".repeat(40)))
      }),
    ))

  test("a note the host refuses is not recorded, so the next idle tries again", () =>
    scenario(
      Effect.gen(function* () {
        const state = world(Option.some("0".repeat(40)))
        const plugin = yield* start({ now: WEDNESDAY }, { ...state, refuseNudge: "session busy" })
        yield* plugin.idle("root")
        yield* plugin.complete
        expect(seenIn(state.docs)).toEqual(Option.some("0".repeat(40)))
      }),
    ))
})

describe("the agents", () => {
  test("each role gets its definition and the roles' window, each primary agent the 400k window; compaction keeps the files", () =>
    scenario(
      Effect.gen(function* () {
        // The roles' transform alone: the question tools' swap is a second one (cmd/orchestrate/asking.sim.test.ts).
        const plugin = yield* start({ now: WEDNESDAY, subagents: "owner" })
        const agents: Record<string, EditedAgent> = {}
        for (const [id, mode] of [["build", "primary"], ["explore", "subagent"], ["verifier", "subagent"], ["worker", "subagent"]] as const)
          agents[id] = { id, mode, permissions: [], request: { settings: {} } }
        agents.hidden = { id: "hidden", mode: "primary", hidden: true, permissions: [], request: { settings: {} } }
        agents.build!.permissions.push({ action: "question", resource: "*", effect: "allow" })
        const chosen: Array<string> = []
        const editor = {
          list: () => Object.values(agents),
          get: (id: string) => agents[id],
          default: (id: string) => void chosen.push(id),
          // As the fork's editor: an agent not there yet is made, then edited.
          update: (id: string, edit: (agent: EditedAgent) => void) => {
            if (!Object.hasOwn(agents, id)) agents[id] = { id, mode: "primary", permissions: [], request: { settings: {} } }
            const agent = agents[id]
            if (agent) {
              edit(agent)
              agent.id = id
            }
          },
        }
        expect(plugin.transforms).toHaveLength(1)
        plugin.transforms[0]!(editor)
        expect([WINDOW, ROLE_WINDOW]).toEqual([400_000, 270_000])
        expect(agents.build!.request.settings.compactionWindow).toBe(WINDOW)
        // The orchestrator: build's fields under its own name, primary, the default, with the window.
        expect(chosen).toEqual(["orchestrator"])
        expect(agents.orchestrator).toMatchObject({ id: "orchestrator", mode: "primary", permissions: agents.build!.permissions, request: { settings: { compactionWindow: WINDOW } } })
        expect(agents.orchestrator!.request.settings.cacheTTL).toBeUndefined()
        expect(agents.orchestrator!.permissions).not.toBe(agents.build!.permissions)
        expect(agents.hidden!.request.settings.compactionWindow).toBeUndefined()
        expect(agents.explore!.request.settings.compactionWindow).toBeUndefined()
        expect(agents.verifier).toMatchObject({
          description: definitions.verifier.description,
          system: definitions.verifier.system,
          mode: "subagent",
          permissions: definitions.verifier.permissions,
          request: { settings: { compactionWindow: ROLE_WINDOW, cacheTTL: "5m" } },
        })
        for (const role of ROLES) expect(agents[role]!.request.settings.compactionWindow).toBe(ROLE_WINDOW)
        // Roles cache for five minutes; the main agent keeps the provider's lifetime.
        expect(agents.worker!.request.settings.cacheTTL).toBe("5m")
        expect(agents.build!.request.settings.cacheTTL).toBeUndefined()

        // The keep-list follows the conversation as a user message, leaving the system and the messages before it (and
        // so the cached prefix) as they were.
        const system: Array<unknown> = []
        const conversation = [{ role: "user", content: [{ type: "text", text: "Fix the parser." }] }]
        const messages: Array<unknown> = [...conversation]
        for (const hook of plugin.hooks.compaction ?? []) yield* hook({ system, messages })
        expect(system).toEqual([])
        expect(messages).toEqual([...conversation, { role: "user", content: [{ type: "text", text: KEEP }] }])
      }),
    ))

  test("each request the orchestrator makes, the turn's, the host's own (generate) and the summary's (its checkpoint named summary), carries its section exactly once after build's prompt; another agent's none", () =>
    scenario(
      Effect.gen(function* () {
        // The orchestrator's compaction asks the model only when its checkpoint is named summary (by default it is the
        // view of its log, no request): then the summary's request carries the section like the turn's.
        const plugin = yield* start({ now: WEDNESDAY, checkpoint: { [ORCHESTRATOR]: "summary" } })
        const BUILD_PROMPT = "You are the build agent."
        const count = (text: string) => text.split(orchestrator.section).length - 1
        for (const name of ["context", "generate", "compaction"]) {
          const sent = (agent: string) =>
            Effect.gen(function* () {
              const event = { sessionID: "root", agent, system: [{ type: "text" as const, text: BUILD_PROMPT }, { type: "text" as const, text: "env" }], messages: [] }
              for (const hook of plugin.hooks[name] ?? []) yield* hook(event)
              return event.system
            })
          const orchestrated = yield* sent(ORCHESTRATOR)
          expect([name, orchestrated.map((part) => count(part.text))]).toEqual([name, [1, 0]])
          expect(orchestrated[0]?.text.startsWith(BUILD_PROMPT)).toBe(true)
          expect(orchestrated[1]?.text).toBe("env")
          expect([name, yield* sent("build")]).toEqual([name, [{ type: "text", text: BUILD_PROMPT }, { type: "text", text: "env" }]])
        }
      }),
    ))
})

describe("a verifier's verdict and a root's compaction, with no machine", () => {
  /** A root's step sessions: each a role's child of `root`, with the hand-back it ends on. */
  const steps = (said: Readonly<Record<string, { readonly agent: string; readonly lastWords?: string; readonly directory?: string }>>) => ({
    root: {},
    ...Object.fromEntries(Object.entries(said).map(([id, session]) => [id, { parentID: "root", ...session }])),
  })
  type Plugin = Effect.Success<ReturnType<typeof start>>
  /** A background step started and answered with its child, as the host does. */
  const begin = (plugin: Plugin, input: Record<string, unknown>, child: string) =>
    Effect.gen(function* () {
      const called = yield* plugin.call("subagent", "root", input)
      expect(called.refused).toBeUndefined()
      yield* plugin.finish({ input, status: "completed", result: { metadata: { sessionID: child, status: "running" } } })
    })
  const verifier = (batch: string) => ({ agent: "verifier", step: { run: "pc", unit: batch, round: 1 }, description: "Verify it", prompt: "v", background: true })

  test("a root that runs units is told its status, its ledger and the re-read once per compaction; a subagent and a root that runs none are not", () =>
    scenario(
      Effect.gen(function* () {
        const runs: ReadonlyArray<Run> = [{ name: "app", units: [{ unit: "alpha", state: "ready" }, { unit: "beta", state: "implement" }] }]
        const plugin = yield* start(
          { now: WEDNESDAY },
          { sessions: { ...steps({ ses_a: { agent: "implementor" } }), quiet: {} }, runs, steps: { root: ["alpha"], ses_a: ["alpha"] } },
        )
        yield* plugin.compacted("root", "evt_1")
        yield* plugin.compacted("root", "evt_1")
        yield* plugin.compacted("ses_a", "evt_2")
        yield* plugin.compacted("quiet", "evt_3")
        yield* plugin.complete
        expect(plugin.briefs).toHaveLength(1)
        const brief = plugin.briefs[0]!
        expect(brief).toMatchObject({ sessionID: "root", delivery: "steer", resume: false, metadata: { [OpenCodeSteer.BRIEF_MARK]: true } })
        expect(brief.text).toBe(
          [
            "orchestrate: run app:",
            "- alpha: verify · no lane",
            "- beta: implement · no lane",
            "next: wait for the hand-backs of beta (implementing).",
            "",
            "Your ledger, as it stood at the compaction:",
            "Queue: nothing open.",
            "Subagents: none running, latched or waiting on you.",
            "Wakes, monitors and jobs: none.",
            "",
            'Re-read your plan (plan.md in the run dir) and run `orchestrate({ action: "status" })` before any other action.',
          ].join("\n"),
        )
      }),
    ))

  test("a second verifier while one runs, and a land of any Rift, are let through: no batch rule refuses", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({ now: WEDNESDAY }, { sessions: steps({ ses_a: { agent: "implementor" }, ses_v: { agent: "verifier" }, ses_w: { agent: "verifier" } }) })
        yield* begin(plugin, { agent: "implementor", step: { run: "pc", unit: "alpha", round: 1 }, description: "alpha (folds: beta/M1) (departs: owner)", prompt: "go", background: true }, "ses_a")
        expect((yield* plugin.call("work", "root", { action: "land", workspaces: ["alpha"] })).refused).toBeUndefined()
        yield* begin(plugin, verifier("batch-1"), "ses_v")
        yield* begin(plugin, verifier("alpha"), "ses_w")
        expect((yield* plugin.call("work", "root", { action: "land", workspaces: ["beta"] })).refused).toBeUndefined()
      }),
    ))

  test("subagent-handle: the live sessions read a session whose last turn was interrupted as stopped, and no other", () => {
    const fresh: StepHostSession = { time: {}, location: { directory: "/work" } }
    const ended = (outcome: "succeeded" | "failed" | "interrupted"): StepHostSession => ({ ...fresh, outcome })
    expect(stepSessionOf(ended("interrupted"))).toEqual({ started: true, stopped: true, directory: "/work" })
    expect(stepSessionOf(ended("succeeded"))).toEqual({ started: true, stopped: false, directory: "/work" })
    expect(stepSessionOf(ended("failed")).stopped).toBe(false)
    expect(stepSessionOf(fresh)).toEqual({ started: false, stopped: false, directory: "/work" })
  })

  test("B3: a verifier's accepted verdict does not publish the fleet target at verdict (fleet publishes at land)", () =>
    scenario(
      Effect.gen(function* () {
        const fleet: Array<FleetTest.Asked> = []
        const sessions = steps({
          ses_v: { agent: "verifier", lastWords: "verifier batch-1 r1: changes findings-batch-1", directory: "/checkouts/dotfiles" },
          ses_w: { agent: "verifier", lastWords: "verifier batch-2 r1: accepted findings-batch-2", directory: "/checkouts/dotfiles" },
          ses_i: { agent: "implementor", lastWords: "verifier batch-3 r1: accepted findings-batch-3" },
        })
        const plugin = yield* start({ now: WEDNESDAY }, { sessions, fleet })
        yield* begin(plugin, verifier("batch-1"), "ses_v")
        yield* plugin.idle("ses_v")
        yield* begin(plugin, { agent: "implementor", step: { run: "pc", unit: "alpha", round: 1 }, description: "Build it", prompt: "go", background: true }, "ses_i")
        yield* plugin.idle("ses_i")
        yield* begin(plugin, verifier("batch-2"), "ses_w")
        yield* plugin.idle("ses_w")
        yield* plugin.complete
        expect(fleet).toEqual([])
      }),
    ))

  test("agy runs every role: a verifier, implementor or planner start on agent agy is accepted on agy with no pace hold, and a new step's prompt opens with its protocol", () =>
    scenario(
      Effect.gen(function* () {
        const fleet: Array<FleetTest.Asked> = []
        const sessions = steps({ ses_g: { agent: "agy", lastWords: "verifier batch-5 r1: accepted findings-batch-5", directory: "/checkouts/dotfiles" } })
        // The pool holds the parent's model: a Claude step would latch, an agy worker runs on agy's own quota.
        const retryAt = Date.parse("2026-12-02T18:00:00Z")
        const plugin = yield* start({ now: WEDNESDAY }, { sessions, fleet, model: { providerID: "anthropic", id: "claude-opus" }, pool: { anthropic: { ok: false, measured: true, reason: "over the weekly line", retryAt } } })
        const asks = [
          { agent: "agy", step: { role: "verifier", run: "pc", unit: "batch-5", round: 1 }, description: "Verify it", prompt: "verify it", background: true },
          { agent: "agy", step: { role: "implementor", run: "pc", unit: "alpha", round: 1 }, description: "build it (lane: /x/alpha)", prompt: "build it", background: true },
          { agent: "agy", description: "A routing plan", prompt: "plan it", background: true },
        ]
        const called = []
        for (const ask of asks) called.push(yield* plugin.call("subagent", "root", ask))
        // None refused, each on agy, none given a model or held into a latch.
        expect(called.filter((call) => Predicate.isNotUndefined(call.refused))).toEqual([])
        expect(called.map((call) => call.input)).toMatchObject(asks.map((ask) => ({ agent: "agy", description: ask.description })))
        expect(called.map((call) => ["model", "sessionID"].some((key) => Object.hasOwn(Object(call.input), key)))).toEqual([false, false, false])
        const prompts = called.map((call) => Schema.decodeUnknownSync(Schema.Struct({ prompt: Schema.String }))(call.input).prompt)
        expect([definitions.verifier.system, definitions.implementor.system, "plan it"].map((head, at) => Option.exists(Arr.get(prompts, at), (prompt) => prompt.startsWith(head)))).toEqual([true, true, true])
        yield* plugin.finish({ input: asks[0], status: "completed", result: { metadata: { sessionID: "ses_g", status: "running" } } })
        yield* plugin.idle("ses_g")
        yield* plugin.complete
        // Verdict alone does not publish the fleet target; publishing happens at land.
        expect(fleet).toEqual([])
      }),
    ))

  test("M1, M2: Verdicts.publish at land records once per (batch, pushed commit) from the batch's brief on the ledger, notes published/refused in its run, reminds root on refusal, and stays silent for other repositories", () => {
    const fleet: Array<FleetTest.Asked> = []
    const reminded: Array<{ readonly sessionID: string; readonly text: string; readonly description: string }> = []
    const target = { dotfiles: "d".repeat(40), fork: "f".repeat(40), batch: "batch-1" }
    const outcomes = new Map<string, FleetOutcome>([
      ["batch-1", FleetOutcome.Recorded({ target })],
      ["batch-2", FleetOutcome.Refused({ reason: "the batch batch-2's brief lacks the fork head" })],
    ])
    const fleetOutcome = (asked: FleetTest.Asked) => Option.getOrElse(Option.fromNullishOr(outcomes.get(asked.batch)), () => FleetOutcome.Off())
    const fleetCovers = (directory: string) => Option.some(directory.startsWith("/checkouts/dotfiles"))
    const docs = RunDocsTest.empty()
    RunDocsTest.seed(docs, { run: "p1", unit: Option.none(), name: "batch-1" }, "Heads:\n- dotfiles d\n", 0)
    const layer = verdictLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          FleetTest.layer(fleet, fleetOutcome, fleetCovers),
          RunDocsTest.layer(docs),
          Layer.succeed(Remind, Remind.of({ remind: (sessionID, note) => Effect.sync(() => void reminded.push({ sessionID, ...note })) })),
        ),
      ),
    )
    return scenario(
      Effect.gen(function* () {
        const verdicts = yield* Verdicts
        const publish = (batch: string, checkout: string, dotfiles: string) =>
          verdicts.publish({ root: Option.some("root"), batch, run: Option.some("p1"), report: Option.none(), checkout, dotfiles })
        // Dotfiles land: published once (second identical call deduplicated), from the brief the ledger holds.
        yield* publish("batch-1", "/checkouts/dotfiles", target.dotfiles)
        yield* publish("batch-1", "/checkouts/dotfiles", target.dotfiles)
        expect(fleet).toEqual([{ report: "", batch: "batch-1", dotfiles: target.dotfiles, text: "Heads:\n- dotfiles d\n" }])
        expect(docs.notes.some((each) => each.run === "p1" && each.line.includes("fleet: batch-1 accepted; published the verified target"))).toBe(true)
        expect(reminded).toEqual([])
        // Refused land publish: noted in the run and reminded to root.
        yield* publish("batch-2", "/checkouts/dotfiles", "e".repeat(40))
        const said = "fleet: batch-2 accepted, but NOT published: the batch batch-2's brief lacks the fork head. Every host stays on the last published target."
        expect(reminded).toEqual([{ sessionID: "root", text: expect.stringContaining(said), description: FLEET_DESCRIPTION }])
        expect(docs.notes.filter((each) => each.line.endsWith(said)).map((each) => each.run)).toEqual(["p1"])
        // Another repository's land: not covered, silent.
        yield* publish("batch-288", "/workspaces/.work/bite", "a".repeat(40))
        expect(fleet).toHaveLength(2)
        expect(docs.notes.filter((each) => each.line.includes("batch-288"))).toEqual([])
      }).pipe(Effect.provide(layer)),
    )
  })
})

// orch-late-drop item 2: a restart in the Sabbath rest (a crash, a restart by hand) resumes the turns the old server
// left running; each waits for the rest's end before its next model request. Outside the rest it goes as today.
describe("a turn resumed after a restart", () => {
  const FRIDAY_NIGHT = Date.parse("2026-10-30T23:00:00Z")
  const END = rest(FRIDAY_NIGHT, KNOWLTON).end
  const resumed = (created: number) => [
    { type: "user", text: "go", time: { created: created - 3_600_000 } },
    { type: "synthetic", text: "The server restarted while you were working.", metadata: { notice: RESTART_NOTICE }, time: { created } },
  ]
  /** The plugin on the test clock at `now`, with `root`'s turn resumed by a restart notice written then. */
  const restarted = (now: number) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now)
      const plugin = yield* start({})
      plugin.contexts.set("root", resumed(now))
      return plugin
    })

  test("in the rest, the resumed turn makes no model request until the rest ends; a prompt's turn asks at once", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* restarted(FRIDAY_NIGHT)
        plugin.contexts.set("other", [{ type: "user", text: "go", time: { created: FRIDAY_NIGHT } }])
        yield* plugin.modelRequest("other")
        const held = yield* Effect.forkChild(plugin.modelRequest("root"))
        yield* TestClock.adjust(END - FRIDAY_NIGHT - 60_000)
        expect(held.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(60_000)
        yield* Fiber.join(held)
        expect(yield* Clock.currentTimeMillis).toBe(END)
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("outside the rest, the resumed turn asks at once", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* restarted(Date.parse(WEDNESDAY))
        yield* plugin.modelRequest("root")
        expect(yield* Clock.currentTimeMillis).toBe(Date.parse(WEDNESDAY))
      }).pipe(Effect.provide(TestClock.layer())),
    ))
})

// sabbath-latch r2: no subagent works over the Sabbath. A subagent's turn the pool wakes inside the rest (its held
// send's wake) makes no model request until the rest ends; a root's goes at once (the owner may be speaking to it).
describe("a subagent's model request in the rest", () => {
  const WOKEN = Date.parse("2026-12-05T15:04:00Z")
  const END = rest(WOKEN, KNOWLTON).end
  const sessions = { root: {}, kid: { parentID: "root", agent: "worker" } }
  const woken = (now: number) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now)
      const plugin = yield* start({}, { sessions })
      plugin.contexts.set("kid", [{ type: "synthetic", text: "The pool hold that ended your last turn has opened.", time: { created: now } }])
      return plugin
    })

  test("waits until the rest ends and is sent once then; a root's at the same clock is sent at once", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* woken(WOKEN)
        yield* plugin.modelRequest("root")
        expect(yield* Clock.currentTimeMillis).toBe(WOKEN)
        const held = yield* Effect.forkChild(plugin.modelRequest("kid"))
        yield* TestClock.adjust(END - WOKEN - 60_000)
        expect(held.pollUnsafe()).toBeUndefined()
        expect(plugin.ran).toEqual([])
        yield* TestClock.adjust(60_000)
        yield* Fiber.join(held)
        expect(yield* Clock.currentTimeMillis).toBe(END)
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("outside the rest it is sent at once", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* woken(Date.parse(WEDNESDAY))
        yield* plugin.modelRequest("kid")
        expect(yield* Clock.currentTimeMillis).toBe(Date.parse(WEDNESDAY))
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("a shutdown ends the wait at once", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* woken(WOKEN)
        const held = yield* Effect.forkChild(plugin.modelRequest("kid"))
        yield* TestClock.adjust(1_000)
        expect(held.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(held)
        expect(yield* Clock.currentTimeMillis).toBe(WOKEN + 1_000)
      }).pipe(Effect.provide(TestClock.layer())),
    ))
})

describe("the options", () => {
  const decode = Schema.decodeUnknownSync(Options)
  const defaults = {
    ledgerBinary: DEFAULT_LEDGER_BINARY,
    fullAgent: false,
    codex: { providers: ["openai"], script: CODEX_BUDGET },
    skill: SKILL_DIR,
    subagents: SUBAGENTS,
  }

  test("each absent option takes its default; an undefined one is absent", () => {
    expect(decode({})).toEqual(defaults)
    expect(decode({ ledgerBinary: undefined, now: undefined, place: undefined, codex: undefined })).toEqual(defaults)
    expect(decode({ codex: {} }).codex).toEqual(defaults.codex)
  })

  test("the ones given are read as the plugin uses them", () => {
    const place = { name: "Lisbon", lat: 38.7, lon: -9.1, timeZone: "Europe/Lisbon" }
    expect(
      decode({ ledgerStore: "/l.db", ledgerBinary: "/o", now: WEDNESDAY, place, fullAgent: true, codex: { providers: ["openai", "sim"] } }),
    ).toEqual({
      ledgerStore: "/l.db",
      ledgerBinary: "/o",
      now: Date.parse(WEDNESDAY),
      place,
      fullAgent: true,
      codex: { providers: ["openai", "sim"], script: CODEX_BUDGET },
        skill: SKILL_DIR,
      subagents: "orchestrator",
    })
    expect(decode({ subagents: "owner" }).subagents).toBe("owner")
    expect(decode({ skill: "/s" }).skill).toBe("/s")
    expect(decode({ codex: false }).codex).toBe(false)
    expect(decode({ codex: { pool: true } }).codex).toEqual({ ...defaults.codex, pool: true })
    // The batch machine's options an older install wrote are ignored: no ledger, cadence, guard or drops journal is kept.
    expect(decode({ ledger: "/m.jsonl", cadence: { ready: 0, waitMs: 1 }, guard: "loud", drops: "/d.jsonl" })).toEqual(defaults)
  })

  test("a malformed option stops the plugin at setup, naming the option", async () => {
    const malformed: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ ledgerStore: null }, '["ledgerStore"]'],
      [{ now: "someday" }, '["now"]'],
      [{ place: "home" }, '["place"]'],
      [{ place: { name: "Lisbon" } }, '["place"]["lat"]'],
      [{ fullAgent: "yes" }, '["fullAgent"]'],
      [{ codex: true }, '["codex"]'],
      [{ codex: { providers: ["openai", 7] } }, '["codex"]["providers"][1]'],
      [{ skill: 7 }, '["skill"]'],
    ]
    for (const [options, path] of malformed) {
      const exit = await Effect.runPromise(Effect.exit(Effect.scoped(start(options))))
      expect(exit._tag).toBe("Failure")
      const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined
      expect(reason?._tag).toBe("Die")
      const message = reason?._tag === "Die" ? String((reason.defect as Error).message) : ""
      expect(message).toStartWith("dotfiles-opencode.orchestrate: invalid options: ")
      expect(message).toContain(`at ${path}`)
    }
  })
})

describe("the server's runtime graph", () => {
  const ROOT = join(HERE, "../..")
  const scanners = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) }
  /** Every module `seed` reaches at runtime (type-only imports left out), through the workspace, by its path or package specifier. */
  const reachOf = (seed: string): ReadonlySet<string> => {
    const reached = new Set<string>()
    const pending = [seed]
    for (const file of pending)
      for (const each of Match.value(file.endsWith(".tsx")).pipe(Match.when(true, () => scanners.tsx), Match.orElse(() => scanners.ts)).scanImports(readFileSync(file, "utf8").replace(/^#!.*\n/, "\n"))) {
        const local = each.path.startsWith(".") || each.path.startsWith("@dotfiles/")
        const target = Match.value(local).pipe(Match.when(true, () => realpathSync(Bun.resolveSync(each.path, dirname(file)))), Match.orElse(() => each.path))
        if (reached.has(target)) continue
        reached.add(target)
        if (target.startsWith("/") && !target.includes("/node_modules/") && /\.(ts|tsx)$/.test(target)) pending.push(target)
      }
    return reached
  }

  test("reaches no platform implementation and not the record CLI's composition: the host gives the plugin its files, paths and processes", () => {
    const reached = reachOf(join(HERE, "server.ts"))
    const forbidden = [...reached].filter((each) => each.startsWith("@effect/platform") || each === realpathSync(join(HERE, "record.ts")) || each === realpathSync(join(ROOT, "sim/host-services.ts")))
    expect(forbidden).toEqual([])
    // The walk is real: it reaches the record's store and its evidence reader.
    expect([realpathSync(join(ROOT, "mods/orchestrate/sqlite/record.ts")), realpathSync(join(ROOT, "mods/orchestrate/reasons.ts"))].filter((each) => !reached.has(each))).toEqual([])
  })

  test("the record CLI composes that platform itself, so the walk would see one", () => {
    expect([...reachOf(join(HERE, "record.ts"))].filter((each) => each.startsWith("@effect/platform"))).toEqual(["@effect/platform-bun/BunServices"])
  })
})

// Fast is Codex Sol's only (owner, 2026-11-28: "I don't want Opus in fast mode … I want Codex Sol in fast mode").
describe("no start runs Claude in fast mode; a Sol start asked fast still does", () => {
  const now = Date.parse(WEDNESDAY)
  const opus = (id: string, modelID = id): Offered => ({ providerID: "anthropic", id, modelID, family: "claude-opus", time: { released: 2 }, variants: [{ id: "medium" }, { id: "high" }] })
  const sol = (id: string, modelID = id): Offered => ({ providerID: "openai", id, modelID, family: "gpt-sol", time: { released: 2 }, variants: [{ id: "high" }] })
  const catalog = [opus("claude-opus-5-5"), opus("claude-opus-5-5-fast", "claude-opus-5-5"), sol("gpt-6.1-sol"), sol("gpt-6.1-sol-fast", "gpt-6.1-sol")]
  const CLAUDE_FAST = { providerID: "anthropic", id: "claude-opus-5-5-fast", variant: "high" }
  const CLAUDE_FAST_REF = "anthropic/claude-opus-5-5-fast#high"
  const SOL_PARENT = { providerID: "openai", id: "gpt-6.1-sol", variant: "high" }
  /** Each parent, with the model a start that names none runs on under it. */
  const parents = [{ ref: CLAUDE_FAST, name: CLAUDE_FAST_REF }, { ref: SOL_PARENT, name: "openai/gpt-6.1-sol#high" }]
  /** The oracle: an Anthropic model whose id ends in `-fast`, at any variant. */
  const claudeFast = (model: string) => /^anthropic\/claude-[^#]*-fast(#|$)/.test(model)
  interface Ask {
    readonly model?: string
    readonly fast?: boolean
  }
  const asks: ReadonlyArray<Ask> = [
    {},
    { fast: true },
    { model: CLAUDE_FAST_REF },
    { model: "anthropic/claude-opus-5-5-fast" },
    { model: "anthropic/claude-opus-5-5#high", fast: true },
  ]
  const followUps: ReadonlyArray<Ask> = [{}, { fast: true }, { fast: false }, { model: CLAUDE_FAST_REF }]
  const RanModel = Schema.Struct({ model: Schema.optionalKey(Schema.String) })
  /** The model a run's input names, else `otherwise`: the one its child runs on already. */
  const ranOn = (run: { readonly input: unknown }, otherwise: string) => Option.getOrElse(Option.fromUndefinedOr(Schema.decodeUnknownSync(RanModel)(run.input).model), () => otherwise)
  const LoggedLine = Schema.fromJsonString(Schema.Struct({ kind: Schema.String, model: Schema.optionalKey(Schema.String), fast: Schema.optionalKey(Schema.String) }))
  /** A latch an earlier build kept, made on `model`, with the opener's `context`. */
  const latchOn = (agent: string, model: string, context: Latch["context"]): Latch => ({
    kind: "latch",
    id: "w000001",
    sessionID: "root",
    directory: "/work",
    setAt: now,
    child: "ses_latched1",
    subagent: { agent, description: "Check the export", prompt: "x", model, from: "build", messageID: "msg", callID: "call" },
    hold: "pace",
    reason: "all pool accounts are held",
    opensAt: now,
    recheckAt: now,
    context,
  })
  const contexts: ReadonlyArray<Latch["context"]> = [{ reason: "kept" }, { reason: "kept", fast: true }, { reason: "kept", continuation: true }, { reason: "kept", continuation: true, fast: true }]
  /** The last start's call line. */
  const lineOf = (logged: ReadonlyArray<string>) => Option.getOrUndefined(Arr.findLast(logged.map((line) => Schema.decodeUnknownSync(LoggedLine)(line)), (line) => line.kind === "call"))

  test("over agents, parents and start kinds (new, follow-up, latched open), no start runs an Anthropic -fast model", () =>
    scenario(
      Effect.gen(function* () {
        for (const parent of parents)
          for (const agent of ["worker", "implementor", "verifier"]) {
            for (const input of asks) {
              const plugin = yield* start({ now: WEDNESDAY }, { model: parent.ref, others: catalog })
              const call = yield* plugin.call("subagent", "root", { agent, prompt: "x", ...input })
              const runs = ranOn(call, parent.name)
              const where = { parent: parent.name, agent, input, runs }
              if (Option.isNone(Option.fromUndefinedOr(call.refused))) expect([where, claudeFast(runs)]).toEqual([where, false])
            }
            for (const input of followUps) {
              const sessions = { root: {}, ses_c: { parentID: "root", agent } }
              const plugin = yield* start({ now: WEDNESDAY }, { model: parent.ref, others: catalog, sessions, childModels: { ses_c: CLAUDE_FAST } })
              const call = yield* plugin.call("subagent", "root", { agent, prompt: "x", sessionID: "ses_c", ...input })
              const runs = ranOn(call, CLAUDE_FAST_REF)
              const where = { parent: parent.name, agent, followUp: input, runs }
              if (Option.isNone(Option.fromUndefinedOr(call.refused))) expect([where, claudeFast(runs)]).toEqual([where, false])
            }
          }
        // An open waits out its gathering window, so the latches open side by side, each on its own host.
        const latches = parents.flatMap((parent) => ["worker", "implementor", "verifier"].flatMap((agent) => contexts.map((context) => ({ parent, agent, context }))))
        yield* Effect.forEach(latches, Effect.fnUntraced(function* ({ parent, agent, context }) {
          const plugin = yield* start({ now: WEDNESDAY }, { model: parent.ref, others: catalog })
          const opened = yield* plugin.open(latchOn(agent, CLAUDE_FAST_REF, context))
          for (const ran of plugin.ran) {
            const runs = ranOn(ran, CLAUDE_FAST_REF)
            const where = { parent: parent.name, agent, context, opened, runs }
            expect([where, claudeFast(runs)]).toEqual([where, false])
          }
        }), { concurrency: latches.length })
      }),
    ), hangGuard("short-fixture"))

  test("a worker naming Claude's fast mode, or asking fast on Claude, runs the plain model at the same effort, and its line says why", () =>
    scenario(
      Effect.gen(function* () {
        for (const input of [{ model: "anthropic/claude-opus-5-5-fast#high" }, { model: "anthropic/claude-opus-5-5#high", fast: true }]) {
          const plugin = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog })
          const call = yield* plugin.call("subagent", "root", { agent: "worker", prompt: "x", ...input })
          expect(call.input).toMatchObject({ model: "anthropic/claude-opus-5-5#high" })
          expect(lineOf(plugin.logged())).toMatchObject({ model: "anthropic/claude-opus-5-5#high", fast: expect.stringContaining("runs standard") })
        }
        // A follow-up to a child already on Claude's fast mode runs it plain, and says so.
        const sessions = { root: {}, ses_c: { parentID: "root", agent: "worker" } }
        const follow = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog, sessions, childModels: { ses_c: CLAUDE_FAST } })
        expect((yield* follow.call("subagent", "root", { agent: "worker", prompt: "x", sessionID: "ses_c" })).input).toMatchObject({ model: "anthropic/claude-opus-5-5#high" })
        expect(lineOf(follow.logged())).toMatchObject({ fast: expect.stringContaining("standard") })
      }),
    ), hangGuard("short-fixture"))

  test("a Claude start asked fast asks the pool's pace of the plain model, and latches on the pool's model-limit reason with its fast line", () =>
    scenario(
      Effect.gen(function* () {
        const reason = "every pool account is held or was refused claude-opus-5-5 by the provider (its other models still go out): a claude-opus-5-5 start waits there; the first opens at 10:10 AM"
        for (const input of [{ model: CLAUDE_FAST_REF }, { model: "anthropic/claude-opus-5-5#high", fast: true }]) {
          const asked: Array<string> = []
          const poolAsk: OpenCodePoolPace.Ask = ({ model }) => Effect.sync(() => {
            asked.push(Option.getOrElse(Option.fromUndefinedOr(model), () => ""))
            return { ok: false, measured: true, reason, reasonCode: "model-limit", retryAt: now + 600_000 }
          })
          const plugin = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog, poolAsk })
          yield* plugin.call("subagent", "root", { agent: "worker", prompt: "x", ...input })
          expect(asked.length).toBeGreaterThan(0)
          for (const model of asked) expect([input, model]).toEqual([input, "claude-opus-5-5"])
          const latched = Option.getOrUndefined(Arr.findLast(plugin.logged().map((line) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(line)), (line) => Schema.is(Schema.Struct({ kind: Schema.Literal("latched") }))(line)))
          expect(latched).toMatchObject({ model: "anthropic/claude-opus-5-5#high", fast: "fast asked, but anthropic/claude-opus-5-5#high has no fast mode: it runs standard", why: reason, pace: { reason } })
        }
      }),
    ), hangGuard("short-fixture"))

  test("a latch an earlier build kept on Claude's fast mode opens on the plain model; a Sol start asked fast still runs Sol's fast mode", () =>
    scenario(
      Effect.gen(function* () {
        for (const context of contexts) {
          const plugin = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog })
          expect(yield* plugin.open(latchOn("worker", CLAUDE_FAST_REF, context))).toEqual({ outcome: "opened" })
          expect(plugin.ran).toMatchObject([{ input: { model: "anthropic/claude-opus-5-5#high" } }])
        }
        const plugin = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog })
        const call = yield* plugin.call("subagent", "root", { agent: "worker", prompt: "x", model: "openai/gpt-6.1-sol#high", fast: true })
        expect(call.input).toMatchObject({ model: "openai/gpt-6.1-sol-fast#high" })
        expect(lineOf(plugin.logged())).toMatchObject({ fast: FAST_AS_ASKED })
        const latched = yield* start({ now: WEDNESDAY }, { model: SOL_PARENT, others: catalog })
        expect(yield* latched.open(latchOn("worker", "openai/gpt-6.1-sol#high", { reason: "kept", fast: true }))).toEqual({ outcome: "opened" })
        expect(latched.ran).toMatchObject([{ input: { model: "openai/gpt-6.1-sol-fast#high" } }])
      }),
    ), hangGuard("short-fixture"))
})
