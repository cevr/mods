// The orchestrate model's handlers: each gathers what one command needs from
// the outside systems, has the ToolCall aggregate decide it, and writes the
// outcome to the call log. The aggregate is the one decision entry point, so
// the stories run exactly what these do. The plugin calls these and nothing else.
//
// A new agent the pace holds on its model latches on it: no role falls back
// to another model. A verifier runs only on Opus. A new implementor that
// names no model and would run on a Codex one (its parent's) runs on the newest
// Opus instead (`offCodex`), as does a latch it kept on one; with no Opus offered
// it never starts. A start that names a model, a Codex one too, runs on it
// (owner, 2026-11-28: "use codec sol fast 6.2 for our sub-agents in ergo").
//
// A held start, new or a follow-up continuing its child, latches: the wakes
// keep it (Latches), and at its time they ask `openLatch`, which decides it
// again on its model, earliest held first, and,
// admitted, starts it. With no wakes to keep it, the call is refused with the
// hold's reason and time and why no latch was kept.
//
// A role's start, and its hand-back when it goes idle, move its unit on the
// host's ledger (unit-moves.ts): the orchestrator need not record
// them, and a unit the ledger holds in no run moves nowhere.
//
// The wakes keep the system's time. With a fixed `now`, every time the rules
// read or write (the Sabbath's, a pace's) is on that fixed clock, so the
// times a latch hands the wakes are moved onto the system's by how far the
// fixed clock is behind it at that moment. Without one, they move by nothing.
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, FiberSet, Layer, Match, Option, Predicate, Result, Schema, Semaphore } from "effect"
import { fold } from "@dotfiles/decider/decider"
import * as CallLine from "./call-line.ts"
import {
  type Command as IdleCommand,
  GoIdle,
  Hear,
  heldBack,
  IdleRoot,
  type IdleRootState,
  NO_HOLDS,
  Nudge,
  ReportDraft,
  unitsOf,
} from "./idle.ts"
import { bareOf, codeOf, formatRef, namesModel, neverOpens, PaceHeld, paceOfReply, parseModel, variantOf, type ModelRef, type PaceHold, type PaceReply } from "./pace.ts"
import { effort, IMPLEMENTOR, isCodexModel, isRole, ORCHESTRATOR, Reason, roleModels, verificationModel, WORKER, WORKER_CEILING } from "./role.ts"
import { currentPlace, resumesAt, SabbathRest, type Place } from "./sabbath.ts"
import {
  CallLog,
  CodexAdmission,
  Latches,
  Fleet,
  LedgerPlace,
  LedgerStore,
  Models,
  Remind,
  PoolPace,
  RootHolds,
  RunDocs,
  Runs,
  runsOn,
  Sessions,
  Skill,
  Steer,
  StepLog,
  Tell,
} from "./service.ts"
import { departuresOf, descriptionOf, type Drift, noteOf, stepOf } from "./skill-drift.ts"
import { FLEET_DESCRIPTION, type FleetOutcome, fleetLineOf } from "./fleet.ts"
import { queuedIn, readQueue } from "./merge-queue.ts"
import { findingsName, requestName, SKILL_SEEN, SPEC, PLAN } from "./run-docs.ts"
import { encodeHandBack, handBackKey, type HandBackInput, HandBackRefused } from "./hand-back.ts"
import { handBackOf, lawOf, moveWrites, holds, openElsewhere, runHolding, startOf, type Transition } from "./unit-moves.ts"
import { handedBack } from "./session-reports.ts"
import { sessionsWhere } from "./ledger-store.ts"
import { AGY, isStep } from "./described.ts"
import { stepField, StepRefused, stepOf as startedStep, UnitStep } from "./step.ts"
import {
  type CodexNeverImplements,
  NeverStarts,
  FinishSubagent,
  type Hold,
  OpenLatch,
  routeOf,
  StartSubagent,
  type StepMisplaced,
  type StillLatched,
  ToolCall,
  UseTool,
  VerificationRequiresOpus,
  type Command,
  type Event,
  type Rejection,
  type Status,
  type SubagentLatched,
  type SubagentStarted,
  type ToolCallId,
} from "./tool-call.ts"

/** The effort an agent runs at when neither its call nor its config names one: its role's; none for any other agent. */
const effortOf = (agent: string) => Option.flatMap(Option.liftPredicate(agent, isRole), (role) => Option.fromUndefinedOr(effort(role)))

/** A stored model as a call names it: the host reads one stored with no variant back as `default`, which it refuses in a call. */
const keptRef = (stored: ModelRef) => formatRef(stored).replace(/#default$/, "")

/** The paces a new agent's line records. */
type Asked = CallLine.Asked

/** The rules' settings, from the plugin's options. */
export interface Config {
  /** The configured place, or a test's override. */
  readonly place?: Place
  /** An untyped or general call runs as asked. */
  readonly fullAgent: boolean
  /** A fixed time (epoch ms) for the Sabbath clock; the system clock when absent. */
  readonly now?: number
  /**
   * The providers whose new subagents the Codex account's pace admits; absent
   * leaves every provider to the pool. With `pool`, the pool answers first: it
   * measures the account as the provider does when it paces the provider
   * (`paced` in the pool's options), and only when it cannot does the
   * admission script. Without it the script alone answers.
   */
  readonly codex?: { readonly providers: ReadonlyArray<string>; readonly pool?: boolean }
}

/** A held start the wakes keep: the latch's id and child, with the decision. */
export interface LatchedStart {
  readonly _tag: "LatchedStart"
  readonly id: string
  readonly child: string
  readonly latched: SubagentLatched
}

/** Where a start runs, Codex never implementing (`offCodex`): its model, and the Codex model it is refused on with no Opus offered. */
interface OffCodex {
  readonly model: Option.Option<string>
  readonly refused: Option.Option<string>
}

/** What `startSubagent` may refuse: a step that is missing, misread or in the wrong run, the Sabbath or a still-latched child for a follow-up, a held start no latch could be kept for, and an implementor with no Opus to run on. */
export type StartRefusal = StepRefused | StepMisplaced | SabbathRest | PaceHeld | StillLatched | CodexNeverImplements | VerificationRequiresOpus | NeverStarts

/** What a step in the wrong run is told: the run that holds its unit. */
export const misplacedStep = (rejection: StepMisplaced): string =>
  `unit ${rejection.unit} is open in run ${rejection.openIn}, not ${rejection.run}: send that run in \`step\``

export const verificationRefusal = (rejection: VerificationRequiresOpus): string => {
  const rule = "Verification runs on Claude Opus only, never Codex."
  if (rejection.requested) return `${rule} Do not use ${rejection.requested}. Omit model or use model: "anthropic/<claude-opus-model-id>" (optionally #variant).`
  return `${rule} No Opus model is offered; start it once Opus is available.`
}

/** A latch at its time, as the wakes hand it back: the parent's call as it was routed, and its child. */
export interface LatchOpen {
  readonly setAt: number
  readonly parent: string
  readonly from: string
  readonly messageID: string
  readonly callID: string
  readonly child: string
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
  /** The wake's `recheckAt` when it asked: an ask at or before the last decision is that decision's again. */
  readonly recheckAt?: number
  /** The context `startSubagent` kept with the latch. */
  readonly context: { readonly [key: string]: unknown }
}

/** What an open decided, in the wakes' terms (mods/wake latch.ts `Opened`). */
export type OpenAnswer =
  | { readonly outcome: "opened" }
  | { readonly outcome: "held"; readonly hold: Hold; readonly reason: string; readonly reasonCode?: string; readonly opensAt: number; readonly recheckAt: number }
  | { readonly outcome: "failed"; readonly message: string }

export class Orchestrate extends Context.Service<
  Orchestrate,
  {
    /**
     * A `subagent` call: the agent and model it runs as, the latch it is kept
     * as when held, or none when its input is not an object (the tool refuses
     * that itself). The plugin rewrites the call's input with what started,
     * and answers a latched call at once.
     */
    readonly startSubagent: (input: {
      readonly call: ToolCallId
      readonly from: string
      readonly messageID: string
      readonly input: unknown
    }) => Effect.Effect<Option.Option<SubagentStarted | LatchedStart>, StartRefusal>
    /** A latch's time came: decide it again; admitted, start its child in the background. Never fails: a start that fails answers `failed`. */
    readonly openLatch: (latch: LatchOpen) => Effect.Effect<OpenAnswer>
    /** Any other tool call. */
    readonly useTool: (input: { readonly call: ToolCallId; readonly tool: string }) => Effect.Effect<void, SabbathRest>
    /** A `subagent` call returned. */
    readonly finishSubagent: (input: {
      readonly call: ToolCallId
      readonly child?: string
      readonly status: Status
    }) => Effect.Effect<void>
    /**
     * The host named the child of a `subagent` call (its progress, before the child is prompted): a forced start's run
     * is told to the pool then, so its first request is forced too. Never fails.
     */
    readonly forceChild: (input: { readonly call: ToolCallId; readonly description: string; readonly child: string }) => Effect.Effect<void>
    /**
     * A session went idle: when it is a role's subagent whose last answer opens
     * with its hand-back line, its unit moves as the machine says (unit-moves.ts).
     */
    readonly handBack: (input: { readonly sessionID: string }) => Effect.Effect<void>
    /** A `hand_back` call: its fields recorded on the ledger, then its unit moved to `verify`. */
    readonly handBackCall: (input: HandBackInput & { readonly sessionID: string }) => Effect.Effect<void, HandBackRefused>
    /** A unit of `run` its batch's run sends back (merge-queue.ts): the same move a role's start or hand-back makes. */
    readonly sendBack: (transition: Transition, run: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/orchestrate/Orchestrate") {}

const SUBAGENT = "subagent"
/** How long an open waits for the others the wakes hand in at the same opening, before the earliest held is decided. */
const OPEN_GATHER_MS = 250
/** How long a latch's last answer is kept for its wake to read again (an answer lost on the way, a stalled loop). */
const KEPT_MS = 10 * 60_000
/** An admitted open: its child's start, run after the decision, outside the turnstile. */
interface Starting { readonly outcome: "starting"; readonly start: Effect.Effect<OpenAnswer> }

export const layer = (config: Config) =>
  Layer.effect(
    Orchestrate,
    Effect.gen(function* () {
      const place = config.place ?? currentPlace()
      const log = yield* CallLog
      const sessions = yield* Sessions
      const models = yield* Models
      const pool = yield* PoolPace
      const launchIds = new Map<string, string>()
      const launchCallKey = (call: ToolCallId) => `${call.sessionID}/${call.callID}`
      /**
       * The forced starts whose child the host had not named yet, by call and description (`forcedKey`: a kernel cell's
       * calls share one id) to the provider the start runs on: told to the pool when the host names the child
       * (`forceChild`, before the child is prompted), else at `finish`.
       */
      const forcedCalls = new Map<string, string>()
      const forcedKey = (call: ToolCallId, description: string) => `${launchCallKey(call)}/${description}`
      /**
       * A forced start ran (`forceOf`): its child's run is told to the pool on the provider it runs on, which passes that
       * run's requests past its spend-evenly lines until the run ends; a child the host has not named yet, at `finish`.
       */
      const forceStarted = Effect.fnUntraced(function* (call: ToolCallId, started: SubagentStarted, base: Option.Option<ModelRef>) {
        const runsOn = yield* Option.match(Option.fromUndefinedOr(parseModel(started.model)), {
          onSome: (ref) => Effect.succeed(Option.some(ref)),
          onNone: () => Option.match(Option.fromUndefinedOr(started.child), {
            onNone: () => Effect.succeed(base),
            onSome: (child) => Effect.map(models.current(child), (current) => Option.orElse(current, () => base)),
          }),
        })
        if (Option.isNone(runsOn)) return
        const child = Option.fromUndefinedOr(started.child)
        if (Option.isSome(child)) return yield* pool.forceRun(runsOn.value.providerID, child.value)
        forcedCalls.set(forcedKey(call, started.description ?? ""), runsOn.value.providerID)
      })
      const negotiate = Effect.fn("Orchestrate.negotiateLaunch")(function* (
        events: ReadonlyArray<Event>, call: ToolCallId, fresh: boolean, base: Option.Option<ModelRef>, force = false,
      ) {
        const begun = events.find((event) => event._tag === "SubagentStarted")
        if (!fresh || begun === undefined || begun._tag !== "SubagentStarted") return Option.none<{ readonly model: string; readonly reply: PaceReply; readonly hold: Option.Option<PaceHold> }>()
        const ref = Option.orElse(Option.fromUndefinedOr(parseModel(begun.model)), () => base)
        if (Option.isNone(ref)) return Option.none<{ readonly model: string; readonly reply: PaceReply; readonly hold: Option.Option<PaceHold> }>()
        const launchID = `${launchCallKey(call)}/${yield* Clock.currentTimeMillis}`
        const reply = yield* pool.reserveLaunch(ref.value.providerID, ref.value.id, call.sessionID, launchID, force)
        if (reply._tag === "Answered" && !reply.pace.ok) return Option.some({
          model: formatRef(ref.value), reply,
          hold: Option.some<PaceHold>({ whose: "pool", reason: reply.pace.reason, ...codeOf(reply.pace), ...Option.match(Option.fromUndefinedOr(reply.pace.retryAt), { onNone: () => ({}), onSome: (retryAt) => ({ retryAt }) }) }),
        })
        if (reply._tag !== "Answered" || !reply.pace.measured) return Option.none<{ readonly model: string; readonly reply: PaceReply; readonly hold: Option.Option<PaceHold> }>()
        const child = Option.fromUndefinedOr(begun.child)
        if (Option.isSome(child)) yield* pool.bindLaunch(launchID, child.value)
        else launchIds.set(launchCallKey(call), launchID)
        return Option.some({ model: formatRef(ref.value), reply, hold: Option.none<PaceHold>() })
      })
      const codex = yield* CodexAdmission
      const latches = yield* Latches
      const docs = yield* RunDocs
      // The host's ledger (ledger-store.ts): each unit move and verdict as its unit's rows, each hand-back as its session's.
      const ledger = yield* LedgerStore
      const where = yield* LedgerPlace
      /** Verifier hand-backs already applied (sessionID + last words), so repeated idle events do not duplicate moves. */
      const seenVerifiers = new Set<string>()
      /** The providers a model counts as Codex's on, beside role.ts `CODEX_PROVIDERS`: the `codex` option's. */
      const codexProviders = config.codex?.providers ?? []

      /** The ledger's unit rows, read for `unit`; none when it does not answer. */
      const unitRowsFor = (unit: string) =>
        ledger.units(where.repo).pipe(
          Effect.map(Option.some),
          Effect.catchTag("LedgerUnavailable", (down) => Effect.as(Effect.logWarning("orchestrate: a unit's run is not known: the ledger does not answer").pipe(Effect.annotateLogs({ unit, reason: down.reason })), Option.none())),
        )

      /**
       * The run the ledger holds `unit` in: its open row's (the newest), else its newest row's; none when the ledger holds
       * no such unit, or does not answer (a move is then not written: its run is not known).
       */
      const runOfUnit = (unit: string) => Effect.map(unitRowsFor(unit), (rows) => Option.flatMap(rows, (each) => runHolding(each, unit)))

      /** One move decided at a time: each reads the plans the one before it wrote (a read waits for the queued writes). */
      const moving = yield* Semaphore.make(1)

      /**
       * Move `unit` in `run` (default: the one the ledger holds it in): an implement move plans it with the law its spec
       * states. The move is the plan after the unit's recorded ones (unit-moves.ts `moveWrites`), so a move the ledger
       * cannot read them for is not written: its step is not known.
       */
      const move = (transition: Transition, run: Option.Option<string> = Option.none()) =>
        moving.withPermits(1)(
          Effect.gen(function* () {
            const found = yield* Option.match(run, { onSome: (named) => Effect.succeedSome(named), onNone: () => runOfUnit(transition.unit) })
            if (Option.isNone(found)) return
            const spec = yield* Effect.when(
              docs.get({ run: found.value, unit: Option.some(transition.unit), name: SPEC }).pipe(Effect.orElseSucceed(() => Option.none<string>())),
              Effect.succeed(transition.to === "implement"),
            ).pipe(Effect.map(Option.flatten))
            const history = yield* ledger.plans({ repo: where.repo, run: found.value, unit: transition.unit }).pipe(
              Effect.map(Option.some),
              Effect.catchTag("LedgerUnavailable", (down) =>
                Effect.as(Effect.logWarning("orchestrate: a unit's move is not written: the ledger does not answer").pipe(Effect.annotateLogs({ unit: transition.unit, reason: down.reason })), Option.none()),
              ),
            )
            if (Option.isNone(history)) return
            yield* ledger.write(moveWrites(where, found.value, transition, Option.flatMap(spec, lawOf), history.value))
          }),
        )

      /** A role's start moves its unit in the run its step names, when the ledger holds it there. */
      const moveOnStart = Effect.fnUntraced(function* (started: SubagentStarted) {
        const step = Option.fromUndefinedOr(started.step)
        const transition = Option.flatMap(step, startOf)
        if (Option.isNone(step) || Option.isNone(transition)) return
        const { run, unit } = step.value
        const rows = yield* unitRowsFor(unit)
        if (Option.exists(rows, (each) => holds(each, run, unit))) return yield* move(transition.value, Option.some(run))
        yield* Effect.logWarning("orchestrate: a start moved nothing: the ledger does not hold its unit in the run its step names").pipe(Effect.annotateLogs({ run, unit }))
      })

      /**
       * A verifier's hand-back on `subject`, the unit its start's step names: `changes` moves that unit back to
       * `implement` at the next round. It decides no batch: a batch's own run does (merge-queue.ts).
       */
      const verifierHandBack = Effect.fnUntraced(function* (sessionID: string, subject: string, words: string) {
        const key = `${sessionID}\n${words}`
        if (seenVerifiers.has(key)) return
        seenVerifiers.add(key)
        const said = Option.filter(Option.fromUndefinedOr(handBackOf("verifier", words)), (each) => each.unit === subject && each.verdict === "changes")
        if (Option.isNone(said)) return
        yield* move({ unit: subject, to: "implement", round: said.value.round + 1, note: `${findingsName(said.value.round)} changes` })
      })

      const sendBack = (transition: Transition, run: string) => move(transition, Option.some(run))

      /** The step a session was started with, as the ledger's row of it holds it: its role and what it works on; none when no row names one, or it does not answer. */
      const stepHeld = (sessionID: string) =>
        ledger.sessions(sessionsWhere({ id: sessionID })).pipe(
          Effect.map((rows) => Option.flatMap(Arr.head(rows), (row) => Option.all({ role: row.role, unit: row.unit }))),
          Effect.orElseSucceed(() => Option.none<{ readonly role: string; readonly unit: string }>()),
        )

      const handBackCall = Effect.fn("Orchestrate.handBackCall")(function* ({ sessionID, unit, round, head, law }: HandBackInput & { readonly sessionID: string }) {
        const parent = Option.fromUndefinedOr(yield* sessions.parentOf(sessionID))
        const agent = Option.fromUndefinedOr(yield* sessions.agentOf(sessionID))
        if (Option.isSome(parent) && !Option.exists(agent, (each) => each === "implementor" || each === AGY))
          return yield* new HandBackRefused({ message: `hand_back: only a unit's implementor or a root hands it back; ${unit} is not handed back.` })
        const found = yield* runOfUnit(unit)
        if (Option.isNone(found)) return yield* new HandBackRefused({ message: `hand_back: no run on the ledger holds a unit ${unit}, or the ledger does not answer; nothing was recorded.` })
        yield* docs.put(handBackKey(found.value, unit, round), encodeHandBack({ round, head, law })).pipe(
          Effect.mapError((down) => new HandBackRefused({ message: `hand_back: the ledger does not answer, so ${unit} is not handed back: ${down.reason}` })),
        )
        yield* move({ unit, to: "verify", round, note: requestName(round) }, found)
      })

      /**
       * The record of a hand-back line that no `hand_back` call came before: its round, with no law. A unit already in
       * `verify` at that round keeps what it has, which is nothing when it came there before the call existed. False
       * when the ledger cannot keep it: the unit is then not moved, or it would read as one of those.
       */
      const lineRecorded = Effect.fnUntraced(function* ({ unit, round }: Transition) {
        const rows = yield* unitRowsFor(unit)
        const found = Option.flatMap(rows, (each) => runHolding(each, unit))
        if (Option.isNone(found)) return true
        if (Option.exists(rows, (each) => each.some((row) => row.id === unit && row.run === found.value && row.phase === "verify" && row.round === round))) return true
        const key = handBackKey(found.value, unit, round)
        return yield* docs.get(key).pipe(
          Effect.flatMap(Option.match({ onNone: () => docs.put(key, encodeHandBack({ round })), onSome: () => Effect.void })),
          Effect.as(true),
          Effect.catchTag("LedgerUnavailable", (down) =>
            Effect.as(Effect.logWarning("orchestrate: a hand-back is not recorded: the ledger does not answer").pipe(Effect.annotateLogs({ unit, reason: down.reason })), false),
          ),
        )
      })

      const handBack = Effect.fn("Orchestrate.handBack")(function* ({ sessionID }: { readonly sessionID: string }) {
        const agent = Option.fromUndefinedOr(yield* sessions.agentOf(sessionID))
        // A step's child, or an agy worker's (which runs as the step its hand-back line names).
        if (Option.isNone(agent) || (!isStep(agent.value) && agent.value !== AGY)) return
        const parent = Option.fromUndefinedOr(yield* sessions.parentOf(sessionID))
        if (Option.isNone(parent)) return
        const words = yield* sessions.lastWordsOf(sessionID)
        const said = Option.fromUndefinedOr(handBackOf(agent.value, words))
        // A verifier's subject is its step's: a line that names another batch, or none that reads, is no other batch's verdict.
        const verifying = Option.exists(said, (each) => each.role === "verifier") || (Option.isNone(said) && agent.value !== "implementor")
        const step = Option.filter(Option.flatten(yield* Effect.when(stepHeld(sessionID), Effect.succeed(verifying))), (held) => held.role === "verifier")
        const subject = Option.orElse(Option.map(step, (held) => held.unit), () => Option.map(said, (each) => each.unit))
        // The child's session row ends with its verdict.
        if (Option.isSome(said))
          yield* ledger.write([
            handedBack(where, sessionID, yield* Clock.currentTimeMillis, {
              ...said.value,
              unit: Option.getOrElse(Option.filter(subject, () => verifying), () => said.value.unit),
              file: Option.fromUndefinedOr(said.value.file),
            }),
          ])
        if (verifying && Option.isSome(subject))
          return yield* verifierHandBack(sessionID, subject.value, Option.getOrElse(Option.fromUndefinedOr(words), () => ""))
        const transition = Option.flatMap(said, (each) => Option.fromUndefinedOr(each.transition))
        if (Option.isNone(transition)) return
        if (transition.value.to === "verify" && !(yield* lineRecorded(transition.value))) return
        yield* move(transition.value)
      })

      /** The Sabbath clock, which also times a held agent's retry. */
      const sabbathNow = config.now === undefined ? Clock.currentTimeMillis : Effect.succeed(config.now)
      /** The log's clock: always the system's. */
      const at = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()))
      /** How far the system's clock is ahead of the rules' clock now: what moves a latch's times onto the wakes'. */
      const fixed = config.now
      const skew = fixed === undefined ? Effect.succeed(0) : Clock.currentTimeMillis.pipe(Effect.map((ms) => ms - fixed))

      /**
       * Have the aggregate decide a command, and log what it recorded or why it
       * was refused. Every command is decided on its own inputs against the
       * aggregate's initial state (see tool-call.ts).
       */
      const decide = (command: Command, now: number, tool: string, asked?: Asked, fast: Option.Option<boolean> = Option.none(), unasked: Option.Option<string> = Option.none(), force: Option.Option<string> = Option.none()) =>
        ToolCall.decide(ToolCall.initial, command, now).pipe(
          Effect.flatMap((events) => Effect.forEach(events, (event) => saidFast(command.call.sessionID, event, fast, unasked))),
          Effect.map((events) => events.map((event) => saidForce(event, force))),
          // A latch is logged once the wakes keep it, with its child; or as the call's refusal when they cannot.
          Effect.tap((events) =>
            Effect.forEach(events, (event) =>
              event._tag === "SubagentLatched" ? Effect.void : Effect.flatMap(at, (time) => log.append(lineOf(event, time, asked))),
            ),
          ),
          Effect.tapError((rejection) => deny(command.call, tool, whyOf(rejection), startAgentOf(command))),
        )

      const deny = (call: ToolCallId, tool: string, why: string, agent: Option.Option<string> = Option.none()) =>
        Effect.flatMap(at, (time) => log.append(CallLine.denied(call, tool, why, time, Option.getOrUndefined(agent))))

      /**
       * Whether a start asks fast (owner, 2026-11-24: per worker, "if the owner says … do this in fast mode"): its
       * `fast` field, else a fast mode it names as its model, the same ask in another spelling, which then names that
       * mode's standard model. The one place that decides it; none when the start says nothing of fast.
       */
      const fastAskOf = Effect.fnUntraced(function* (sessionID: string, field: Option.Option<boolean>, named: Option.Option<string>) {
        const mode = yield* Option.match(named, {
          onNone: () => Effect.succeed(Option.none<string>()),
          onSome: (model) => models.standardOf(sessionID, model),
        })
        return { asks: Option.getOrUndefined(Option.orElse(mode, () => named)), fast: Option.orElse(field, () => Option.as(mode, true)) }
      })

      /** Whether `model` is a fast mode no start runs on (a Claude one: fast is Codex Sol's only, owner 2026-11-28). */
      const runsNoFast = Effect.fnUntraced(function* (sessionID: string, model: string) {
        if (Option.isNone(yield* models.standardOf(sessionID, model))) return false
        return Option.isNone(yield* models.fast(sessionID, model))
      })

      /**
       * The model a start runs on, as THIS start asked: a start is fast only because it asked (owner, 2026-11-24). Every
       * start, new, followed up or opened from a latch, goes through it, so no other path decides a mode. A new start's
       * model, wherever it came from (named, the parent's, the default, an agent's config, a latch's), is first reduced
       * to its standard model (the catalog's `modelID`); then, asked fast, it runs on that model's fast mode (none
       * offered: standard). A follow-up keeps its child's model unless it asks: fast, or not fast; or its child runs on
       * a fast mode no start runs any more (a Claude one, `runsNoFast`), which it leaves for the standard model.
       */
      const asAsked = Effect.fnUntraced(function* (sessionID: string, model: Option.Option<string>, fast: Option.Option<boolean>, fresh: boolean) {
        if (Option.isNone(model)) return model
        const standard = Option.getOrElse(yield* models.standardOf(sessionID, model.value), () => model.value)
        if (!fresh && Option.isNone(fast)) {
          if (yield* runsNoFast(sessionID, model.value)) return Option.some(standard)
          return model
        }
        if (!Option.contains(fast, true)) return Option.some(standard)
        return Option.some(Option.getOrElse(yield* models.fast(sessionID, standard), () => standard))
      })

      /**
       * What a start that did not ask fast says of a fast mode it would have run on: a new one that dropped it (the
       * parent's, the default's, a config's: none of them is this start's ask), a follow-up whose child runs on one.
       */
      const unaskedFast = Effect.fnUntraced(function* (sessionID: string, wouldRun: Option.Option<string>, fast: Option.Option<boolean>, fresh: boolean) {
        if (Option.isSome(fast) || Option.isNone(wouldRun) || Option.isNone(yield* models.standardOf(sessionID, wouldRun.value))) return Option.none<string>()
        if (fresh) return Option.some(CallLine.fastNotAsked(wouldRun.value))
        if (yield* runsNoFast(sessionID, wouldRun.value)) return Option.some(CallLine.fastOff(wouldRun.value))
        return Option.some(CallLine.FAST_AS_STARTED)
      })

      /**
       * A start or latch says on its line and in its answer what came of fast: asked, whether it runs on a fast mode
       * (call-line.ts `fastLine`); not asked, `unasked` (`unaskedFast`), when there is something to say.
       */
      const saidFast = (sessionID: string, event: Event, fast: Option.Option<boolean>, unasked: Option.Option<string>): Effect.Effect<Event> =>
        Effect.gen(function* () {
          if (event._tag !== "SubagentStarted" && event._tag !== "SubagentLatched") return event
          if (!Option.contains(fast, true)) return Option.match(unasked, { onNone: () => event, onSome: (said) => ({ ...event, fast: said }) })
          const on = Option.fromUndefinedOr(event.model)
          const onFast = yield* Option.match(on, { onNone: () => Effect.succeed(false), onSome: (model) => Effect.map(models.standardOf(sessionID, model), Option.isSome) })
          return { ...event, fast: CallLine.fastLine(onFast, on) }
        })

      /**
       * A start or latch says on its line and in its answer what came of its force (`forceOf`). An orchestrator's forced
       * start that latched is held by a hold force never passes: its force is kept for the run (`FORCED_HELD`).
       */
      const saidForce = (event: Event, force: Option.Option<string>): Event => {
        if (event._tag !== "SubagentStarted" && event._tag !== "SubagentLatched") return event
        const held = (said: string) => Option.getOrElse(Option.as(Option.filter(Option.some(said), (forced) => event._tag === "SubagentLatched" && forced === CallLine.FORCED), CallLine.FORCED_HELD), () => said)
        return Option.match(force, { onNone: () => event, onSome: (said) => ({ ...event, force: held(said) }) })
      }

      /**
       * Whether a start is forced (owner, 2026-12-16: "allowing like a force option ... when starting subagents through a
       * pool, and then the orchestrator can be the one that decides whether to hold the line or not"): it asked `force`,
       * and its caller is an orchestrator, a root session or the orchestrator agent. A worker's force is ignored, and its
       * line and answer say so; a start that did not ask says nothing of it.
       */
      const forceOf = Effect.fnUntraced(function* (sessionID: string, asked: boolean) {
        if (!asked) return { forced: false, said: Option.none<string>() }
        const root = Option.isNone(Option.fromUndefinedOr(yield* sessions.parentOf(sessionID)))
        if (root || (yield* sessions.agentOf(sessionID)) === ORCHESTRATOR) return { forced: true, said: Option.some(CallLine.FORCED) }
        return { forced: false, said: Option.some(CallLine.FORCE_IGNORED) }
      })

      /**
       * The model a new agent runs on (`model`, else the agent's), and the
       * pace's hold on it, if any. A Codex provider's pace is the admission
       * script's, or with `codex.pool` the pool's when the pool measures it.
       */
      const paceOf = Effect.fnUntraced(function* (sessionID: string, agent: string, model: string | undefined, force = false) {
        const ref = parseModel(model) ?? (yield* models.base(sessionID, agent))
        const none: Asked = {}
        if (ref === undefined) return { ref, hold: undefined, asked: none }
        const { hold, replies } = yield* holdOf(ref, agent, sessionID, force)
        const asked: Asked = {
          ...(replies.pool === undefined ? {} : { pace: replies.pool }),
          ...(replies.codex === undefined ? {} : { codex: replies.codex }),
        }
        return { ref, hold, asked }
      })

      /**
       * A follow-up's pace, on the model its child runs on: the pool's only, as its requests' dispatch would answer
       * (a Codex child keeps the Codex admission's own boundary, which counts starts). None when nothing paces it.
       */
      const followUpOf = Effect.fnUntraced(function* (sessionID: string, child: string, agent: string, model?: string, force = false) {
        const ref = yield* Option.match(Option.fromUndefinedOr(parseModel(model)), {
          onNone: () =>
            Effect.flatMap(models.current(child), Option.match({
              onNone: () => Effect.map(models.base(sessionID, agent), Option.fromUndefinedOr),
              onSome: (current) => Effect.succeed(Option.some(current)),
            })),
          onSome: (named) => Effect.succeed(Option.some(named)),
        })
        const pooled = Option.filter(ref, (each) => !Option.exists(Option.fromUndefinedOr(config.codex), (codex) => codex.providers.includes(each.providerID)))
        if (Option.isNone(pooled)) return Option.none<Effect.Success<ReturnType<typeof paceOf>>>()
        return Option.some(yield* paceOf(sessionID, agent, formatRef(pooled.value), force))
      })

      /** The hold on a model, if any, with each pace's reply as asked: the pool's, the Codex admission's. */
      const holdOf = Effect.fnUntraced(function* (ref: ModelRef, agent: string, sessionID: string, force = false) {
        const whose = config.codex?.providers.includes(ref.providerID) ? "codex" : "pool"
        const poolReply = whose === "pool" || config.codex?.pool === true ? yield* pool.pace(ref.providerID, ref.id, sessionID, force) : undefined
        const pooled = poolReply === undefined ? undefined : paceOfReply(poolReply)
        const codexReply =
          whose === "codex" && (pooled === undefined || !pooled.measured) ? yield* codex.admit(ref.id, isRole(agent) ? agent : "none") : undefined
        const pace = codexReply === undefined ? pooled : paceOfReply(codexReply)
        const replies = { ...(poolReply === undefined ? {} : { pool: poolReply }), ...(codexReply === undefined ? {} : { codex: codexReply }) }
        if (pace === undefined || pace.ok) return { hold: undefined, replies }
        // Every role is held by a measured hold, the spend-evenly target's too: the pool's own request boundary would hold
        // its requests anyway (pool `place`). One that never runs on Codex latches for its own model and opens when the
        // pace does, by the weekly line, a natural reset or a reset the pool claimed.
        const hold: PaceHold = {
          whose, reason: pace.reason, ...codeOf(pace), ...(pace.retryAt === undefined ? {} : { retryAt: pace.retryAt }),
          // The model is unavailable from this host's region: the start is refused, not latched (tool-call.ts `decideStart`).
          ...Option.match(Option.liftPredicate(pace, neverOpens), { onNone: () => ({}), onSome: () => ({ never: true as const }) }),
        }
        return { hold, replies }
      })

      /**
       * What a new implementor runs on, given the model it was given (`named`): that model, else its role's or its
       * parent's, unless that is a Codex one the start did not name itself. Then the newest Opus offered, at the
       * role's effort; with none offered, it is `refused` on the Codex model, which the aggregate refuses. A start
       * that named its model (`start.named`, a Codex one too: owner, 2026-11-28), any other agent, and a follow-up
       * keep `named`.
       */
      const offCodex = Effect.fnUntraced(function* (
        sessionID: string,
        start: { readonly agent: string; readonly followUp: boolean; readonly named: boolean },
        named: Option.Option<string>,
      ): Effect.fn.Return<OffCodex> {
        const kept: OffCodex = { model: named, refused: Option.none() }
        const policy = roleModels(start.agent)
        if (start.followUp || start.named || policy.kind !== "implementation") return kept
        const base = Option.map(Option.fromNullishOr(yield* models.base(sessionID, IMPLEMENTOR)), formatRef)
        const codex = Option.filter(Option.orElse(named, () => base), (model) => isCodexModel(model, codexProviders))
        if (Option.isNone(codex)) return kept
        const level = Option.getOrElse(Option.fromNullishOr(effort(IMPLEMENTOR)), () => "")
        return Option.match(Option.fromNullishOr(yield* models.newest(sessionID, policy.offCodex.providers, policy.offCodex.family, level)), {
          onSome: (opus): OffCodex => ({ model: Option.some(opus), refused: Option.none() }),
          onNone: (): OffCodex => ({ model: codex, refused: codex }),
        })
      })

      /**
       * The model a verifier child resumed with no model named runs on: its stored model at its stored variant when the
       * model still offers it, else at the variant a fresh verifier gets (the role's effort). The host reads a child stored
       * with no variant back as `default`, a variant no model offers, and refuses a call naming one.
       */
      const storedVerifierModel = Effect.fnUntraced(function* (parent: string, child: string) {
        const stored = yield* models.current(child)
        if (Option.isNone(stored)) return Option.none<string>()
        return yield* models.at(parent, keptRef(stored.value), effortOf("verifier"))
      })

      /**
       * The model a call names, as it runs: a family's newest, at the variant the call names, else at the one the agent's
       * config gives that same model, else at the effort of the role it runs as. A named variant is kept even where the
       * model does not offer it, and a model the host does not offer stays as written: the host refuses both, saying
       * so, where a quiet change would hide them.
       */
      const calledModel = Effect.fnUntraced(function* (sessionID: string, agent: string, asked: string) {
        const at = Option.getOrElse(yield* models.at(sessionID, asked, effortOf(agent)), () => asked)
        const variant = variantOf(asked)
        if (Option.isSome(variant)) return `${bareOf(at)}#${variant.value}`
        const own = yield* models.configured(sessionID, agent, Option.getOrUndefined(effortOf(agent)))
        return Option.match(Option.filter(Option.flatMap(own, runsOn), (ref) => namesModel(at, ref)), { onNone: () => at, onSome: formatRef })
      })

      /**
       * The model a new start naming none runs on by its agent's own config, when that names a family (owner,
       * 2026-12-21: "opus always uses the latest"): the family's newest now, at the config's variant, else the role's
       * effort. None when it names none or a full model id. With none of the family offered the start is refused at
       * once, never latched and never moved to another family.
       */
      const familyModelOf = Effect.fnUntraced(function* (sessionID: string, agent: string) {
        const own = yield* models.configured(sessionID, agent, Option.getOrUndefined(effortOf(agent)))
        if (Option.isNone(own) || own.value._tag === "Model") return Option.none<string>()
        const { family, provider, newest } = own.value
        if (Option.isSome(newest)) return Option.some(formatRef(newest.value))
        return yield* new NeverStarts({
          reason: `the ${agent} is configured to run on the newest ${family} model of provider ${provider}, and the host offers no ${family} model there`,
        })
      })

      /** What the worker's ceiling lowers a worker on `model` to (role.ts `capEffort`): that model at the worker's effort, bare when it does not offer it. */
      const cappedModel = Effect.fnUntraced(function* (sessionID: string, agent: string, model: Option.Option<string>) {
        const over = Option.filter(model, (ref) => agent === WORKER && Option.contains(variantOf(ref), WORKER_CEILING))
        return Option.flatten(yield* Effect.transposeOption(Option.map(over, (ref) => models.at(sessionID, bareOf(ref), effortOf(WORKER)))))
      })

      /**
       * The Opus a verifier's own config names: its family's newest, or its full model id, at the config's variant, else
       * the role's effort. None when it names no model, or one verification does not admit.
       */
      const configuredVerifier = Effect.fnUntraced(function* (parent: string, allowed: (model: string) => boolean) {
        const family = yield* familyModelOf(parent, "verifier")
        if (Option.isSome(family)) return Option.filter(family, allowed)
        const own = yield* models.configured(parent, "verifier", Option.getOrUndefined(effortOf("verifier")))
        if (Option.isNone(own) || own.value._tag !== "Model") return Option.none<string>()
        return Option.filter(Option.some(formatRef(own.value.ref)), allowed)
      })

      /** All verifier routes pin an allowed model before asking the pace or handing a call to the host. */
      const verifierModelOf = Effect.fnUntraced(function* (
        parent: string,
        policy: Extract<ReturnType<typeof roleModels>, { kind: "verification" }>,
        previous: Option.Option<string>,
        requested: Option.Option<string>,
      ) {
        const allowed = (model: string) => verificationModel(model, codexProviders)
        if (Option.isSome(requested)) {
          if (allowed(requested.value)) return requested.value
          return yield* new VerificationRequiresOpus({ requested: requested.value })
        }
        if (Option.isSome(previous) && allowed(previous.value)) return previous.value
        const own = yield* configuredVerifier(parent, allowed)
        if (Option.isSome(own)) return own.value
        const { providers, family } = policy.primary
        const level = Option.getOrElse(Option.fromUndefinedOr(effort("verifier")), () => "")
        const newest = yield* models.newest(parent, providers, family, level)
        if (newest && allowed(newest)) return newest
        return yield* new VerificationRequiresOpus({})
      })

      const startSubagent = Effect.fn("Orchestrate.startSubagent")(function* ({
        call,
        from,
        messageID,
        input,
      }: {
        readonly call: ToolCallId
        readonly from: string
        readonly messageID: string
        readonly input: unknown
      }): Effect.fn.Return<Option.Option<SubagentStarted | LatchedStart>, StartRefusal> {
        // The tool refuses an input that is not an object itself.
        if (typeof input !== "object" || input === null) return Option.none()
        const fields = input as Record<string, unknown>
        const now = yield* sabbathNow
        const resting = resumesAt(now, place) !== undefined
        const child = typeof fields.sessionID === "string" && fields.sessionID !== "" ? fields.sessionID : undefined
        const base = {
          call,
          from,
          asked: fields.agent,
          ...(child === undefined ? {} : { child }),
          background: fields.background === true,
          ...(typeof fields.description === "string" ? { description: fields.description } : {}),
          step: fields.step,
          mechanical: fields.mechanical === true,
          fullAgent: config.fullAgent,
          place,
        }
        // Over the Sabbath a follow-up is refused whatever it asks: nothing is gathered for it.
        if (resting && child !== undefined) return yield* decide(StartSubagent.make(base), now, SUBAGENT).pipe(Effect.as(Option.none()))
        // A follow-up naming no agent keeps its child's: the guard must not switch a verifier to the worker.
        let childAgent: string | undefined
        if (child) childAgent = yield* sessions.agentOf(child)
        const childLatched = child === undefined ? undefined : yield* sessions.latchOf(child)
        const told = { ...base, ...(childAgent ? { childAgent } : {}) }
        const routed = routeOf(told)
        // A step that does not read, or whose unit is open in another run, is refused here: nothing more is gathered for it.
        const step = startedStep(routed.agent, Option.fromNullishOr(fields.step))
        if (step instanceof StepRefused) return yield* decide(StartSubagent.make(told), now, SUBAGENT).pipe(Effect.as(Option.none()))
        const openIn = yield* Option.match(step, {
          onNone: () => Effect.succeedNone,
          onSome: ({ run, unit }) => Effect.map(unitRowsFor(unit), (rows) => Option.flatMap(rows, (each) => openElsewhere(each, run, unit))),
        })
        if (Option.isSome(openIn))
          return yield* decide(StartSubagent.make({ ...told, openIn: openIn.value }), now, SUBAGENT).pipe(Effect.as(Option.none()))
        const policy = roleModels(routed.agent)
        // An agy worker runs on agy's own quota: the plugin holds it (the Sabbath, its quota, four running), so no
        // pool pace asks about the parent's model for it.
        const external = routed.agent === AGY
        // Fast asked by its field or by naming a fast mode: from here the start names that mode's standard model.
        const fastAsk = yield* fastAskOf(
          call.sessionID,
          Option.liftPredicate(fields.fast, Predicate.isBoolean),
          Option.fromUndefinedOr(typeof fields.model === "string" && fields.model !== "" ? fields.model : undefined),
        )
        const wants = fastAsk.asks
        // An orchestrator's force passes the pool's spend-evenly lines for this start and its run; a worker's is ignored.
        const forceAsk = yield* forceOf(call.sessionID, fields.force === true)
        // A new start of a child that is not forced ends its run's force: a round is forced only if its own start is.
        yield* Option.match(Option.filter(Option.fromUndefinedOr(child), () => !forceAsk.forced), { onNone: () => Effect.void, onSome: pool.endForce })
        // A new role start naming the role's own model and no variant runs as if it named none: the orchestrator meant
        // the role. One that names a variant runs on that model at it (owner, 2026-12-21: implementors on Opus "#medium").
        const bound = policy.kind !== "verification" && wants !== undefined && child === undefined && isRole(routed.agent) ? yield* models.base(call.sessionID, routed.agent) : undefined
        const fresh = Option.isNone(Option.fromNullishOr(child))
        const wanted = Option.fromUndefinedOr(wants)
        const called = yield* Effect.transposeOption(Option.map(Option.filter(wanted, () => !external), (each) => calledModel(call.sessionID, routed.agent, each)))
        const own = Option.filter(Option.fromUndefinedOr(bound), (ref) => Option.exists(called, (each) => namesModel(each, ref)))
        const atVariant = Option.flatMap(wanted, variantOf)
        const dropped = Option.getOrUndefined(Option.filter(wanted, () => Option.isSome(own) && Option.isNone(atVariant)))
        // The role's own model may be named without its provider, which the host needs.
        const ownAt = Option.map(Option.all([own, atVariant]), ([{ providerID, id }, variant]) => formatRef({ providerID, id, variant }))
        const asks = Option.getOrUndefined(Option.firstSomeOf([ownAt, called, wanted]))
        // A start that names a model runs on it, a Codex one too, an implementor's as well (owner, 2026-11-28: "use
        // codec sol fast 6.2 for our sub-agents in ergo"); only a start that names none is moved off Codex (`offCodex`).
        const named = Option.isSome(Option.fromUndefinedOr(asks)) && Option.isNone(Option.fromUndefinedOr(dropped))
        const level = Option.getOrUndefined(effortOf(routed.agent))
        const followUp = child !== undefined
        // A new role subagent whose call and config name no variant runs at the role's effort, on the model it would run on.
        let model = dropped === undefined ? asks : undefined
        if (policy.kind === "verification") {
          let prior = Option.none<string>()
          if (child) prior = yield* storedVerifierModel(call.sessionID, child)
          model = yield* verifierModelOf(call.sessionID, policy, prior, Option.fromUndefinedOr(asks)).pipe(
            Effect.tapError((rejection) => deny(call, SUBAGENT, whyOf(rejection), Option.some(routed.agent))),
          )
        }
        if (fresh && !external && Option.isNone(Option.fromUndefinedOr(model))) {
          model = Option.getOrUndefined(
            yield* familyModelOf(call.sessionID, routed.agent).pipe(Effect.tapError((rejection) => deny(call, SUBAGENT, whyOf(rejection), Option.some(routed.agent)))),
          )
        }
        // A follow-up on another agent keeps its child's model when that agent's config names a family: the host would
        // switch the child to the family's name, which is no model.
        const switched = Option.filter(Option.fromUndefinedOr(child), () => Option.isNone(Option.fromUndefinedOr(model)) && childAgent !== routed.agent)
        if (Option.isSome(switched)) {
          const own = yield* models.configured(call.sessionID, routed.agent)
          if (Option.exists(own, (each) => each._tag === "Family")) model = Option.getOrUndefined(Option.map(yield* models.current(switched.value), keptRef))
        }
        if (child === undefined && level !== undefined && level !== "" && model === undefined) {
          const variant = yield* models.variant(call.sessionID, routed.agent, level)
          if (variant) model = variant
        }
        // A new implementor that names no model and would run on a Codex one (its parent's, say) runs on the newest Opus.
        const off = yield* offCodex(call.sessionID, { agent: routed.agent, followUp, named }, Option.fromNullishOr(model))
        model = Option.getOrUndefined(off.model)
        // A new worker that names no model runs on the one it inherits, at that model's variant: the aggregate caps it.
        const inherits = child === undefined && model === undefined && routed.agent === WORKER ? yield* models.base(call.sessionID, routed.agent) : undefined
        const inherited = inherits === undefined ? undefined : formatRef(inherits)
        // A new agent's pace; over the Sabbath only its model, for the latch.
        const paced =
          child === undefined && !external
            ? resting
              ? { ref: parseModel(model) ?? (yield* models.base(call.sessionID, routed.agent)), hold: undefined, asked: {} }
              : yield* paceOf(call.sessionID, routed.agent, model, forceAsk.forced)
            : undefined
        // A follow-up asks its model's pace too: held, it is refused with when it opens (its requests would be held at
        // the pool's dispatch anyway). It counts no new start: its child keeps its model.
        // Only the pool's pace: a Codex follow-up keeps the Codex admission's own boundary.
        const following = Option.filter(Option.fromUndefinedOr(child), () => !resting && !external)
        const followed = yield* Option.match(following, {
          onNone: () => Effect.succeed(Option.none<Effect.Success<ReturnType<typeof paceOf>>>()),
          onSome: (each) => followUpOf(call.sessionID, each, routed.agent, model, forceAsk.forced),
        })
        const hold = Option.getOrUndefined(Option.orElse(Option.fromUndefinedOr(paced?.hold), () => Option.flatMap(followed, (each) => Option.fromUndefinedOr(each.hold))))
        // The model it would run on, named.
        const primary = model ?? (paced?.ref === undefined ? undefined : `${paced.ref.providerID}/${paced.ref.id}`)
        // What each pace asked said, for the line.
        let asked: Asked = { ...paced?.asked, ...Option.match(followed, { onNone: () => ({}), onSome: (each) => each.asked }) }
        // The model it runs on, as this start asked (`asAsked`): its pace and latch were decided on the model it
        // resolved, as any start's. One that names no model takes the one it would run on: a new start's (a new
        // worker's inherited one, so the host never falls back to a fast parent's), or a follow-up's child's.
        const unnamed = Option.orElse(Option.fromUndefinedOr(inherited), () => Option.fromUndefinedOr(primary))
        const wouldRun = yield* Option.match(Option.orElse(Option.fromUndefinedOr(model), () => Option.filter(unnamed, () => fresh)), {
          onSome: (each) => Effect.succeed(Option.some(each)),
          onNone: () =>
            Option.match(Option.fromUndefinedOr(child), {
              onNone: () => Effect.succeed(Option.none<string>()),
              onSome: (each) => Effect.map(models.current(each), Option.map(formatRef)),
            }),
        })
        const resolved = yield* asAsked(call.sessionID, wouldRun, fastAsk.fast, fresh)
        // A start keeps the model it named or its route chose; it names one it did not only where this start's ask moved it.
        const runs = Option.getOrUndefined(Option.orElse(Option.filter(resolved, (each) => Option.isSome(Option.fromUndefinedOr(model)) || Option.isSome(fastAsk.fast) || !Option.contains(wouldRun, each)), () => Option.fromUndefinedOr(model)))
        const unasked = yield* unaskedFast(call.sessionID, wouldRun, fastAsk.fast, fresh)
        const capped = yield* cappedModel(call.sessionID, routed.agent, Option.orElse(Option.fromUndefinedOr(runs), () => Option.fromUndefinedOr(inherited)))
        let command = StartSubagent.make({
          ...base,
          ...(childAgent ? { childAgent } : {}),
          ...(runs === undefined ? {} : { model: runs }),
          ...(dropped === undefined ? {} : { dropped }),
          ...(inherited === undefined ? {} : { inherited }),
          ...Option.match(capped, { onNone: () => ({}), onSome: (model) => ({ capped: model }) }),
          ...(hold === undefined ? {} : { hold }),
          ...(childLatched === undefined ? {} : { childLatched }),
          ...Option.match(off.refused, { onNone: () => ({}), onSome: (codex) => ({ codex }) }),
        })
        const agreement = yield* negotiate(yield* ToolCall.decide(ToolCall.initial, command, now), call, fresh, Option.fromUndefinedOr(paced?.ref), forceAsk.forced)
        if (Option.isSome(agreement)) {
          asked = { ...asked, pace: agreement.value.reply }
          if (Option.isSome(agreement.value.hold)) command = StartSubagent.make({ ...command, model: agreement.value.model, hold: agreement.value.hold.value })
        }
        const events = yield* decide(command, now, SUBAGENT, asked, fastAsk.fast, unasked, forceAsk.said)
        const latched = events.find((event) => event._tag === "SubagentLatched")
        if (latched !== undefined) {
          // The host checks ownership before prompting an existing child; check it here too before marking a latch.
          if (child && (yield* sessions.parentOf(child)) !== call.sessionID) {
            const rejection = refusalOf(latched, place, `subagent ${child} is not this session's to continue`)
            yield* deny(call, SUBAGENT, whyOf(rejection), Option.some(latched.agent))
            return yield* rejection
          }
          // The child is made on the model it latched on, and opened on it.
          const on = latched.model ?? primary
          const ahead = yield* skew
          const kept = yield* latches
            .latch({
              parent: call.sessionID,
              from,
              messageID,
              callID: call.callID,
              ...Option.match(Option.fromUndefinedOr(child), { onNone: () => ({}), onSome: (child) => ({ child }) }),
              agent: latched.agent,
              description: latched.description ?? latched.agent,
              prompt: typeof fields.prompt === "string" ? fields.prompt : "",
              ...(on === undefined ? {} : { model: on }),
              hold: latched.hold,
              why: latched.why,
              ...codeOf(latched),
              opensAt: latched.opensAt + ahead,
              recheckAt: latched.recheckAt + ahead,
              context: {
                reason: latched.reason,
                // The step its start named: the unit moves by it at the opening.
                ...Option.match(Option.fromUndefinedOr(latched.step), { onNone: () => ({}), onSome: (each) => ({ step: { ...each } }) }),
                ...Option.match(Option.fromUndefinedOr(child), { onNone: () => ({}), onSome: () => ({ continuation: true }) }),
                // A latch keeps its fast ask: its open runs on the fast mode of the model it opens on.
                ...Option.match(fastAsk.fast, { onNone: () => ({}), onSome: (fast) => ({ fast }) }),
                // A latch keeps its orchestrator's force: its open is decided, and its run forced, as the start was.
                ...Option.match(Option.liftPredicate(forceAsk.forced, Boolean), { onNone: () => ({}), onSome: (force) => ({ force }) }),
                // A latch of a start that named a Codex model opens on it (`offCodex`); any other keeps its model anyway.
                ...Option.match(Option.filter(Option.fromUndefinedOr(asks), (each) => named && isCodexModel(each, codexProviders)), { onNone: () => ({}), onSome: () => ({ named: true }) }),
              },
            })
            .pipe(
              Effect.catchTag("LatchRefused", (refused) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning("orchestrate: a held start could not latch; the call is refused", { reason: refused.reason })
                  const rejection = refusalOf(latched, place, refused.reason)
                  yield* deny(call, SUBAGENT, whyOf(rejection), Option.some(latched.agent))
                  return yield* rejection
                }),
              ),
            )
          const event: SubagentLatched = { ...latched, child: kept.child, ...(on === undefined ? {} : { model: on }) }
          yield* log.append(CallLine.latched(event, yield* at, asked))
          return Option.some({ _tag: "LatchedStart" as const, id: kept.id, child: kept.child, latched: event })
        }
        const started = events.find((event) => event._tag === "SubagentStarted")
        // A new agent counts on the pace of the provider it started on, here and on the owner's other hosts, until its spend shows.
        if (started !== undefined) yield* moveOnStart(started)
        // A forced start's run passes the pool's spend-evenly lines until it ends.
        const ran = Option.fromNullishOr(started)
        if (forceAsk.forced && Option.isSome(ran)) {
          const ref = Option.orElse(Option.flatMap(Option.fromNullishOr(paced), (each) => Option.fromNullishOr(each.ref)), () => Option.flatMap(followed, (each) => Option.fromNullishOr(each.ref)))
          yield* forceStarted(call, ran.value, ref)
        }
        return ran
      })

      /**
       * Latches open first come, first served by the time they were first held (`setAt`; a re-latch keeps it), new
       * starts and continued rounds alike: the opens the wakes hand in at one opening are gathered for `OPEN_GATHER_MS`,
       * then decided one at a time, earliest held first. A start the first one makes can move the pace's line: the next
       * is then held again by itself at the new opening, never refused.
       *
       * An open is idempotent and its answer is kept (`decided`), so a due latch never depends on a round trip a
       * stalled loop loses: an ask of a latch already waiting or being decided joins it; an ask whose wake state
       * predates the last decision (its `recheckAt` at or before it: the wake never applied that answer) gets that
       * answer again, decided once; a caller that goes away (the wake's timeout, a stall) leaves its latch waiting in its
       * place, decided all the same. A latch told it is held until a time, whose wake has not come back by then (its
       * answer lost), is decided in its place when an open runs, so a later-held one never opens before it. The
       * admission is decided under the turnstile, in order; the child's start (a prompt, which a stalled loop makes
       * slow) runs after it, outside, so it holds no other latch's decision.
       */
      const turnstile = yield* Semaphore.make(1)
      interface Waiting { readonly setAt: number; readonly order: number; readonly latch: LatchOpen; readonly answer: Deferred.Deferred<OpenAnswer> }
      interface Decided { readonly at: number; readonly answer: OpenAnswer; readonly latch: LatchOpen }
      /** Latches waiting for their decision, or being decided or started, by child: one each. */
      const waiting = new Map<string, Waiting>()
      /** The queue of waiting latches not yet taken for a decision. */
      const queued: Array<Waiting> = []
      /** Each latch's last answer, by child, kept for its wake to read again until `KEPT_MS` after it. */
      const decided = new Map<string, Decided>()
      let arrived = 0
      const wait = (latch: LatchOpen): Waiting =>
        Option.getOrElse(Option.fromUndefinedOr(waiting.get(latch.child)), () => {
          const entry: Waiting = { setAt: latch.setAt, order: arrived++, latch, answer: Deferred.makeUnsafe<OpenAnswer>() }
          waiting.set(latch.child, entry)
          queued.push(entry)
          return entry
        })
      /** When each latch's wake last asked, by child: a latch whose wake stopped asking (withdrawn, moved, gone) is let go. */
      const askedAt = new Map<string, number>()
      /** Each held latch's own time at the opener: it is decided then, asked or not (`due`); a timer a later decision replaced does nothing. */
      const timers = yield* FiberSet.make()
      const times = new Map<string, number>()
      let timed = 0
      const prune = (now: number) =>
        Effect.sync(() => {
          for (const [child, kept] of decided) if (kept.at + KEPT_MS <= now) decided.delete(child)
          for (const [child, at] of askedAt) if (at + KEPT_MS <= now && !waiting.has(child)) askedAt.delete(child)
        })
      /**
       * A held latch's time came: decided in its place, in its turn, whether its wake asks or not (its answer lost, its
       * loop stalled), so it never waits on a round trip and a later-held one never opens before it. Its wake reads the
       * answer when it asks. A latch whose wake has not asked for KEPT_MS is let go.
       */
      const due = (latch: LatchOpen) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if ((askedAt.get(latch.child) ?? Number.NEGATIVE_INFINITY) + KEPT_MS <= now) return
          const entry = wait(latch)
          yield* Effect.sleep(Duration.millis(OPEN_GATHER_MS))
          yield* drive(entry)
        })
      /** The entry's answer: kept and handed to its callers; a decision that died is handed on as it died, and kept not. A held one is decided again at its time. */
      const settle = (entry: Waiting, exit: Exit.Exit<OpenAnswer>) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (Exit.isSuccess(exit)) decided.set(entry.latch.child, { at: now, answer: exit.value, latch: entry.latch })
          if (waiting.get(entry.latch.child) === entry) waiting.delete(entry.latch.child)
          yield* Deferred.done(entry.answer, exit)
          const mine = ++timed
          times.set(entry.latch.child, mine)
          if (Exit.isSuccess(exit) && exit.value.outcome === "held") {
            const wait = Duration.millis(Math.max(0, exit.value.recheckAt - now))
            yield* FiberSet.run(timers, Effect.andThen(Effect.sleep(wait), Effect.asVoid(Effect.when(due(entry.latch), Effect.sync(() => times.get(entry.latch.child) === mine)))))
          } else times.delete(entry.latch.child)
        })
      /** Decide the earliest waiting latch under the turnstile; an admitted one's start runs on, outside it. */
      const decideNext = turnstile.withPermits(1)(
        Effect.gen(function* () {
          yield* prune(yield* Clock.currentTimeMillis)
          queued.sort((left, right) => left.setAt - right.setAt || left.order - right.order)
          const taken = Option.fromUndefinedOr(queued.shift())
          if (Option.isNone(taken)) return
          const next = taken.value
          const decision = yield* Effect.exit(decideOpen(next.latch))
          if (Exit.isFailure(decision)) return yield* settle(next, Exit.failCause(decision.cause))
          if (decision.value.outcome !== "starting") return yield* settle(next, Exit.succeed(decision.value))
          yield* Effect.forkDetach(Effect.flatMap(Effect.exit(decision.value.start), (exit) => settle(next, exit)))
        }).pipe(Effect.uninterruptible),
      )
      /** Decide the earliest waiting ones until `entry` is decided: each decided once, in order. */
      const drive = (entry: Waiting): Effect.Effect<OpenAnswer> =>
        Effect.gen(function* () {
          while (!(yield* Deferred.isDone(entry.answer)) && queued.includes(entry)) yield* decideNext
          return yield* Deferred.await(entry.answer)
        })
      const openLatch = (latch: LatchOpen): Effect.Effect<OpenAnswer> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          askedAt.set(latch.child, now)
          // The wake never applied this answer (it would have moved its recheck past the decision): the same answer.
          const kept = Option.filter(
            Option.fromUndefinedOr(decided.get(latch.child)),
            (last) => !waiting.has(latch.child) && last.at + KEPT_MS > now && Option.exists(Option.fromUndefinedOr(latch.recheckAt), (at) => at <= last.at),
          )
          if (Option.isSome(kept)) return kept.value.answer
          const entry = wait(latch)
          yield* Effect.sleep(Duration.millis(OPEN_GATHER_MS))
          return yield* drive(entry)
        })

      const decideOpen = Effect.fn("Orchestrate.openLatch")(function* (latch: LatchOpen): Effect.fn.Return<OpenAnswer | Starting> {
        const call = { sessionID: latch.parent, callID: latch.callID }
        // An open asked twice (the wakes lost the first answer) starts nothing twice.
        const since = Option.getOrUndefined(Option.liftPredicate(latch.setAt, () => latch.context.continuation === true))
        const ran = yield* sessions.startedOf(latch.child, since)
        const now = yield* sabbathNow
        const resting = resumesAt(now, place) !== undefined
        // A latch is decided on the model it was made on; a Codex fallback an older build kept with it is dropped.
        const policy = roleModels(latch.agent)
        let agent = latch.agent
        if (policy.kind === "verification") agent = "verifier"
        // An implementor latched on a Codex model it did not name (an older build's latch, or its parent's model) opens on
        // Opus, or not at all; one that named it opens on it. A continued round keeps its child's model, as its follow-up would.
        const continued = latch.context.continuation === true
        const off = yield* offCodex(latch.parent, { agent: latch.agent, followUp: ran || continued, named: latch.context.named === true }, Option.fromNullishOr(latch.model))
        if (Option.isSome(off.refused))
          return { outcome: "failed", message: `orchestrate: an implementor that names no model never runs on Codex, and no Opus is offered for this implementor (it latched on ${off.refused.value}). Start it again once an Opus model is offered.` }
        let primary = Option.getOrUndefined(off.model)
        if (policy.kind === "verification" && !ran) {
          const chosen = yield* Effect.result(verifierModelOf(latch.parent, policy, off.model, Option.none()))
          if (chosen._tag === "Failure") return { outcome: "failed", message: whyOf(chosen.failure) }
          primary = chosen.success
        }
        // A continued round asks its follow-up's pace (the pool's, counting no new start), a new one a new agent's.
        let paced: Effect.Success<ReturnType<typeof paceOf>> | undefined
        // A latch of a forced start opens forced (its context keeps the force only for an orchestrator's start).
        const force = latch.context.force === true
        if (!resting && !ran && continued) paced = Option.getOrUndefined(yield* followUpOf(latch.parent, latch.child, latch.agent, primary, force))
        if (!resting && !ran && !continued) paced = yield* paceOf(latch.parent, latch.agent, primary, force)
        let asked: Asked = { ...paced?.asked }
        const reason = Schema.decodeUnknownOption(Reason)(latch.context.reason)
        // A latch opens on the model that admits it as its start asked (`asAsked`): fast only when that start asked fast.
        const fast = Option.liftPredicate(latch.context.fast, Predicate.isBoolean)
        const fresh = !continued
        const opensOn = Option.getOrUndefined(yield* asAsked(latch.parent, Option.fromUndefinedOr(primary), fast, fresh))
        const unasked = yield* unaskedFast(latch.parent, Option.fromUndefinedOr(primary), fast, fresh)
        let command = OpenLatch.make({
            call,
            from: latch.from,
            agent,
            reason: reason._tag === "Some" ? reason.value : "kept",
            ...(opensOn === undefined ? {} : { model: opensOn }),
            description: latch.description,
            ...stepField(Schema.decodeUnknownOption(UnitStep)(latch.context.step)),
            child: latch.child,
            place,
            ...(paced?.hold === undefined ? {} : { hold: paced.hold }),
            started: ran,
          })
        const agreement = yield* negotiate(yield* ToolCall.decide(ToolCall.initial, command, now).pipe(Effect.orDie), call, fresh, Option.fromUndefinedOr(paced?.ref), force)
        if (Option.isSome(agreement)) {
          asked = { ...asked, pace: agreement.value.reply }
          if (Option.isSome(agreement.value.hold)) command = OpenLatch.make({ ...command, model: agreement.value.model, hold: agreement.value.hold.value })
        }
        const events = yield* ToolCall.decide(ToolCall.initial, command, now).pipe(
          Effect.orDie, // The model has already been checked; the open latches again or starts.
          Effect.flatMap((decided) => Effect.forEach(decided, (event) => saidFast(latch.parent, event, fast, unasked))),
          Effect.map((decided) => decided.map((event) => saidForce(event, Option.liftPredicate(CallLine.FORCED, () => force)))),
        )
        const latched = events.find((event) => event._tag === "SubagentLatched")
        if (latched !== undefined) {
          yield* log.append(CallLine.latched(latched, yield* at, asked))
          const ahead = yield* skew
          return { outcome: "held", hold: latched.hold, reason: latched.why, ...codeOf(latched), opensAt: latched.opensAt + ahead, recheckAt: latched.recheckAt + ahead }
        }
        const started = events.find((event) => event._tag === "SubagentStarted")
        if (started === undefined) return { outcome: "opened" }
        // A withdrawal that landed while this start was decided (the wakes dropped its latch and marked its child
        // cancelled) never lets it run: the mark is read again here, just before the start.
        if (yield* sessions.withdrawnOf(latch.child)) return { outcome: "failed", message: "orchestrate: its start was withdrawn before it opened" }
        yield* log.append(CallLine.started(started, yield* at, asked))
        const on = started.model ?? latch.model
        const start = Effect.gen(function* (): Effect.fn.Return<OpenAnswer> {
        // A forced latch's run is told to the pool before its child is prompted: its first request is forced too.
        if (force) yield* forceStarted(call, { ...started, child: latch.child }, Option.flatMap(Option.fromNullishOr(paced), (each) => Option.fromNullishOr(each.ref)))
        const failed = yield* latches
          .start({
            parent: latch.parent,
            from: latch.from,
            messageID: latch.messageID,
            callID: latch.callID,
            child: latch.child,
            agent,
            description: latch.description,
            prompt: latch.prompt,
            ...(on === undefined ? {} : { model: on }),
          })
          .pipe(
            Effect.as(undefined),
            Effect.catchTag("StartFailed", (failed) => Effect.succeed(failed)),
          )
        yield* finish({ call, child: latch.child, status: failed === undefined ? "running" : "error" })
        if (failed === undefined) {
          yield* moveOnStart(started)
          return { outcome: "opened" }
        }
        // A forced latch that did not start runs nothing: its force ends.
        if (force) yield* pool.endForce(latch.child)
        return { outcome: "failed", message: failed.message }
        })
        return { outcome: "starting", start } satisfies Starting
      })

      const useTool = Effect.fn("Orchestrate.useTool")(function* ({
        call,
        tool,
      }: {
        readonly call: ToolCallId
        readonly tool: string
      }) {
        // Only over the Sabbath does it matter whose session this is.
        const now = yield* sabbathNow
        const resting = resumesAt(now, place) !== undefined
        const inSubagent = resting ? Boolean(yield* sessions.parentOf(call.sessionID)) : false
        // Another tool is never paced.
        yield* decide(UseTool.make({ call, tool, inSubagent, place }), now, tool).pipe(Effect.catchTags({ StepRefused: Effect.die, StepMisplaced: Effect.die, StillLatched: Effect.die, CodexNeverImplements: Effect.die, VerificationRequiresOpus: Effect.die, NeverStarts: Effect.die }))
      })

      const finish = Effect.fn("Orchestrate.finishSubagent")(function* (input: {
        readonly call: ToolCallId
        readonly child?: string
        readonly status: Status
      }) {
        // A finish is only recorded, never refused.
        const now = yield* sabbathNow
        const key = launchCallKey(input.call)
        const launchID = Option.fromUndefinedOr(launchIds.get(key))
        const child = Option.fromUndefinedOr(input.child)
        if (Option.isSome(launchID) && Option.isSome(child)) yield* pool.bindLaunch(launchID.value, child.value)
        launchIds.delete(key)
        // A forced start whose child the host named without its progress (`forceChild`): its call's one forced start.
        const pending = [...forcedCalls.entries()].filter(([each]) => each.startsWith(`${key}/`))
        const one = Option.filter(Arr.head(pending), () => pending.length === 1 && input.status !== "error")
        if (Option.isSome(one) && Option.isSome(child)) yield* pool.forceRun(one.value[1], child.value)
        for (const [each] of pending) forcedCalls.delete(each)
        yield* decide(FinishSubagent.make(input), now, SUBAGENT).pipe(Effect.orDie)
      })

      /** The host named a forced start's child (its call's progress, before the child is prompted): its run is forced now. */
      const forceChild = Effect.fn("Orchestrate.forceChild")(function* (input: { readonly call: ToolCallId; readonly description: string; readonly child: string }) {
        const key = forcedKey(input.call, input.description)
        const providerID = Option.fromUndefinedOr(forcedCalls.get(key))
        if (Option.isNone(providerID)) return
        forcedCalls.delete(key)
        yield* pool.forceRun(providerID.value, input.child)
      })

      return { startSubagent, openLatch, useTool, finishSubagent: finish, handBack, handBackCall, forceChild, sendBack }
    }),
  )

const lineOf = (event: Event, at: string, asked: Asked | undefined) =>
  event._tag === "SubagentStarted"
    ? CallLine.started(event, at, asked)
    : event._tag === "SubagentLatched"
      ? CallLine.latched(event, at, asked)
      : CallLine.finished(event, at)

/** A held start that could not latch, as the call's refusal: the Sabbath's rest, or the pace's hold until it opens. */
const refusalOf = (latched: SubagentLatched, place: Place, unlatched: string): SabbathRest | PaceHeld =>
  latched.hold === "sabbath"
    ? new SabbathRest({ resumesAt: latched.opensAt, place })
    : new PaceHeld({ whose: latched.whose ?? "pool", reason: latched.why, retryAt: latched.opensAt, unlatched })

// ── Idle roots (idle.ts) ──

/** How long after a draft ends, with no new input, the idle period is decided again: a sent prompt lands first. */
export const RECHECK_MS = 2_000

/** What one decision of an idle root came to, for the plugin's log. */
export type IdleOutcome =
  | { readonly _tag: "Nudged"; readonly line: string }
  | { readonly _tag: "NotNudged"; readonly why: string; readonly detail: string }
  | { readonly _tag: "Refused"; readonly message: string }

/** A decision's reason not to nudge, as its outcome. */
const notNudged = (reason: { readonly why: string; readonly detail: string }): IdleOutcome => ({ _tag: "NotNudged", why: reason.why, detail: reason.detail })

export class IdleRoots extends Context.Service<
  IdleRoots,
  {
    /**
     * The session ended its turn; `background` still runs for it. Run in the host's idle hook, it reads at once whether
     * input it heard waits in its inbox, and answers the decision of a root's idle period, to run in the background:
     * none while input waits (the session goes on with it, and that turn's idle decides).
     */
    readonly idle: (sessionID: string, background: number) => Effect.Effect<Effect.Effect<IdleOutcome | undefined>>
    /** New input (inbox item `inboxID`, not the nudge) reached the session: its idle period, if any, ends. */
    readonly heard: (sessionID: string, inboxID: string) => Effect.Effect<void>
    /**
     * Inbox item `inboxID` left the session's inbox: a turn took it (`session.inbox.delivered`) or it was cancelled
     * (`session.inbox.cancelled`: the owner took it back, a queue merge replaced it, a move). It no longer waits.
     */
    readonly ended: (sessionID: string, inboxID: string) => Effect.Effect<void>
    /**
     * An owner's TUI says whether its composer holds a draft to the session.
     * A draft that ends while the root is idle decides it again `RECHECK_MS` later.
     */
    readonly draft: (input: { readonly sessionID: string; readonly client: string; readonly drafting: boolean }) => Effect.Effect<IdleOutcome | undefined>
    /** The session is gone. */
    readonly forget: (sessionID: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/orchestrate/IdleRoots") {}

/** The idle roots' handlers. Each root's state lives here, in memory: a restart starts every root afresh. */
export const idleLayer = (config: Pick<Config, "place" | "now">) =>
  Layer.effect(
    IdleRoots,
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const steps = yield* StepLog
      const runs = yield* Runs
      const holds = yield* RootHolds
      const steer = yield* Steer
      const docs = yield* RunDocs
      // A queue that does not read leaves the units to the nudge: one queued twice is answered the same.
      const queued = readQueue(docs).pipe(Effect.map((queue): ReadonlySet<string> => new Set(queuedIn(queue).keys())), Effect.orElseSucceed((): ReadonlySet<string> => new Set()))
      const place = config.place ?? currentPlace()
      const roots = new Map<string, IdleRootState>()
      // One decision at a time: an idle hook and a draft's end may race for one root.
      const one = yield* Semaphore.make(1)
      const sabbathNow = config.now === undefined ? Clock.currentTimeMillis : Effect.succeed(config.now)

      const apply = (sessionID: string, command: IdleCommand) =>
        Effect.gen(function* () {
          const state = roots.get(sessionID) ?? IdleRoot.initial
          const events = yield* IdleRoot.decide(state, command, yield* Clock.currentTimeMillis)
          const next = fold(IdleRoot, events, state)
          roots.set(sessionID, next)
          return { events, state: next }
        })

      /** Decide the root's idle period: gather what holds it, then nudge or say why not. */
      const consider = (sessionID: string): Effect.Effect<IdleOutcome> =>
        Effect.gen(function* () {
          const state = roots.get(sessionID) ?? IdleRoot.initial
          // Nothing is gathered while its own state already holds it back.
          const held = heldBack(state, yield* Clock.currentTimeMillis)
          if (held !== undefined) return notNudged(held)
          const resting = resumesAt(yield* sabbathNow, place) !== undefined
          // A step log the ledger cannot read nudges no one: a nudge is an act on what the root started, and an unread
          // ledger says nothing of that; the outcome names it.
          const started = yield* Effect.result(steps.units(sessionID))
          if (Result.isFailure(started)) return notNudged({ why: "ledger unread", detail: started.failure.reason })
          const units = resting ? { moving: [], handedBack: [] } : unitsOf(yield* runs.list, started.success, yield* queued)
          const gathered = units.moving.length === 0 && units.handedBack.length === 0 ? NO_HOLDS : yield* holds.of(sessionID)
          const decided = yield* apply(sessionID, Nudge.make({ ...units, holds: gathered, resting })).pipe(Effect.result)
          if (decided._tag === "Failure") return notNudged(decided.failure)
          const nudged = decided.success.events.find((event) => event._tag === "Nudged")
          if (nudged === undefined) return notNudged({ why: "nudged", detail: "nothing to record" })
          return yield* steer.nudge(sessionID, nudged.line).pipe(
            Effect.as<IdleOutcome>({ _tag: "Nudged", line: nudged.line }),
            Effect.catchTag("NudgeRefused", (refused) => Effect.succeed<IdleOutcome>({ _tag: "Refused", message: refused.message })),
          )
        }).pipe(one.withPermits(1))

      // Each session's heard input still in its inbox: the items enqueued and neither delivered nor cancelled.
      const waiting = new Map<string, ReadonlySet<string>>()
      const waitingOf = (sessionID: string) => waiting.get(sessionID) ?? new Set<string>()

      const decide = Effect.fn("IdleRoots.idle")(function* (sessionID: string, background: number, waits: boolean) {
        if ((yield* sessions.parentOf(sessionID)) !== undefined) return undefined
        // Input that came during the turn waits in its inbox: the session goes on with it, and that turn's idle,
        // with its own background, is the one that counts. This one opens no idle period.
        if (waits) return notNudged({ why: "working", detail: "new input waits in its inbox" })
        yield* apply(sessionID, GoIdle.make({ background })).pipe(Effect.orDie)
        return yield* consider(sessionID)
      })

      // Read in the hook, before the host goes on: the execution takes its inbox right after, and the decision runs later.
      const idle = (sessionID: string, background: number) => Effect.sync(() => decide(sessionID, background, waitingOf(sessionID).size > 0))

      const heard = Effect.fn("IdleRoots.heard")(function* (sessionID: string, inboxID: string) {
        waiting.set(sessionID, new Set([...waitingOf(sessionID), inboxID]))
        if (!roots.has(sessionID)) return
        yield* apply(sessionID, Hear.make({})).pipe(Effect.orDie)
      })

      const draft = Effect.fn("IdleRoots.draft")(function* (input: { readonly sessionID: string; readonly client: string; readonly drafting: boolean }) {
        if (!roots.has(input.sessionID) && !input.drafting) return undefined
        const { events, state } = yield* apply(input.sessionID, ReportDraft.make({ client: input.client, drafting: input.drafting })).pipe(Effect.orDie)
        if (!events.some((event) => event._tag === "DraftCleared") || state.phase !== "idle") return undefined
        yield* Effect.sleep(RECHECK_MS)
        return yield* consider(input.sessionID)
      })

      const ended = (sessionID: string, inboxID: string) =>
        Effect.sync(() => {
          const left = [...waitingOf(sessionID)].filter((id) => id !== inboxID)
          if (left.length === 0) waiting.delete(sessionID)
          else waiting.set(sessionID, new Set(left))
        }).pipe(Effect.withSpan("IdleRoots.ended"))

      const forget = (sessionID: string) =>
        Effect.sync(() => {
          roots.delete(sessionID)
          waiting.delete(sessionID)
        }).pipe(Effect.withSpan("IdleRoots.forget"))

      return { idle, heard, ended, draft, forget }
    }),
  )

// ── The fleet target of a landed batch (fleet.ts) ──

export class Verdicts extends Context.Service<
  Verdicts,
  {
    /**
     * Records the fleet target once a batch's run pushed its commit to origin, once per (batch, pushed
     * commit), from the batch's brief on the ledger (its `run`'s document named for it), else the batch file beside
     * `report` (a batch an orchestrator wrote as a file). What that did is logged, and a refusal goes to the run's event
     * log and to the root's context.
     */
    readonly publish: (input: {
      readonly root: Option.Option<string>
      readonly batch: string
      readonly run: Option.Option<string>
      readonly report: Option.Option<string>
      readonly checkout: string
      readonly dotfiles: string
    }) => Effect.Effect<void>
  }
>()("dotfiles-opencode/orchestrate/Verdicts") {}

/** The fleet target recorder, invoked on `land` push: one at a time, deduplicated by batch and pushed commit. */
export const verdictLayer = Layer.effect(
  Verdicts,
  Effect.gen(function* () {
    const fleet = yield* Fleet
    const docs = yield* RunDocs
    const remind = yield* Remind
    const published = new Set<string>()
    const one = yield* Semaphore.make(1)

    /** Says what recording the fleet target did where the orchestrator reads it: the run's event log, the server's log, and, when nothing was published, the root's context. */
    const told = Effect.fn("Verdicts.told")(function* (root: Option.Option<string>, batch: string, run: Option.Option<string>, outcome: FleetOutcome) {
      for (const line of fleetLineOf(batch, outcome, yield* Clock.currentTimeMillis)) {
        if (outcome._tag === "Refused") yield* Effect.logWarning(line)
        else yield* Effect.logInfo(line)
        // A lost line costs the run one fleet reading, never the land.
        yield* Effect.forEach(Option.toArray(run), (name) => docs.note(name, line).pipe(Effect.ignore), { discard: true })
        if (outcome._tag === "Refused") yield* Effect.forEach(Option.toArray(root), (id) => remind.remind(id, { text: line, description: FLEET_DESCRIPTION }).pipe(Effect.ignore), { discard: true })
      }
    })

    const publish = Effect.fn("Verdicts.publish")(function* (input: {
      readonly root: Option.Option<string>
      readonly batch: string
      readonly run: Option.Option<string>
      readonly report: Option.Option<string>
      readonly checkout: string
      readonly dotfiles: string
    }) {
      const key = `${input.batch}\n${input.dotfiles}`
      if (published.has(key)) return
      published.add(key)
      const covered = yield* fleet.covers(input.checkout)
      if (!Option.getOrElse(covered, () => false)) return
      const text = yield* Option.match(input.run, {
        onNone: () => Effect.succeedNone,
        onSome: (run) => docs.get({ run, unit: Option.none(), name: input.batch }).pipe(Effect.orElseSucceed(() => Option.none<string>())),
      })
      const outcome = yield* fleet.record({ report: input.report, batch: input.batch, text, dotfiles: Option.some(input.dotfiles) })
      yield* told(input.root, input.batch, input.run, outcome)
    }, one.withPermits(1))

    return { publish }
  }),
)

// ── A run's skill drift (skill-drift.ts) ──

/** What one drift check of an idle root came to, for the plugin's log. */
export type DriftOutcome =
  | { readonly _tag: "Told"; readonly runs: ReadonlyArray<string> }
  | { readonly _tag: "Quiet"; readonly why: string }
  | { readonly _tag: "Refused"; readonly message: string }

export class SkillDrifts extends Context.Service<
  SkillDrifts,
  {
    /**
     * The session ended its turn. When it is a root that owns runs (it started
     * a step of one), each run is checked against the installed
     * skill: a run never seen records the version; a run that saw an older one
     * goes into one note to the root, and records the new one once told.
     */
    readonly idle: (sessionID: string) => Effect.Effect<DriftOutcome>
  }
>()("dotfiles-opencode/orchestrate/SkillDrifts") {}

/** The drift checks: one at a time, so two idle events tell a run once. */
export const driftLayer = (config: Pick<Config, "place" | "now">) =>
  Layer.effect(
    SkillDrifts,
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const steps = yield* StepLog
      const runs = yield* Runs
      const skill = yield* Skill
      const docs = yield* RunDocs
      const tell = yield* Tell
      const one = yield* Semaphore.make(1)
      const place = config.place ?? currentPlace()
      const sabbathNow = config.now === undefined ? Clock.currentTimeMillis : Effect.succeed(config.now)

      /** A check that tells nothing, and why. */
      const quiet = (why: string): DriftOutcome => ({ _tag: "Quiet", why })

      const idle: (sessionID: string) => Effect.Effect<DriftOutcome> = Effect.fn("SkillDrifts.idle")(
        function* (sessionID: string) {
          if ((yield* sessions.parentOf(sessionID)) !== undefined) return quiet("a subagent")
          // No agent works over the Sabbath, so no reconcile is asked for then.
          if (resumesAt(yield* sabbathNow, place) !== undefined) return quiet("the Sabbath")
          // An unread step log asks for no reconcile: which runs the root owns is not known, so it is quiet, saying why.
          const read = yield* Effect.result(steps.units(sessionID))
          const started = Result.getOrElse(read, (): ReadonlyArray<string> => [])
          if (started.length === 0) return quiet(Result.match(read, { onSuccess: () => "owns no run", onFailure: (unread) => `the ledger could not be read: ${unread.reason}` }))
          const owned = (yield* runs.list).flatMap((run) => (run.units.some((unit) => started.includes(unit.unit)) ? [run.name] : []))
          if (owned.length === 0) return quiet("owns no run")
          const installed = yield* skill.version
          if (installed === undefined) return quiet("the skill's version cannot be read")
          const seenKey = (run: string) => ({ run, unit: Option.none<string>(), name: SKILL_SEEN })
          const checked = yield* Effect.result(
            Effect.forEach(owned, (run) =>
              Effect.gen(function* () {
                const seen = Option.getOrUndefined(Option.map(yield* docs.get(seenKey(run)), (text) => text.trim()))
                const relation = seen === undefined || seen === installed ? undefined : yield* skill.relation(seen, installed)
                const step = stepOf(seen, installed, relation)
                if (step._tag === "Record") yield* docs.put(seenKey(run), installed)
                if (step._tag !== "Tell" || seen === undefined) return Option.none<Drift>()
                const plan = Option.getOrElse(yield* docs.get({ run, unit: Option.none(), name: PLAN }), () => "")
                return Option.some<Drift>({ run, seen, installed, subjects: step.subjects, unrelated: step.unrelated, departures: departuresOf(PLAN, plan) })
              }),
            ),
          )
          if (Result.isFailure(checked)) return quiet(`the ledger could not be read: ${checked.failure.reason}`)
          const drifts = Arr.getSomes(checked.success)
          if (drifts.length === 0) return quiet("every run saw this skill")
          return yield* tell.tell(sessionID, { text: noteOf(drifts), description: descriptionOf(drifts) }).pipe(
            Effect.andThen(Effect.forEach(drifts, (drift) => docs.put(seenKey(drift.run), installed).pipe(Effect.ignore), { discard: true })),
            Effect.as<DriftOutcome>({ _tag: "Told", runs: drifts.map((drift) => drift.run) }),
            Effect.catchTag("NudgeRefused", (refused) => Effect.succeed<DriftOutcome>({ _tag: "Refused", message: refused.message })),
          )
        },
        one.withPermits(1),
      )

      return { idle }
    }),
  )

/** A refused command's agent when it is a start: the agent it asked for, else its child's when gathered; none when neither is known, or for any other command. */
const startAgentOf = (command: Command): Option.Option<string> => {
  if (command._tag !== "StartSubagent") return Option.none()
  const asked = Option.filter(Schema.decodeUnknownOption(Schema.String)(command.asked), (each) => each !== "")
  return Option.orElse(asked, () => Option.fromUndefinedOr(command.childAgent))
}

/** What the log says about a refusal: the Sabbath's sentence, the pace's reason, or the latch the child waits on. */
const whyOf = (rejection: Rejection | PaceHeld): string =>
  Match.value(rejection).pipe(
    Match.tagsExhaustive({
      StepRefused: (step) => step.why,
      StepMisplaced: misplacedStep,
      SabbathRest: (rest) => rest.why,
      PaceHeld: (held) => held.reason,
      CodexNeverImplements: (codex) => `an implementor that names no model never runs on Codex: the ${codex.agent} would run on ${codex.model} and no Opus is offered`,
      VerificationRequiresOpus: verificationRefusal,
      NeverStarts: (never) => never.reason,
      StillLatched: (still) => `subagent ${still.child} is latched until ${new Date(still.opensAt).toISOString()}`,
    }),
  )
