/**
 * Wakes as an OpenCode server plugin. The composition root: it builds the
 * wakes model (`@dotfiles/opencode-wake/model`) on the plugin's storage, the
 * session inbox, owned `/bin/sh` checks and the Bun.cron backstop, registers
 * the `wake`, `monitor`, `wake_cancel`, `wake_list` and `job` tools, takes
 * OpenCode's automation tools (`AUTOMATION_IDS`) out of the registry, and
 * answers the wakes RPC (`WAKES`) the tray, the OS jobs and the schedule
 * migration (`scripts/migrate-schedules.ts`, over `set`) and the image plugin
 * (`cmd/image`, a job over `set`) call.
 *
 * - `wake` sets an alarm and `monitor` a polled command for the calling
 *   session, and return at once; a fire arrives as a synthetic steer that
 *   wakes the session (`notify`: waits for its next turn), or starts a fresh
 *   session (`newSession`). A subagent is refused. Direct tools, so a kernel
 *   cell reaches them as `tools.wake(...)`.
 * - Each entry also gets an OS job (`opencode-wake-<id>`) that fires it when
 *   no server runs: the job starts the OpenCode service and calls `due`.
 * - `job` runs a command as its own process outside the server (a
 *   `systemd-run --user` unit on Linux, a detached process group on the
 *   Mac; runner `job.ts`), so it outlives a restart; its end steers a letter
 *   into the session once, through `due` from the runner after it recorded
 *   the exit, the next start, or the wakes' one recovery sweep; no timer looks
 *   at a running job. `check`, `park`, `wait`, `kill` and `list` over the same
 *   tool; the owner's `park`, `wait` or `kill` that returns a managed job's
 *   end is its delivery, and no letter follows.
 * - `pending({ sessionIDs })` for the tray, `cancel({ sessionID, id })` for its
 *   cancel key, `jobs({ sessionID })` and `kill({ sessionID, id })` for Prime's
 *   job dock item and Jobs tab, `due({ id })` for the OS jobs;
 *   every change publishes `changed({ sessionID })`.
 * - `latch(LatchAsk)` for orchestrate: a held subagent start kept as a latch
 *   of its parent, its child made unprompted; at its time the wakes ask
 *   orchestrate's opener (`OPENER`) to decide it again.
 * - `withdraw({ child, by? })` and `remodel({ child, model, by? })` for the
 *   subagents tool and the owner (`bun cmd/wake/steer.ts withdraw <child>` or
 *   `… model <child> <provider/model>` on the server's host, over ssh for the
 *   workbox; it asks the child's own location, again while its plugins load,
 *   since a call naming no location reaches the service's working directory,
 *   whose plugins may not run yet): a latched start withdrawn, or moved to
 *   another model and decided at once, by an ancestor of its child or the owner.
 * - Each alarm and monitor is a row of OpenCode's automation store
 *   (`ctx.experimental.automation`, mods/wake/opencode/automations.ts): the
 *   row's program calls `wake_fire` or `wake_check`, Code Mode tools only a
 *   row's own run may call, which fire the alarm or check the monitor.
 * - On start it arms this directory's entries (one past due fires now, and
 *   says how late) and drops OS jobs whose entry went; a deleted session's
 *   entries go; a notice goes once the session's turn takes it.
 *
 * Options: `backstop: "off"` keeps the OS jobs in memory (scenarios, tests);
 * `bun` and `opencode` name those programs by path.
 */
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as BunStdio from "@effect/platform-bun/BunStdio"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Clock, Context, Deferred, Effect, type FileSystem, Layer, Option, Ref, Schema, Stream, Struct } from "effect"
import { AUTOMATION_IDS } from "@dotfiles/opencode-wake/automations"
import * as CronBackstop from "@dotfiles/opencode-wake/cron/backstop"
import * as MemoryBackstop from "@dotfiles/opencode-wake/memory/backstop"
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "@dotfiles/opencode-wake/job"
import { alarmReceipt, cancelReceipt, durationOf, jobListing, jobReceipt, jobReport, listing, monitorReceipt } from "@dotfiles/opencode-wake/message"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as Model from "@dotfiles/opencode-wake/model"
import * as Registry from "@dotfiles/opencode-wake/registry"
import * as OpenCodeAutomations from "@dotfiles/opencode-wake/opencode/automations"
import * as OpenCodeAwaited from "@dotfiles/opencode-wake/opencode/awaited"
import * as OpenCodeCourier from "@dotfiles/opencode-wake/opencode/courier"
import * as OpenCodeEnds from "@dotfiles/opencode-wake/opencode/ends"
import * as OpenCodeFate from "@dotfiles/opencode-wake/opencode/fate"
import * as OpenCodeHeld from "@dotfiles/opencode-wake/opencode/held"
import * as OpenCodeInbox from "@dotfiles/opencode-wake/opencode/inbox"
import * as OpenCodeJobTool from "@dotfiles/opencode-wake/opencode/job-tool"
import * as OpenCodeWaits from "@dotfiles/opencode-wake/opencode/waits"
import * as OpenCodeOpener from "@dotfiles/opencode-wake/opencode/opener"
import * as OpenCodeStore from "@dotfiles/opencode-wake/opencode/store"
import * as ProcessChecks from "@dotfiles/opencode-wake/process/checks"
import * as HandleProcesses from "@dotfiles/opencode-wake/process/handle-processes"
import * as ProcessRunner from "@dotfiles/opencode-wake/process/runner"
import { sessionHost } from "@dotfiles/opencode-wake/process/session-host"
import { type Env, type SessionHost, withSession } from "@dotfiles/opencode-wake/session-env"
import { type Latched, LatchAsk } from "@dotfiles/opencode-wake/latch"
import { type Backstop, Changes, type Checks, Courier, type Opener, Runner, ServerProcess, type WakeStore } from "@dotfiles/opencode-wake/service"
import type { JobRecord } from "@dotfiles/opencode-wake/job"
import type { Letter } from "@dotfiles/opencode-wake/message"
import { tail } from "../../mods/kernel/filestore/files.ts"
import { omittedNotice, viewOf } from "../../mods/kernel/output.ts"
import { actionDenied } from "../../mods/kernel/tools.ts"
import { isoOf, makeSequencer } from "../../mods/log-view/envelope.ts"
import type { JobEndRecord } from "../../mods/log-view/record.ts"
import {
  CANCEL_DESCRIPTION,
  CancelInput,
  JOB_DESCRIPTION,
  JobInput,
  LIST_DESCRIPTION,
  ListInput,
  MONITOR_DESCRIPTION,
  MonitorInput,
  NAMES,
  ROW_DESCRIPTIONS,
  ROW_RUNS,
  ROW_TOOLS,
  RowInput,
  WAKE_DESCRIPTION,
  WakeInput,
} from "@dotfiles/opencode-wake/tools"
import {
  type Armed,
  type Board,
  type Cancelled,
  type Due,
  type Killed,
  type Pending,
  RemodelAsk,
  SetAsk,
  type Steered,
  WAKES,
  type WakeRejected,
  WithdrawAsk,
} from "@dotfiles/opencode-wake/wake"

export const Options = Schema.Struct({
  /** `cron` (default): an OS job per entry through Bun.cron. `off`: jobs held in memory, for a server whose wakes must not outlive it. */
  backstop: Schema.optional(Schema.Literals(["cron", "off"])),
  /** A real bun, by path; default the one on PATH, else ~/.bun/bin/bun. */
  bun: Schema.optional(Schema.String),
  /** The launcher an OS job starts OpenCode with; default ~/.local/bin/opencode. */
  opencode: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

/** What the wakes run on. */
export type Externals = WakeStore | Courier | Checks | Backstop | Opener | Runner | ServerProcess

/** The OS job's script, beside this file; a job's entry file names it through the share's `current.plugins` when it is in a build's tree (`CronBackstop.stableScript`). */
export const SCRIPT = fileURLToPath(new URL("./backstop.ts", import.meta.url))
/**
 * A job's runner, beside this file, by its own path even in a build's tree: the runner starts at once and
 * runs as `bun <tree>/…/job.ts`, so the prune keeps that tree while it runs (`mods/update/trees.ts`
 * `namedBy`), and the job ends on the code it started with.
 */
export const JOB_SCRIPT = fileURLToPath(new URL("./job.ts", import.meta.url))

/** An answer's own cut, at `chars`. One the kernel cut already has its notice beyond them, and is not cut again. */
const viewWithin = (chars: number) => {
  const cutAlready = chars + omittedNotice(Number.MAX_SAFE_INTEGER).length
  return (text: string) => Option.getOrElse(Option.liftPredicate(text, (whole) => whole.length <= cutAlready), () => viewOf(text, chars))
}

const bunOf = (options: Options, home: string) => options.bun ?? Bun.which("bun") ?? path.join(home, ".bun", "bin", "bun")

/**
 * The job runner's config. Its environment is `env` with the user's session names it lacks
 * (`session-env.ts`): a server that came up from cron has none, and without them `systemd-run --user`
 * cannot reach the user manager and a job's own command cannot either. The heal is read at each plugin
 * load, so a server already running from cron starts its next jobs healed after a reload, with no restart.
 */
export const runnerConfigOf = (options: Options, env: Env, host: SessionHost): ProcessRunner.Config => {
  const healed = withSession(env, host)
  const home = Option.getOrElse(Option.fromUndefinedOr(env.HOME), () => TuiDirs.dirs().home)
  return {
    root: path.join(env.XDG_STATE_HOME ?? path.join(home, ".local", "state"), "opencode-job"),
    bun: bunOf(options, home),
    script: JOB_SCRIPT,
    platform: process.platform,
    env: healed,
    opencode: options.backstop === "off" ? undefined : (options.opencode ?? path.join(home, ".local", "bin", "opencode")),
    exec: CronBackstop.execIn(healed),
  }
}

/** Where jobs run: their own processes, whose end calls the service through the backstop's script unless the backstop is off. */
export const runnerOf = (options: Options, env: Readonly<Record<string, string | undefined>> = process.env): Layer.Layer<Runner, never, FileSystem.FileSystem> =>
  Layer.unwrap(Effect.map(sessionHost(process.platform), (host) => ProcessRunner.layer(runnerConfigOf(options, env, host))))

/** The OS backstop the options pick. */
export const backstopOf = (options: Options, env: Readonly<Record<string, string | undefined>> = process.env): Layer.Layer<Backstop> => {
  if (options.backstop === "off") return MemoryBackstop.layer(MemoryBackstop.empty())
  const home = env.HOME ?? TuiDirs.dirs().home
  return CronBackstop.layer({
    bun: bunOf(options, home),
    script: SCRIPT,
    jobs: path.join(env.XDG_STATE_HOME ?? path.join(home, ".local", "state"), "opencode-wake", "jobs"),
    opencode: options.opencode ?? path.join(home, ".local", "bin", "opencode"),
    env,
    platform: process.platform,
    launchAgents: path.join(home, "Library", "LaunchAgents"),
    exec: CronBackstop.exec,
  })
}

/** The live externals: the plugin's storage, the session inbox, owned checks, orchestrate's opener, the backstop the options pick, job processes, and the process this runs in. */
export const live = (ctx: Plugin.Context, options: Options): Layer.Layer<Externals, never, FileSystem.FileSystem> =>
  Layer.mergeAll(
    OpenCodeStore.fromContext(ctx),
    OpenCodeCourier.fromContext(ctx),
    ProcessChecks.layer,
    OpenCodeOpener.fromContext(ctx),
    backstopOf(options),
    runnerOf(options),
    ProcessRunner.serverLayer.pipe(Layer.provide(BunStdio.layer)),
  )

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })
const refused = (failure: WakeRejected) => new Tool.Error({ message: failure.reason, error: failure })

const asked = (what: string) => new Tool.Error({ message: what })

/** The `job` tool: run, check, wait, kill and list over the wakes' jobs. */
const jobTool = (wakes: Context.Service.Shape<typeof Model.WakesModel>, input: JobInput, sessionID: string, call: Model.HostCall) => {
  const action = input.action ?? "run"
  if (action === "list") return wakes.jobs(sessionID).pipe(Effect.map(({ jobs, now }) => text(jobListing(jobs, now))))
  if (action === "run") {
    if (input.command === undefined || input.note === undefined) return Effect.fail(asked('job({ action: "run" }) needs a command and a note'))
    return wakes
      .job(sessionID, { command: input.command, cwd: input.cwd, note: input.note, heavy: input.heavy, timeoutSeconds: input.timeoutSeconds })
      .pipe(Effect.map(({ job, launched }) => text(jobReceipt(job, launched))), Effect.mapError(refused))
  }
  const id = input.id
  if (id === undefined) return Effect.fail(asked(`job({ action: "${action}" }) needs the job's id`))
  if (action === "check") return wakes.check(sessionID, id).pipe(Effect.map(({ view, now }) => text(jobReport(view, now))), Effect.mapError(refused))
  if (action === "park") return wakes.park(sessionID, id, call).pipe(Effect.map((watched) => text(jobReport(watched.view, watched.now, handedOver(watched, "It runs: end your turn; its end letter comes once.")))), Effect.mapError(refused))
  if (action === "wait") {
    const ms = Math.min(MAX_WAIT_MS, Math.max(0, input.ms ?? DEFAULT_WAIT_MS))
    return wakes.wait(sessionID, id, ms, call).pipe(
      Effect.map((watched) => text(jobReport(watched.view, watched.now, handedOver(watched, `It still runs after a wait of ${durationOf(ms)}; its end letter still comes.`)))),
      Effect.mapError(refused),
    )
  }
  return wakes.kill(sessionID, id, call).pipe(
    Effect.map((watched) =>
      text(jobReport(watched.view, watched.now, [...(watched.asked ? [] : ["It was not running, so nothing was stopped."]), ...handedOver(watched, "It was asked to stop; its end letter comes once it ends.")])),
    ),
    Effect.mapError(refused),
  )
}

/** What a `park`, `wait` or `kill` answer says of the end: delivered here, or still owed by its letter. */
const handedOver = (watched: Model.Watched, running: string): ReadonlyArray<string> => {
  if (!watched.ended) return [running]
  return watched.delivered ? ["This answer is its end: no letter follows."] : ["Its end letter goes (or went) to its session."]
}

/** What a call's end tells the wakes once the host ran it: its answer is with the host, or it failed and never reached the session. */

const JobLetterMeta = Schema.Struct({
  source: Schema.Literal("wake"),
  kind: Schema.Literal("job"),
  id: Schema.String,
  progress: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(Schema.String),
  // A job ended by a signal (its timeout, the owner's kill) has no exit code: its letter says null.
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  timedOut: Schema.optionalKey(Schema.Boolean),
  killed: Schema.optionalKey(Schema.Boolean),
  tick: Schema.optionalKey(Schema.Number),
  firedAt: Schema.optionalKey(Schema.Number),
})
const decodeJobLetterMeta = Schema.decodeUnknownOption(JobLetterMeta)

interface JobEndOutcome {
  readonly exit: number
  readonly status: string
}

const jobStatusFromRecord = (record: JobRecord): JobEndOutcome => {
  if (record.run.state !== "ended") return { exit: -1, status: record.run.state }
  const { exit } = record.run
  const code = Option.getOrElse(Option.fromNullishOr(exit.exitCode), () => -1)
  if (exit.timedOut) return { exit: code, status: "timed-out" }
  if (exit.killed) return { exit: code, status: "killed" }
  if (Option.isSome(Option.fromNullishOr(exit.signal))) return { exit: code, status: "signalled" }
  return { exit: code, status: "exited" }
}

const jobStatusFromMeta = (meta: typeof JobLetterMeta.Type): JobEndOutcome => {
  const code = Option.getOrElse(Option.fromNullishOr(meta.exitCode), () => -1)
  if (meta.timedOut === true) return { exit: code, status: "timed-out" }
  if (meta.killed === true) return { exit: code, status: "killed" }
  if (meta.state === "ended") return { exit: code, status: "exited" }
  return { exit: code, status: Option.getOrElse(Option.fromUndefinedOr(meta.state), () => "exited") }
}

const attachJobEndRecord = Effect.fn("Wake.attachJobEndRecord")(function* (
  sessionID: string,
  delivery: string,
  letter: Letter,
  runner: Runner["Service"],
  nextSeq: (sid: string) => Effect.Effect<number>,
) {
  const parsed = decodeJobLetterMeta(letter.metadata)
  if (Option.isNone(parsed)) return letter
  const meta = parsed.value
  if (meta.progress === true) return letter
  const stored = yield* runner.read(meta.id).pipe(
    Effect.map(Option.fromUndefinedOr),
    Effect.orElseSucceed(() => Option.none<JobRecord>()),
  )
  const command = Option.match(stored, { onNone: () => "", onSome: (rec) => rec.spec.command })
  const outcome = Option.match(stored, {
    onNone: () => jobStatusFromMeta(meta),
    onSome: (rec) => jobStatusFromRecord(rec),
  })
  const now = yield* Clock.currentTimeMillis
  const stamp = Option.getOrElse(
    Option.orElse(Option.fromUndefinedOr(meta.tick), () => Option.fromUndefinedOr(meta.firedAt)),
    () => now,
  )
  const seq = yield* nextSeq(sessionID)
  const record: typeof JobEndRecord.Type = {
    v: 1,
    t: "job.end",
    id: delivery,
    callID: delivery,
    seq,
    sessionID,
    jobID: meta.id,
    command,
    exit: outcome.exit,
    status: outcome.status,
    at: isoOf(stamp),
  }
  return { ...letter, metadata: { ...letter.metadata, record } }
})

/** What `set` placed: its id, and what the tool's answer says beside it. */
interface Placement {
  readonly id: string
  readonly said?: string
}

/** How long an earlier instance's kernel has to leave its cells (its own wait for a save, and the way there and back) before they are told as lost. */
const LEAVE_MS = 3_000

const PendingInput = Schema.Struct({ sessionIDs: Schema.Array(Schema.String) })
const DueInput = Schema.Struct({ id: Schema.String })
const CancelAsk = Schema.Struct({ sessionID: Schema.String, id: Schema.String })
const SessionAsk = Schema.Struct({ sessionID: Schema.String })

/** The plugin on `externals`: OpenCode's in a server, the memory doubles in the seam test. */
export const make = <R = never>(externals: (ctx: Plugin.Context, options: Options) => Layer.Layer<Externals, never, R>) =>
  Plugin.define({
    id: WAKES.id,
    effect: Effect.fn("Wake.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options ?? {}).pipe(
        Effect.mapError((error) => new Error(`${WAKES.id}: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      // Changes are announced once the RPC is registered; one before then has no reader to tell.
      const announce = yield* Ref.make<(sessionID: string) => Effect.Effect<void>>(() => Effect.void)
      const changes = Layer.succeed(Changes, { changed: (sessionID) => Effect.flatMap(Ref.get(announce), (emit) => emit(sessionID)) })
      const server = { id: ProcessRunner.serverHere(), live: (id: string) => Effect.sync(() => ProcessRunner.serverRuns(id)) }
      const cancelledTo = yield* Ref.make<(ids: ReadonlyArray<string>) => Effect.Effect<void>>(() => Effect.void)
      /** Tells the event once the RPC is registered. */
      const lostTo = yield* Deferred.make<(ids: ReadonlyArray<string>) => Effect.Effect<void>>()
      /** The askings to leave handles (`lost`) under way, by their ids: done once an owner left them (`left`). */
      const leaving = new Map<string, Deferred.Deferred<void>>()
      const leave = (ids: ReadonlyArray<string>, answered: boolean) =>
        Effect.gen(function* () {
          if (!answered) return yield* (yield* Deferred.await(lostTo))(ids)
          const left = Option.getOrElse(Option.fromUndefinedOr(leaving.get(ids.join())), () => Deferred.makeUnsafe<void>())
          leaving.set(ids.join(), left)
          yield* (yield* Deferred.await(lostTo))(ids)
          yield* Deferred.await(left)
        }).pipe(Effect.timeoutOption(LEAVE_MS), Effect.ensuring(Effect.sync(() => leaving.delete(ids.join()))), Effect.asVoid)
      const sequencer = yield* makeSequencer(ctx)
      const builtExternals = yield* Layer.build(externals(ctx, options))
      const baseCourier = Context.get(builtExternals, Courier)
      const baseRunner = Context.get(builtExternals, Runner)
      const wrappedCourier = Courier.of({
        ...baseCourier,
        deliver: (sessionID, delivery, letter, resume, joins) =>
          attachJobEndRecord(sessionID, delivery, letter, baseRunner, sequencer.next).pipe(
            Effect.flatMap((enriched) => baseCourier.deliver(sessionID, delivery, enriched, resume, joins)),
          ),
      })
      const providedExternals = Layer.succeedContext(Context.add(builtExternals, Courier, wrappedCourier))
      const held = OpenCodeHeld.make()
      const inboxes = OpenCodeInbox.make()
      yield* OpenCodeInbox.install(ctx, inboxes)
      const awaited = OpenCodeAwaited.fromContext(ctx)
      const services = yield* Layer.build(
        Layer.merge(
          Model.layer({
            directory: ctx.location.directory,
            answered: OpenCodeCourier.answeredOf(ctx),
            ownerHere: OpenCodeCourier.ownerHere(ctx),
            server,
          }),
          Registry.layer({
            server: server.id,
            location: ctx.location.directory,
            live: server.live,
            self: Context.get(builtExternals, ServerProcess).self,
            queued: inboxes.queued,
            busy: held.busy(OpenCodeCourier.busyOf(ctx)),
            turn: held.turn(OpenCodeCourier.turnOf(ctx)),
            cancelled: (ids) => Effect.flatMap(Ref.get(cancelledTo), (tell) => tell(ids)),
            lost: leave,
            processes: HandleProcesses.processes,
            awaited,
            fate: OpenCodeFate.make(ctx, inboxes, awaited, tail),
            job: OpenCodeJobTool.make(OpenCodeJobTool.fromContext(ctx), actionDenied),
          }),
        ).pipe(Layer.provide(Layer.mergeAll(providedExternals, changes, OpenCodeAutomations.fromContext(ctx)))),
      )
      const wakes = Context.get(services, Model.WakesModel)
      const registry = Context.get(services, Registry.Registry)
      // Which shell a running cell waits on.
      const waitedOn = yield* OpenCodeWaits.install(ctx, registry)
      const turnEnded = (sessionID: string) => Clock.currentTimeMillis.pipe(Effect.flatMap((at) => registry.ended(sessionID, at)), Effect.ignoreCause)
      /** The sessions a turn of which this copy has met. */
      const met = new Set<string>()
      const turnStarts = (sessionID: string) =>
        Effect.suspend(() => {
          met.add(sessionID)
          return Effect.andThen(Effect.ignoreCause(registry.began(sessionID)), Effect.ignoreCause(wakes.rides(sessionID, true)))
        })

      yield* ctx.tool.transform((editor) => {
        // The wake tools replace OpenCode's automation tools: an automation fires by prompting its session with its
        // whole action, a real user message each time; a wake or a monitor fires as a short synthetic notice. They are
        // offered while the `automations` config key is on (the default), and removed here for every agent either way, by every id a
        // fork gives them (removing an id the registry lacks does nothing).
        for (const id of AUTOMATION_IDS) editor.remove(id)
        // Direct tools beside the others, so they are offered without code mode and reached from a kernel cell.
        editor.add({
          name: NAMES.wake,
          description: WAKE_DESCRIPTION,
          input: WakeInput,
          options: { codemode: false },
          execute: (input, context) =>
            wakes.wake(context.sessionID, input).pipe(
              Effect.map((placed) => text(alarmReceipt(placed.entry, placed.now, placed.warning))),
              Effect.mapError(refused),
            ),
        })
        editor.add({
          name: NAMES.monitor,
          description: MONITOR_DESCRIPTION,
          input: MonitorInput,
          options: { codemode: false },
          execute: (input, context) =>
            wakes.monitor(context.sessionID, input).pipe(
              Effect.map((placed) => text(monitorReceipt(placed.entry, placed.now, placed.warning, placed.raised))),
              Effect.mapError(refused),
            ),
        })
        editor.add({
          name: NAMES.cancel,
          description: CANCEL_DESCRIPTION,
          input: CancelInput,
          options: { codemode: false },
          execute: (input, context) => wakes.cancel(context.sessionID, input.id).pipe(Effect.map((gone) => text(cancelReceipt(gone))), Effect.mapError(refused)),
        })
        editor.add({
          name: NAMES.list,
          description: LIST_DESCRIPTION,
          input: ListInput,
          options: { codemode: false },
          execute: (_input, context) => wakes.list(context.sessionID).pipe(Effect.map((listed) => text(listing(listed.entries, listed.notices, listed.now, listed.foreign)))),
        })
        editor.add({
          name: NAMES.job,
          description: JOB_DESCRIPTION,
          input: JobInput,
          options: { codemode: false },
          execute: (input, context) => jobTool(wakes, input, context.sessionID, { id: context.id, message: context.messageID }),
        })
        // What a wake's row runs (Code Mode tools, as a row's program calls them): only that row's own run may call one.
        for (const run of ROW_RUNS)
          editor.add({
            name: ROW_TOOLS[run],
            description: ROW_DESCRIPTIONS[run],
            input: RowInput,
            execute: (input, context) =>
              Option.match(Option.fromUndefinedOr(context.automation), {
                onNone: () => Effect.fail(asked(`${ROW_TOOLS[run]} runs only from a wake's automation row`)),
                onSome: (automation) => wakes.row(automation.id, run, input.wake).pipe(Effect.map(text)),
              }),
          })
      })

      // A shell's end a call took in a turn that ended before any request read it is told as the turn ends.
      yield* OpenCodeEnds.install(ctx)

      // A subagent whose cell runs on hands back once that cell is told, not before.
      yield* OpenCodeHeld.install(ctx, held, inboxes, registry, awaited)

      // A compaction takes a session's calls out of every later read: each end a call of it holds is settled by the
      // call's part in the view it replaces, before it goes.
      yield* ctx.session.hook("compaction", (event) =>
        Effect.cached(OpenCodeCourier.beforeCompaction(ctx, event.sessionID)).pipe(
          Effect.flatMap((read) => wakes.compacting(event.sessionID, (call, message) => read.pipe(Effect.map((answer) => answer(call, message))))),
          Effect.ignoreCause,
        ),
      )

      // What settled since the last turn and is not told yet is in the inbox before the turn's first request reads it.
      yield* ctx.session.hook("experimental.wake", (event) => turnStarts(event.sessionID))
      // A turn a restart cut goes on with no such start: its first step here is one. Any other step takes the notices kept for it.
      yield* ctx.session.hook("experimental.step", (event) =>
        Effect.suspend(() => {
          if (!met.has(event.sessionID)) return turnStarts(event.sessionID)
          return Effect.andThen(Effect.ignoreCause(registry.rides(event.sessionID)), Effect.ignoreCause(wakes.rides(event.sessionID, false)))
        }),
      )

      // A deleted session's wakes go; a notice goes once the session's turn took its message; a `job` call's answer
      // committed to its session (or failed there) settles the end it took; a revert gives the ends its calls held
      // back to their letters.
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.deleted",
              "session.inbox.delivered",
              "session.tool.success",
              "session.tool.failed",
              "session.revert.committed",
              "session.moved",
              "session.unarchived",
              "session.execution.interrupted",
              "session.execution.succeeded",
              "session.execution.failed",
              "shell.created",
              "shell.exited",
            ],
          })
          .pipe(
          Stream.runForEach((event) => {
            switch (event.type) {
              case "session.deleted":
                met.delete(event.data.sessionID)
                return wakes.forget(event.data.sessionID).pipe(Effect.andThen(registry.forget(event.data.sessionID)), Effect.ignoreCause)
              // An archived session's parked letters go, under their ids, once it is back.
              case "session.unarchived":
                return registry.unpark(event.data.sessionID).pipe(Effect.ignoreCause)
              // H10: the owner's stop of a running session cancels its open handles; no letter follows.
              // A turn's end starts the caps of the batches of calls its turns left running (H12).
              case "session.execution.succeeded":
              case "session.execution.failed":
                return turnEnded(event.data.sessionID)
              case "session.execution.interrupted":
                if (event.data.reason !== "user") return turnEnded(event.data.sessionID)
                return registry.stopped(event.data.sessionID).pipe(Effect.andThen(turnEnded(event.data.sessionID)), Effect.ignoreCause)
              case "session.inbox.delivered":
                return wakes.read(event.data.inboxID).pipe(Effect.ignoreCause)
              case "session.tool.success":
                return wakes.answered(event.data.sessionID, { id: event.data.id, message: event.data.assistantMessageID }, "committed").pipe(Effect.ignoreCause)
              case "session.tool.failed":
                return wakes.answered(event.data.sessionID, { id: event.data.id, message: event.data.assistantMessageID }, "failed").pipe(Effect.ignoreCause)
              // A shell a kept call started is recorded on its handle, so a lost or cancelled call's reap finds it.
              case "shell.created":
                return Option.match(seenOf(event.data.info), { onNone: () => Effect.void, onSome: (shell) => registry.seen(shell).pipe(Effect.andThen(waitedOn(shell)), Effect.ignoreCause) })
              case "shell.exited":
                return registry.shellOver(event.data.id).pipe(Effect.ignoreCause)
              case "session.revert.committed":
              case "session.moved":
                return wakes.recheckOwner(event.data.sessionID).pipe(Effect.ignoreCause)
            }
          }),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )

      const registration = yield* ctx.rpc
        .register(WAKES, {
          pending: (input) =>
            Schema.decodeUnknownEffect(PendingInput)(input).pipe(
              Effect.flatMap(({ sessionIDs }) => wakes.pending(sessionIDs)),
              Effect.map((answer): Pending => ({ ...answer, complete: true, covers: "host" })),
              Effect.catch(() => Clock.currentTimeMillis.pipe(Effect.map((now): Pending => ({ now, entries: [], notices: [] })))),
            ),
          due: (input) =>
            Schema.decodeUnknownEffect(DueInput)(input).pipe(
              Effect.flatMap(({ id }) => wakes.due(id)),
              Effect.orElseSucceed((): Due => ({ outcome: "pending" })),
            ),
          latch: (input) =>
            Schema.decodeUnknownEffect(LatchAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a latch: ${error.message}` })),
              Effect.flatMap((ask) => wakes.latch(ask)),
              Effect.map((latched): Latched => ({ outcome: "latched", id: latched.id, child: latched.child })),
              Effect.catch((failure) => Effect.succeed<Latched>({ outcome: "refused", reason: failure.reason })),
            ),
          cancel: (input) =>
            Schema.decodeUnknownEffect(CancelAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a cancel: ${error.message}` })),
              Effect.flatMap(({ sessionID, id }) => wakes.cancel(sessionID, id)),
              Effect.map((ids): Cancelled => ({ outcome: "cancelled", ids })),
              Effect.catch((failure) => Effect.succeed<Cancelled>({ outcome: "refused", reason: failure.reason })),
            ),
          withdraw: (input) =>
            Schema.decodeUnknownEffect(WithdrawAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a withdrawal: ${error.message}` })),
              Effect.flatMap(({ child, by }) => wakes.withdraw(child, by)),
              Effect.map((steered): Steered => ({ outcome: "steered", ...steered })),
              Effect.catch((failure) => Effect.succeed<Steered>({ outcome: "refused", reason: failure.reason })),
            ),
          remodel: (input) =>
            Schema.decodeUnknownEffect(RemodelAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a remodel: ${error.message}` })),
              Effect.flatMap(({ child, model, by }) => wakes.remodel(child, model, by)),
              Effect.map((steered): Steered => ({ outcome: "steered", ...steered })),
              Effect.catch((failure) => Effect.succeed<Steered>({ outcome: "refused", reason: failure.reason })),
            ),
          jobs: (input) =>
            Schema.decodeUnknownEffect(SessionAsk)(input).pipe(
              Effect.flatMap(({ sessionID }) => Effect.zipWith(wakes.board(sessionID), registry.list(sessionID), (board, handles) => ({ ...board, cells: Handles.runningCells(handles) }))),
              Effect.map((answer): Board => ({ ...answer, complete: true, covers: "host" })),
              Effect.catch(() => Clock.currentTimeMillis.pipe(Effect.map((now): Board => ({ now, jobs: [] })))),
            ),
          kill: (input) =>
            Schema.decodeUnknownEffect(CancelAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a kill: ${error.message}` })),
              // A running cell is stopped as `tools.handles.cancel` stops it; any other id is a job's.
              Effect.flatMap(({ sessionID, id }) => Effect.flatMap(registry.cancel(sessionID, id), (cancelled) => Effect.asVoid(Effect.when(wakes.stop(sessionID, id), Effect.succeed(!cancelled))))),
              Effect.map((): Killed => ({ outcome: "killed" })),
              Effect.catch((failure) => Effect.succeed<Killed>({ outcome: "refused", reason: failure.reason })),
            ),
          set: (input) =>
            Schema.decodeUnknownEffect(SetAsk)(input).pipe(
              Effect.mapError((error) => ({ reason: `not a wake, a monitor or a job: ${error.message}` })),
              Effect.flatMap((ask) => {
                if ("wake" in ask) return wakes.wake(ask.sessionID, ask.wake).pipe(Effect.map((placed): Placement => ({ id: placed.entry.id })))
                if ("monitor" in ask)
                  return wakes.monitor(ask.sessionID, ask.monitor).pipe(
                    Effect.map((placed): Placement => Option.match(placed.raised, { onNone: () => ({ id: placed.entry.id }), onSome: (said) => ({ id: placed.entry.id, said }) })),
                  )
                return wakes.job(ask.sessionID, ask.job).pipe(Effect.map((started): Placement => ({ id: started.job.id })))
              }),
              Effect.map((set): Armed => ({ outcome: "set", ...set })),
              Effect.catch((failure) => Effect.succeed<Armed>({ outcome: "refused", reason: failure.reason })),
            ),
        })
        .pipe(Effect.orDie)
      yield* Ref.set(announce, (sessionID) => registration.events.emit("changed", { sessionID }).pipe(Effect.ignore))

      const settle = (ask: typeof Handles.SettleAsk.Type) =>
        registry.settle({ id: ask.id, outcome: ask.outcome, value: Option.fromUndefinedOr(ask.value), to: Option.fromUndefinedOr(ask.to), record: Option.fromUndefinedOr(ask.record), ...Struct.pick(ask, ["awaited", "routine"]), ...Option.match(Option.fromUndefinedOr(ask.viewChars), { onNone: () => ({}), onSome: (chars) => ({ view: viewWithin(chars) }) }) })
      // The registry's RPC (HANDLES): the kernel opens and settles its handles, a cell reads them, a stop cancels them.
      const handles = yield* ctx.rpc
        .register(Handles.HANDLES, {
          open: (input) =>
            Schema.decodeUnknownEffect(Handles.OpenAsk)(input).pipe(
              Effect.flatMap((ask) => registry.open({ id: ask.id, sessionID: ask.sessionID, kind: ask.kind, tool: Option.fromUndefinedOr(ask.tool), ...Struct.pick(ask, ["routine", "note", "startedAt", "line", "lines", "call", "unsaved"]) })),
              Effect.map((opened) => ({ opened })),
              Effect.orElseSucceed(() => ({ opened: false })),
            ),
          line: (input) =>
            Schema.decodeUnknownEffect(Handles.LineAsk)(input).pipe(
              Effect.flatMap(registry.line),
              Effect.map((written) => ({ written })),
              Effect.orElseSucceed(() => ({ written: false })),
            ),
          settle: (input) =>
            Schema.decodeUnknownEffect(Handles.SettleAsk)(input).pipe(
              Effect.flatMap(settle),
              Effect.as({ settled: true }),
              Effect.orElseSucceed(() => ({ settled: false })),
            ),
          get: (input) =>
            Schema.decodeUnknownEffect(Handles.HandleAsk)(input).pipe(
              Effect.flatMap(({ sessionID, id }) => registry.get(sessionID, id)),
              Effect.orElseSucceed((): Handles.Reading => ({ state: "unknown" })),
            ),
          list: (input) =>
            Schema.decodeUnknownEffect(Handles.SessionAsk)(input).pipe(
              Effect.flatMap(({ sessionID }) => registry.list(sessionID)),
              Effect.map((listed) => ({ handles: listed.map(({ id, kind, phase, tool, startedAt }) => ({ id, kind, state: phase._tag, tool, startedAt })) })),
              Effect.orElseSucceed(() => ({ handles: [] })),
            ),
          cancel: (input) =>
            Schema.decodeUnknownEffect(Handles.HandleAsk)(input).pipe(
              Effect.flatMap(({ sessionID, id }) => registry.cancel(sessionID, id)),
              Effect.map((cancelled) => ({ cancelled })),
              Effect.orElseSucceed(() => ({ cancelled: false })),
            ),
          stopped: (input) =>
            Schema.decodeUnknownEffect(Handles.SessionAsk)(input).pipe(
              Effect.flatMap(({ sessionID }) => registry.stopped(sessionID)),
              Effect.map((ids) => ({ ids })),
              Effect.orElseSucceed(() => ({ ids: [] })),
            ),
        })
        .pipe(Effect.orDie)
      yield* Ref.set(cancelledTo, (ids) => handles.events.emit("cancelled", { ids }).pipe(Effect.ignore))
      // Heard before the first is asked to leave.
      yield* Stream.suspend(() => ctx.rpc(Handles.LEAVES).events.subscribe("left")).pipe(
        Stream.runForEach((heard) =>
          Schema.decodeUnknownEffect(Handles.Left)(heard.data).pipe(
            // The instance that asked takes it alone: the one that goes hears it too, and would send the same letter again.
            Effect.flatMap(({ ids, settles }) =>
              Effect.forEach(
                Option.toArray(Option.fromUndefinedOr(leaving.get(ids.join()))),
                (left) => Effect.andThen(Effect.forEach(settles, settle, { discard: true }), Deferred.succeed(left, void 0)),
                { discard: true },
              ),
            ),
            Effect.ignoreCause,
          ),
        ),
        Effect.ignoreCause,
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Deferred.succeed(lostTo, (ids) => handles.events.emit("lost", { ids }).pipe(Effect.ignore))

      // A stopping kernel's last save, in its rows before this instance's end tells the cells lost.
      yield* Effect.forkScoped(
        ctx.rpc(Handles.KERNEL).events.subscribe("stopped").pipe(
          Stream.map((heard) => Option.getOrElse(Schema.decodeUnknownOption(Handles.CellsStopped)(heard.data), () => ({ cells: [] }))),
          Stream.runForEach(({ cells }) =>
            Effect.andThen(Effect.forEach(cells, registry.line, { discard: true }), handles.events.emit("recorded", { ids: cells.map((each) => each.id) })).pipe(Effect.ignoreCause),
          ),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )

      // Arm what was set before this start, and fire what came due meanwhile, without holding up the start; the
      // registry retires the dead owners, then sends every owed letter again under its delivery id.
      yield* Effect.forkScoped(wakes.start.pipe(Effect.ignoreCause))
      yield* Effect.forkScoped(registry.start.pipe(Effect.ignoreCause))
    }),
  })

/** A shell the host created, as its `shell.created` event carries it. */
interface Created {
  readonly id: string
  readonly command: string
  readonly pid?: number
  readonly file: string
  readonly metadata: { readonly sessionID?: unknown }
  readonly time: { readonly started: number }
}
/** A created shell as the registry reads it: one a session's call ran, with its pid. */
const seenOf = (info: Created): Option.Option<Registry.Seen> =>
  Option.flatMap(Option.fromUndefinedOr(info.pid), (pid) =>
    Option.map(Schema.decodeUnknownOption(Schema.String)(info.metadata.sessionID), (sessionID) => ({
      shell: info.id,
      sessionID,
      command: info.command,
      pid,
      created: info.time.started,
      file: info.file,
    })),
  )

export default make(live)
