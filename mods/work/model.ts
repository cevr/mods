// The rift tool's handler: it reads where the calling session runs, finds the
// warm source, and creates, lists, removes and lands Rifts through the Rifts
// and Landing contracts, removing only what `removal` (workspace.ts) allows,
// and runs the workbox's own scripts through Workbox. A land's accept check
// runs in the background, in this layer's scope, and wakes the calling
// session through Notices; a pushed land's, and its post-land step, are owed
// (PostLandDebts) from the push, so a restart mid-check loses neither. A repository with `rift.push` false is checked,
// not pushed: each Rift answered green or red, every Rift kept. With
// `rift.mergeCheck` a land goes by receipts (`cover`, `mergeGate`, `recordOf`, `afterPush`): never the full
// gate. The plugin calls this and nothing else.
import { Array as Arr, Cause, Clock, Context, Data, DateTime, Effect, Layer, Match, Option, Predicate, Result, Scope, Semaphore } from "effect"
import { findRift, isPath, resolvePath } from "./find.ts"
import { focusLine, shareOf, type Covered, type Receipt, type Standing } from "./receipt.ts"
import { CHECK_EVERY, baseOf, forcedLine, headOf, loadedLine, loadWord, observe, overloaded, owe, pay, pays, phase, ran, unitsOf, type Debts, type Trigger } from "./owed.ts"
import {
  ACCEPT,
  GateMissing,
  INTEGRATION,
  LAND,
  LandRefused,
  LandStopped,
  POST_LAND,
  checkAcceptedText,
  checkedText,
  digest,
  exitWords,
  explainLand,
  landedText,
  postLandedText,
  ACCEPT_APART,
  acceptFailedText,
  RECEIPT_CLI,
  receiptLandedText,
  receiptLines,
  type LandConfig,
  type Landed,
  type Outcome,
  type Ran,
  type Unit,
} from "./land.ts"
import {
  BranchMissing,
  NoSuchRift,
  RepositoryMissing,
  RiftsMissing,
  TargetsTwice,
  TargetMissing,
  baseName,
  created,
  explainInput,
  listed,
  notOnWorkbox,
  ranOnWorkbox,
  removed,
  workspaceName,
  type InputRefused,
  type RiftInput,
} from "./rift.ts"
import type { AttemptAsk } from "./rpc.ts"
import type { Attempt, Fallen, RunUnit } from "./rpc.ts"
import { falloutOf, lawsOf, type LineRun, ranLines, type RunLine, stepLine } from "./run.ts"
import { Landing, MAIN_MOVED, Notices, PostLandClaim, PostLandDebts, Rifts, SessionDirectories, Workbox, type NotOnWorkbox, RiftFailed, type SessionUnreadable, type WorkboxCommand } from "./service.ts"
import { explainRefusal, removal, StepRunning, type RemoveRefused, type Workspace } from "./workspace.ts"

export { resolvePath }

/** One answer: the text the model reads and what the transcript keeps. */
export interface Answer {
  readonly text: string
  readonly metadata: {
    readonly action: RiftInput["action"]
    readonly source?: string
    readonly path?: string
    readonly branch?: string
    readonly rifts?: ReadonlyArray<string>
    /** A pushed land's: the commit it pushed to the default branch. */
    readonly pushed?: string
    /** A pushed land's: each workspace it landed, with the head the batch merged of it. */
    readonly landed?: ReadonlyArray<{ readonly path: string; readonly head: string }>
  }
}

export type Failure = InputRefused | RemoveRefused | RiftFailed | SessionUnreadable | GateMissing | LandRefused | LandStopped | NotOnWorkbox

export class RiftTool extends Context.Service<
  RiftTool,
  {
    /**
     * Acts on one call of the tool from `sessionID`. A create's `at` (the rift mod's RPC alone; the tool's input has
     * no such field) detaches the new Rift at that commit (`CreateRequest.at`).
     */
    readonly run: (sessionID: string, input: RiftInput, at?: Option.Option<string>) => Effect.Effect<Answer, Failure>
    /** One attempt of a merge queue's run (run.ts), for the rift mod's RPC alone. LandRefused: the integration workspace is busy. */
    readonly attempt: (ask: AttemptAsk) => Effect.Effect<Attempt, Failure>
  }
>()("dotfiles-opencode/rift/RiftTool") {}

/** The outcomes in the order of `units`, the order the land named them. */
const inOrder = (units: ReadonlyArray<Unit>, outcomes: ReadonlyArray<Outcome>): ReadonlyArray<Outcome> =>
  units.flatMap((unit) => outcomes.filter((outcome) => outcome.unit.path === unit.path))

const branchList = (units: ReadonlyArray<Unit>): string => units.map((unit) => unit.branch).join(", ")

/** How a batch's checks went before its push: the full gate's run (`rift.gate`), or the Rifts' receipts and the merge check, when it ran. */
type Gated = Data.TaggedEnum<{
  Gate: { readonly ran: Ran }
  Receipts: { readonly covered: ReadonlyArray<Covered>; readonly merge: Option.Option<{ readonly ran: Ran; readonly receipt: Receipt }> }
}>
const Gated = Data.taggedEnum<Gated>()

/** Why a land ran a Rift's focused gate, by how its newest receipt stood. */
const BY: Readonly<Record<Standing["_tag"], Covered["by"]>> = { Current: "held", Missing: "missing", Moved: "moved", Red: "red" }

/** A red check's exit, time, log and the lines of its output worth reading. */
const ranDetail = (ran: Ran): string => `${exitWords(ran)} in ${ran.seconds}s; log: ${ran.log}\n${digest(ran.output)}`

/** The merge check's run, when the land ran one. */
const mergedRan = (gated: Gated): Option.Option<Ran> =>
  Gated.$match(gated, { Gate: () => Option.none(), Receipts: ({ merge }) => Option.map(merge, (done) => done.ran) })

/** A checked land's gate when the merge fast-forwarded to one Rift's checked head: its receipt stands for it. */
const COVERED_RAN: Ran = { code: 0, seconds: 0, log: "(its receipt)", output: "" }

/** How a Rift without a current receipt stood, as the refusal names it. */
const WHY: Readonly<Record<Standing["_tag"], string>> = {
  Current: "it holds a current receipt",
  Missing: "it holds no receipt",
  Moved: "its head or tracked files moved since its receipt",
  Red: "its receipt is red",
}

/** Why a land by receipts cannot cover a Rift with no focused gate to run. */
const uncoveredDetail = (now: Standing): string =>
  `${WHY[now._tag]}, and the repository names no focused gate (rift.focus) for the land to run; the full gate never runs for a workspace. Write the receipt of its round's proof at its head (${RECEIPT_CLI}), or set rift.focus.`

/** The first line of a reason, when there is one. */
const firstLine = (text: Option.Option<string>): string => Option.match(text, { onNone: () => "", onSome: (some) => some.split("\n")[0]! })

/** At most `limit` lines, indented, and how many more there are. */
const some = (lines: ReadonlyArray<string>, limit = 10): string =>
  [...lines.slice(0, limit).map((line) => `  ${line}`), ...(lines.length > limit ? [`  … and ${lines.length - limit} more`] : [])].join("\n")

/** The command line a workbox action runs, as the answer names it. */
const commandLine = (command: WorkboxCommand): string => {
  switch (command._tag) {
    case "init":
      return ["workrift init", command.repository, ...(command.path === undefined ? [] : [command.path])].join(" ")
    case "prune":
      return "workrift prune --dry-run"
    case "storage":
      return "workbox-rift-storage --check"
    default:
      return `workrift ${command._tag}`
  }
}

/** Whether `failure` is work's refusal of a name a workspace holds, live or removed (in the trash until a gc). */
/** The workspaces a land names, by path or name; a `{ path, unit }` entry is its path here: the unit is the orchestrate plugin's. */
const landTargets = (input: RiftInput): ReadonlyArray<string> => (input.workspaces ?? input.rifts ?? []).map((target) => (typeof target === "string" ? target : target.path))

const isNameTaken = (failure: RiftFailed): boolean => failure.message.startsWith("NameTaken")

/** The suffixes a name a removed workspace still holds is tried with, in order. */
const SUFFIXES = [2, 3, 4, 5, 6, 7, 8, 9]

/** Whether the workspace at `path` is the kept one named `name` (INTEGRATION, POST_LAND, ACCEPT), as named or under a suffix. */
const keptAs = (path: string, name: string): boolean => [name, ...SUFFIXES.map((n) => `${name}-${n}`)].includes(baseName(path))

/**
 * A workspace `make` makes under `name`, else under the first suffix (`<name>-2` …) work does not answer taken:
 * a removed workspace holds its name until a gc, and no gc runs while its trash may be wanted back. Answers the
 * name it went under and its path; any other failure, or every name taken, fails.
 */
const freshly = Effect.fn("RiftTool.freshly")(function* (name: string, make: (name: string) => Effect.Effect<string, RiftFailed>) {
  for (const each of [name, ...SUFFIXES.map((n) => `${name}-${n}`)]) {
    const made = yield* Effect.result(make(each))
    if (Result.isSuccess(made)) return { name: each, path: made.success }
    if (!isNameTaken(made.failure)) return yield* Effect.fail(made.failure)
  }
  return yield* new RiftFailed({ operation: "work new", message: `${name} and every suffix up to ${name}-${SUFFIXES.length + 1} are taken; pick another name` })
})

export const layer = Layer.effect(
  RiftTool,
  Effect.gen(function* () {
    const rifts = yield* Rifts
    const sessions = yield* SessionDirectories
    const landing = yield* Landing
    const notices = yield* Notices
    const workbox = yield* Workbox
    const debts = yield* PostLandDebts
    const claim = yield* PostLandClaim
    const scope = yield* Scope.Scope
    // One accept check at a time: each one fills the machine.
    const accepts = yield* Semaphore.make(1)
    /** Finding a kept Rift and marking it busy, and a removal from its check to its trashing, one at a time: neither sees the other half done. */
    const claims = yield* Semaphore.make(1)
    const claimed = claims.withPermits(1)
    // Each kept Rift at work (an integration Rift, a post-land Rift), with what it is doing.
    const busy = new Map<string, string>()

    /** The Rift `target` names among `source`'s: a path (absolute, or against `directory`), else a name. */
    const locate = Effect.fn("RiftTool.locate")(function* (directory: string, source: string, target: { readonly name?: string | undefined; readonly path?: string | undefined }) {
      if (target.path !== undefined) return resolvePath(directory, target.path)
      if (target.name === undefined) return yield* new TargetMissing()
      const name = target.name
      const paths = yield* rifts.list(source)
      const match = paths.find((path) => baseName(path) === name) ?? paths.find((path) => baseName(path) === workspaceName(name))
      if (match === undefined) return yield* new NoSuchRift({ name, source, rifts: [...paths] })
      return match
    })

    /**
     * Succeeds when `failure` is work's refusal of `name` while no live workspace of `source` holds it: a removed
     * one still does, in the trash until a gc. Fails with `failure` otherwise: a second workspace of one name is refused.
     */
    const heldByTrash = (source: string, name: string, failure: RiftFailed) =>
      Effect.filterOrFail(
        Effect.map(rifts.list(source), (paths) => isNameTaken(failure) && !paths.some((path) => baseName(path) === name)),
        Boolean,
        () => failure,
      )

    /** The Rift at `path` and every Rift below it, deepest last. */
    const subtree = (workspace: Workspace): Effect.Effect<ReadonlyArray<Workspace>, RiftFailed> =>
      Effect.forEach(workspace.children, (child) => rifts.inspect(child).pipe(Effect.flatMap(subtree)), { concurrency: 4 }).pipe(
        Effect.map((below) => [workspace, ...below.flat()]),
      )

    const create = Effect.fn("RiftTool.create")(function* (directory: string, source: string, input: RiftInput, at: Option.Option<string>) {
      const branch = input.branch ?? input.name
      if (branch === undefined || branch.trim() === "") return yield* new BranchMissing()
      const name = input.name ?? workspaceName(branch)
      const request = (each: string) => Option.match(at, { onNone: () => ({ source, from: directory, name: each, branch }), onSome: (commit) => ({ source, from: directory, name: each, branch, at: commit }) })
      const made = yield* rifts.create(request(name)).pipe(
        Effect.map((path) => ({ name, path })),
        Effect.catch((failure: RiftFailed) => Effect.andThen(heldByTrash(source, name, failure), freshly(name, (each) => rifts.create(request(each))))),
      )
      const path = made.path
      const workspace = yield* rifts.inspect(path)
      const renamed = [`The name ${name} is still held by a removed workspace (in the trash until a gc), so this one is ${made.name}.`].filter(() => made.name !== name)
      return {
        text: [created(workspace, source), ...renamed].join("\n"),
        metadata: { action: "create" as const, source, path, ...(workspace.branch === undefined ? {} : { branch: workspace.branch }) },
      }
    })

    const list = Effect.fn("RiftTool.list")(function* (source: string) {
      const workspaces: ReadonlyArray<Workspace> = yield* Effect.forEach(yield* rifts.list(source), rifts.inspect, { concurrency: 4 })
      return { text: listed(source, workspaces), metadata: { action: "list" as const, source } }
    })

    /** Succeeds unless a land's step runs in the Rift at `path` (the integration Rift, the post-land Rift). */
    const idle = (path: string) =>
      Effect.filterOrFail(Effect.sync(() => busy.get(path)), Predicate.isUndefined, (step) => new StepRunning({ path, step: String(step) }))

    const remove = Effect.fn("RiftTool.remove")(function* (directory: string, source: string, input: RiftInput) {
      const workspace = yield* rifts.inspect(yield* locate(directory, source, input))
      const withChildren = input.withChildren === true
      const request = { force: input.force === true, sessionDirectory: directory }
      if (withChildren) {
        // Each Rift that goes holds no unsaved work; the children are going too, so they keep none back.
        const all = yield* subtree(workspace)
        yield* Effect.forEach(all, (each) => Effect.andThen(idle(each.path), removal({ ...each, children: [] }, request)), { discard: true })
      } else yield* Effect.andThen(idle(workspace.path), removal(workspace, request))
      yield* rifts.remove(workspace.path, { withChildren })
      return {
        text: removed(workspace),
        metadata: { action: "remove" as const, source, path: workspace.path, ...(workspace.branch === undefined ? {} : { branch: workspace.branch }) },
      }
    })

    /** Trashes a landed Rift when nothing of its own would go with it; answers why it stays, if it does. Never fails. */
    const removeLanded = (path: string, source: string, directory: string): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        // Its branch is on origin now; a fetch lets it read so.
        yield* landing.sync(path)
        const workspace = yield* rifts.inspect(path)
        // A change also in the warm source (a private file it holds uncommitted) is found elsewhere.
        const uncommitted = yield* landing.ownChanges(path, source)
        const allowed = yield* Effect.result(removal({ ...workspace, uncommitted }, { force: false, sessionDirectory: directory }))
        if (allowed._tag === "Failure") return explainRefusal(allowed.failure)
        yield* rifts.remove(path)
        return undefined
      }).pipe(Effect.catch((failure: RiftFailed) => Effect.succeed(failureText(failure))))

    /**
     * A batch checked by receipts, not pushed: its accept check in its own Rift (ACCEPT), put at origin's newest default
     * branch, its receipt written for the verifier. The integration Rift is free meanwhile.
     */
    const acceptApart = (source: string, main: string, units: ReadonlyArray<Unit>, command: string, base: string) => {
      const checkIn = Effect.fn("RiftTool.acceptApart")(function* (path: string) {
        const started = yield* landing.start(path, main)
        yield* landing.install(path, started.previous)
        return (yield* landing.receipted(path, "accept", command, { RIFT_LAND_BASE: base })).ran
      })
      return claimed(Effect.tap(keptRift(source, ACCEPT), (path) => Effect.sync(() => busy.set(path, `the accept check of ${branchList(units)} runs there`)))).pipe(
        Effect.flatMap((path) => checkIn(path).pipe(Effect.ensuring(Effect.sync(() => busy.delete(path))))),
      )
    }

    /**
     * The batch's accept check, `checking` (in the integration Rift, or a land by receipts' own), then the wake
     * when it failed or did not run: a green one wakes no one (its log stays). Runs in the background.
     */
    const accept = (sessionID: string, units: ReadonlyArray<Unit>, checking: Effect.Effect<Ran, RiftFailed>) =>
      accepts
        .withPermits(1)(checking)
        .pipe(
          Effect.flatMap((ran) =>
            ran.code === 0 ? Effect.void : notices.wake(sessionID, { text: acceptFailedText(units, ran), description: `${LAND} · accept FAILED` }),
          ),
          Effect.catch((failure: RiftFailed) =>
            notices.wake(sessionID, {
              text: `${LAND}: the accept check for ${units.map((unit) => unit.branch).join(", ")} did not run: ${failureText(failure)}. The batch was not pushed; land again.`,
              description: `${LAND} · accept did not run`,
            }),
          ),
        )

    /** The wake of a post-land step that could not run. */
    const notRun = (units: ReadonlyArray<Unit>, failure: RiftFailed) => ({
      text: `${LAND}: the post-land step after ${branchList(units)} did not run: ${failureText(failure)}. The batch is already pushed; the next land runs it again.`,
      description: `${LAND} · post-land did not run`,
    })

    /** The source's owed post-land step, if any. */
    const owedOf = (source: string) => Effect.map(debts.read, (kept) => Option.fromNullishOr(kept.owed.find((owed) => owed.source === source)))
    /** Changes the owed steps, as one step against every other writer on the host. */
    const changeOwed = (change: (owed: Debts["owed"]) => Debts["owed"]) => debts.update((kept) => ({ ...kept, owed: change(kept.owed) }))

    /** This instance's readings, one at a time, so its own settle window moves in order. */
    const readOne = (yield* Semaphore.make(1)).withPermits(1)
    /** The start of this instance's unbroken run of load readings under the cores; the newest reading at or past them, by any reader on the host, is kept with the owed steps. */
    let calmSince = Option.none<number>()
    /**
     * One load reading, from any reader (a land's step, the minute check), into the one settle window
     * (`observe`, owed.ts): a reading at or past the cores restarts it, and is kept so a restart and every
     * other plugin instance on the host see it too.
     */
    const reading = readOne(
      Effect.gen(function* () {
        const load = yield* landing.hostLoad
        const now = yield* Clock.currentTimeMillis
        // A reading at or past the cores is kept for every reader on the host; a calm one changes nothing kept.
        let kept = yield* debts.read
        if (overloaded(load)) kept = yield* debts.update((before) => ({ ...before, loadedAt: Option.some(now) }))
        const readings = observe({ calmSince, loadedAt: kept.loadedAt }, load, now)
        calmSince = readings.calmSince
        return { load, readings, now }
      }),
    )

    /**
     * The source's owed post-land step, if one is still owed, in its post-land Rift (POST_LAND), put at
     * origin's newest `main` first, then the wake with its report. It runs under the host's post-land claim
     * (PostLandClaim), never the integration Rift: the next land goes on while it runs, and two post-land
     * steps never overlap, from any plugin instance on the host. A land waits for the claim; the minute check
     * (`holdIfFree`) leaves it to whoever holds it. It reads the owed step once it holds the claim, so a
     * claimer that waited behind another's run finds nothing left to run, and every Git step in the
     * post-land Rift runs under it. Its phase (`phase`, owed.ts) is its RIFT_POST_LAND_LOAD: on a host loaded
     * past its cores a land runs it `loaded`, and so does the minute check every LOADED_EVERY; a loaded run
     * does what a loaded host allows and leaves it owed. Any other run pays it, unless a newer land owes one
     * meanwhile. A run that exits 0 with an empty report (or none) wakes no one.
     */
    const runOwed = (source: string, trigger: Trigger) => {
      const step = Effect.gen(function* () {
        const found = yield* owedOf(source)
        if (Option.isNone(found)) return
        const owed = found.value
        const { load, readings, now } = yield* reading
        const decided = phase(owed, readings, now, trigger)
        if (decided === "wait") return
        const result = yield* Effect.result(
          Effect.gen(function* () {
            const path = yield* claimed(Effect.tap(keptRift(source, POST_LAND), (kept) => Effect.sync(() => busy.set(kept, `the post-land step of ${branchList(unitsOf(owed))} runs there`))))
            return yield* Effect.gen(function* () {
              const started = yield* landing.start(path, owed.main)
              yield* landing.install(path, started.previous)
              return yield* landing.postLand(path, owed.command, { RIFT_LAND_BASE: baseOf(owed), RIFT_LAND_HEAD: headOf(owed), RIFT_POST_LAND_LOAD: loadWord(decided) })
            }).pipe(Effect.ensuring(Effect.sync(() => busy.delete(path))))
          }),
        )
        // Paid once it ran, red or not: a failed run would fail the same at the next check. A loaded run only
        // records when it ended, from which the minute check counts to its next loaded run.
        const ended = yield* Clock.currentTimeMillis
        yield* changeOwed((all) => Option.match(Option.liftPredicate(decided, pays), { onNone: () => ran(all, source, ended), onSome: () => pay(all, source, headOf(owed)) }))
        if (result._tag === "Failure") return yield* notices.wake(owed.sessionID, notRun(unitsOf(owed), result.failure))
        const done = result.success
        // A green step wakes no one unless its report has something to say: the step writes one only when work needs doing.
        const said = Option.exists(Option.fromUndefinedOr(done.report), (report) => report.trim() !== "")
        if (done.code === 0 && !said) return
        const lines = [postLandedText(unitsOf(owed), done)]
        if (decided === "forced") lines.unshift(forcedLine(owed, load, readings, now))
        if (decided === "loaded") lines.unshift(loadedLine(owed, load, readings, now))
        const how = { run: "", forced: "", loaded: " (loaded)" }[decided]
        yield* notices.wake(owed.sessionID, { text: lines.join("\n"), description: `${LAND} · post-land ${done.code === 0 ? "needs action" : "FAILED"}${how}` })
      })
      if (trigger === "land") return claim.hold(step)
      return Effect.asVoid(claim.holdIfFree(step))
    }

    /** Writes the batch's post-land step as the source's owed one (over the lands owed before it); a failed write wakes the session. */
    const owePostLand = (sessionID: string, source: string, main: string, units: ReadonlyArray<Unit>, command: string, base: string, head: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => changeOwed((all) => owe(all, { source, main, command, sessionID, land: { base, head, units, at: now } }))).pipe(
        Effect.asVoid,
        Effect.catch((failure: RiftFailed) => notices.wake(sessionID, notRun(units, failure))),
      )

    /**
     * One periodic check: read the load while a step is
     * owed, and run each owed step once the readings settled, or loaded once LOADED_EVERY has passed since its
     * last run; never while another run holds the claim.
     */
    const check = Effect.gen(function* () {
      const all = (yield* debts.read).owed
      if (all.length === 0) return
      const { readings, now } = yield* reading
      const due = all.filter((owed) => phase(owed, readings, now, "settled") !== "wait")
      yield* Effect.forEach(due, (owed) => runOwed(owed.source, "settled"), { discard: true })
    }).pipe(Effect.catch((failure) => Effect.logWarning("work: the post-land check failed", failure)))
    /** Each distinct cause a turn of the check ended on, said once. */
    const said = new Set<string>()
    /**
     * A turn that ended on any cause but an interruption (a defect too: a typed failure is caught above) is
     * logged, once per distinct cause, and the next turn runs: no cause ends the check for the server's life.
     */
    const survive = (cause: Cause.Cause<unknown>) =>
      Effect.gen(function* () {
        if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
        const words = Cause.pretty(cause)
        if (said.has(words)) return
        said.add(words)
        yield* Effect.logError("work: a minute check's turn died; the next one runs", cause)
      })
    yield* Effect.forkIn(Effect.forever(Effect.andThen(Effect.sleep(CHECK_EVERY), Effect.catchCause(check, survive))), scope)

    /** Each Rift green, its own branch pushed when `pushBranches` is set; a refused push is named, never fatal. */
    const greens = (merged: ReadonlyArray<Unit>, pushBranches: boolean): Effect.Effect<ReadonlyArray<Outcome>> =>
      Effect.forEach(merged, (unit) =>
        pushBranches
          ? landing.pushBranch(unit).pipe(
              Effect.map((pushed): Outcome => ({ unit, verdict: "green", note: `branch pushed: ${pushed}` })),
              Effect.catch((failure: RiftFailed) => Effect.succeed<Outcome>({ unit, verdict: "green", note: `branch not pushed: ${failureText(failure)}` })),
            )
          : Effect.succeed<Outcome>({ unit, verdict: "green" }),
      )

    /** A checked batch's accept check in the integration Rift, then the wake with each Rift's result. Runs in the background. */
    const acceptChecked = (
      sessionID: string,
      integration: string,
      merged: ReadonlyArray<Unit>,
      reds: ReadonlyArray<Outcome>,
      units: ReadonlyArray<Unit>,
      command: string,
      base: string,
      config: LandConfig,
    ) =>
      accepts
        .withPermits(1)(landing.check(integration, "accept", command, { RIFT_LAND_BASE: base }))
        .pipe(
          Effect.flatMap((ran) =>
            (ran.code === 0 ? greens(merged, config.pushBranches) : Effect.succeed(merged.map((unit): Outcome => ({ unit, verdict: "red", note: "the accept check failed" })))).pipe(
              Effect.flatMap((outcomes) =>
                notices.wake(sessionID, {
                  text: checkAcceptedText(config.main, merged, ran, inOrder(units, [...outcomes, ...reds])),
                  // A checked land's green result still wakes: its workspaces were pending, and their PRs wait on it.
                  description: `${LAND} · accept ${ran.code === 0 ? "passed, not pushed" : "FAILED"}`,
                }),
              ),
            ),
          ),
          Effect.catch((failure: RiftFailed) =>
            notices.wake(sessionID, {
              text: `${LAND}: the accept check for ${branchList(merged)} did not run: ${failureText(failure)}. ${config.main} was not pushed; land again.`,
              description: `${LAND} · accept did not run`,
            }),
          ),
        )

    /** The Rift at `path` as a unit of the batch, or why it cannot be one. */
    const unitOf = Effect.fn("RiftTool.unitOf")(function* (path: string, source: string) {
      const workspace = yield* rifts.inspect(path)
      if (workspace.source) return yield* new LandRefused({ path, reason: "is a base; land a workspace made from one." })
      if (keptAs(path, INTEGRATION)) return yield* new LandRefused({ path, reason: "is the integration workspace land merges in; land the workspaces it merged." })
      if (keptAs(path, POST_LAND)) return yield* new LandRefused({ path, reason: "is the workspace the post-land step runs in; it holds no work to land." })
      if (keptAs(path, ACCEPT)) return yield* new LandRefused({ path, reason: "is the workspace a land's accept check runs in; it holds no work to land." })
      if (!workspace.git || workspace.branch === undefined) return yield* new LandRefused({ path, reason: "is not on a Git branch." })
      const own = yield* landing.ownChanges(path, source)
      if (own.length > 0) return yield* new LandRefused({ path, reason: `holds uncommitted changes; commit them first:\n${some(own)}` })
      // Its head as found: what the batch merges of it, which a pushed land's answer names (`Answer.metadata.landed`).
      return { unit: { path, branch: workspace.branch } satisfies Unit, head: workspace.head }
    })

    /**
     * The source's Rift named `name` on its own branch (INTEGRATION, POST_LAND, ACCEPT), made on first use and
     * kept; one a removed workspace's name still holds is made under the first free suffix (`keptAs`).
     */
    const keptRift = (source: string, name: string) =>
      rifts.list(source).pipe(
        Effect.flatMap((paths) =>
          Option.match(Option.fromUndefinedOr(paths.find((path) => baseName(path) === name) ?? paths.find((path) => keptAs(path, name))), {
            onNone: () => Effect.map(freshly(name, (each) => rifts.create({ source, from: source, name: each, branch: each })), (made) => made.path),
            onSome: Effect.succeed,
          }),
        ),
      )

    /**
     * One Rift's cover in a land by receipts, before any merge: its current round receipt, else its focused
     * gate (`rift.focus`) run in the Rift now, its receipt kept there. Red, or no focused gate to run (the
     * full gate never runs for it), fails.
     */
    const coverOne = Effect.fn("RiftTool.coverOne")(function* (unit: Unit, config: LandConfig, threads: number) {
      const now = yield* landing.standing(unit.path)
      if (now._tag === "Current") return { branch: unit.branch, path: unit.path, receipt: now.receipt, by: "held" } satisfies Covered
      const focus = config.focus
      if (Option.isNone(focus)) return yield* new LandStopped({ path: unit.path, step: "focus", detail: uncoveredDetail(now) })
      const done = yield* landing.receipted(unit.path, "round", focusLine(focus.value, yield* landing.changed(unit.path, config.main), threads), {})
      if (done.ran.code !== 0) return yield* new LandStopped({ path: unit.path, step: "focus", detail: ranDetail(done.ran) })
      return { branch: unit.branch, path: unit.path, receipt: done.receipt, by: BY[now._tag] } satisfies Covered
    })

    /** Each Rift's cover in a land by receipts, in order, one at a time: the receipt it lands on, or why it has none. */
    const cover = (units: ReadonlyArray<Unit>, config: LandConfig) =>
      Effect.flatMap(landing.hostLoad, (load) =>
        Effect.forEach(units, (unit) =>
          coverOne(unit, config, shareOf(load.cores)).pipe(
            Effect.catchTag("RiftFailed", (failure) => Effect.fail(new LandStopped({ path: unit.path, step: "focus", detail: failure.message }))),
            Effect.result,
          ),
        ),
      )

    /** The full gate's run on the batch, as the land by `rift.gate` takes it: none merged or red stops the land. */
    const fullGate = Effect.fn("RiftTool.fullGate")(function* (integration: string, ran: Option.Option<Ran>) {
      if (Option.isNone(ran)) return yield* new LandStopped({ path: integration, step: "gate", detail: "no workspace merged" })
      const gate = ran.value
      if (gate.code !== 0) return yield* new LandStopped({ path: integration, step: "gate", detail: ranDetail(gate) })
      return Gated.Gate({ ran: gate })
    })

    /**
     * A land by receipts' one check of its own: the merged tree's `rift.mergeCheck`, unless the land
     * fast-forwarded to one Rift's own checked head, whose receipt covers the tree that lands.
     */
    const mergeGate = Effect.fn("RiftTool.mergeGate")(function* (integration: string, covered: ReadonlyArray<Covered>, command: string, base: string) {
      const head = yield* landing.headOf(integration)
      if (covered.length === 1 && covered.every((each) => each.receipt.head === head)) return Gated.Receipts({ covered, merge: Option.none() })
      const done = yield* landing.receipted(integration, "merge", command, { RIFT_LAND_BASE: base })
      return Gated.Receipts({ covered, merge: Option.some(done) })
    })

    /** A pushed land's merge check: red stops the push. */
    const pushedMergeGate = (integration: string, covered: ReadonlyArray<Covered>, command: string, base: string) =>
      mergeGate(integration, covered, command, base).pipe(
        Effect.catchTag("RiftFailed", (failure) => Effect.fail(new LandStopped({ path: integration, step: "merge-check", detail: failure.message }))),
        Effect.filterOrFail(
          (gated) => !Option.exists(mergedRan(gated), (ran) => ran.code !== 0),
          (gated) => new LandStopped({ path: integration, step: "merge-check", detail: Option.match(mergedRan(gated), { onNone: () => "", onSome: ranDetail }) }),
        ),
      )

    /** The land's record (what it took and ran) under the pushed head, for the next batch's verifier; a failed write is named, never fatal. */
    const recordOf = Effect.fn("RiftTool.recordOf")(
      function* (integration: string, base: string, gated: Gated) {
        if (gated._tag === "Gate") return ""
        const head = yield* landing.headOf(integration)
        const at = DateTime.formatIso(yield* DateTime.now)
        return yield* landing.record({ head, base, units: gated.covered, merge: Option.map(gated.merge, (done) => done.receipt), at })
      },
      (effect) => Effect.catch(effect, (failure: RiftFailed) => Effect.succeed(`not written (${failureText(failure)})`)),
    )

    /**
     * After the push: the repository's own post-land step is owed, so a restart from here on does not lose it, then run
     * in the background. It verifies nothing the push rests on: every check ran before it.
     */
    const afterPush = Effect.fn("RiftTool.afterPush")(function* (sessionID: string, source: string, units: ReadonlyArray<Unit>, config: LandConfig, base: string, head: string) {
      const postLand = Option.fromUndefinedOr(config.postLand)
      if (Option.isNone(postLand)) return
      yield* owePostLand(sessionID, source, config.main, units, postLand.value, base, head)
      yield* Effect.forkIn(runOwed(source, "land").pipe(Effect.catch((failure: RiftFailed) => notices.wake(sessionID, notRun(units, failure)))), scope)
    })

    /** One red accept check of a candidate not pushed yet stops the land. */
    const acceptGate = Effect.fn("RiftTool.acceptGate")(function* (integration: string, command: string, base: string) {
      const ran = yield* landing.check(integration, "accept", command, { RIFT_LAND_BASE: base })
      if (ran.code !== 0) return yield* new LandStopped({ path: integration, step: "accept", detail: ranDetail(ran) })
    })

    const land = Effect.fn("RiftTool.land")(function* (sessionID: string, directory: string, source: string, input: RiftInput) {
      if (Predicate.isNotUndefined(input.workspaces) && Predicate.isNotUndefined(input.rifts)) return yield* new TargetsTwice()
      const targets = landTargets(input)
      if (targets.length === 0) return yield* new RiftsMissing()
      // Every Rift is found and checked before any is touched.
      const paths = yield* Effect.forEach(targets, (target) => findRift(directory, source, target).pipe(Effect.provideService(Rifts, rifts)))
      // A workspace of another base would merge into this base's integration workspace: unrelated histories.
      for (const path of paths) {
        const base = yield* rifts.source(path)
        if (base !== source) return yield* new LandRefused({ path, reason: `is a workspace of ${base}, not of ${source}; land each base's workspaces in a call of their own.` })
      }
      const found = yield* Effect.forEach(paths, (path) => unitOf(path, source))
      const units = found.map((each) => each.unit)
      const config = yield* landing.config(source)
      const gateCommand = config.gate
      if (gateCommand === undefined) return yield* new GateMissing({ source })
      // A land by receipts (`rift.mergeCheck`): the Rifts' receipts and one merge check, never the full gate.
      const byReceipts = config.mergeCheck

      // One batch at a time in an integration Rift, its accept check included.
      const integration = yield* claimed(
        Effect.gen(function* () {
          const path = yield* keptRift(source, INTEGRATION).pipe(Effect.mapError((failure) => new LandStopped({ path: source, step: "start", detail: failure.message })))
          if (busy.has(path)) return yield* new LandRefused({ path, reason: `is busy: ${busy.get(path)}. Land again after its wake.` })
          busy.set(path, "a batch is landing")
          return path
        }),
      )
      let accepting = false
      return yield* Effect.gen(function* () {
        const stopped = (step: LandStopped["step"], detail: string, path = integration) => new LandStopped({ path, step, detail })
        const coverage = yield* Option.match(byReceipts, { onNone: () => Effect.succeed([]), onSome: () => cover(units, config) })
        // A pushed land stops at a Rift it cannot cover; a checked one reds that Rift alone and merges it not.
        const failed = coverage.flatMap((each) => Result.match(each, { onSuccess: () => [], onFailure: (failure) => [failure] }))
        if (config.push && Arr.isReadonlyArrayNonEmpty(failed)) return yield* failed[0]
        const uncovered = new Map(failed.map((failure) => [failure.path, failure.detail]))
        const covered = coverage.flatMap((each) => Result.match(each, { onSuccess: (one) => [one], onFailure: () => [] }))
        const started = yield* landing.start(integration, config.main).pipe(Effect.mapError((failure) => stopped("start", failure.message)))
        const locks: Array<string> = []
        // A batch that is not pushed checks the Rifts that merge; a conflict reds only its own Rift.
        const conflicts = new Map<string, ReadonlyArray<string>>()
        for (const unit of units.filter((each) => !uncovered.has(each.path))) {
          const merged = yield* landing.merge(integration, unit, config).pipe(Effect.mapError((failure) => stopped("merge", failure.message, unit.path)))
          if (merged._tag === "Conflict") {
            if (config.push) return yield* stopped("conflict", some(merged.files, 50), unit.path)
            conflicts.set(unit.path, merged.files)
            continue
          }
          locks.push(...merged.regenerated)
        }
        const merged = units.filter((unit) => !conflicts.has(unit.path) && !uncovered.has(unit.path))
        locks.push(...(yield* landing.install(integration, started.previous).pipe(Effect.mapError((failure) => stopped("install", failure.message)))))
        // A clean merge can still leave a generated file stale (its sources changed in another Rift): write them again every batch.
        if (config.regenerate !== undefined && merged.length > 0)
          locks.push(...(yield* landing.regenerate(integration, config).pipe(Effect.mapError((failure) => stopped("regenerate", failure.message)))))
        const gate = merged.length === 0 || Option.isSome(byReceipts) ? undefined : yield* landing.check(integration, "gate", gateCommand, {})

        if (!config.push) {
          const conflicted = (unit: Unit): Outcome => ({ unit, verdict: "red", note: `conflicts with the batch: ${conflicts.get(unit.path)!.join(", ")}` })
          const unreceipted = (unit: Unit): Outcome => ({ unit, verdict: "red", note: `no current receipt: ${firstLine(Option.fromUndefinedOr(uncovered.get(unit.path)))}` })
          const answer = (outcomes: ReadonlyArray<Outcome>, ran = gate, extra: ReadonlyArray<string> = []) => ({
            text: [
              checkedText({
                units,
                main: config.main,
                base: started.base,
                integration,
                gate: ran,
                locks: [...new Set(locks)],
                outcomes: inOrder(units, [...outcomes, ...units.filter((unit) => conflicts.has(unit.path)).map(conflicted), ...units.filter((unit) => uncovered.has(unit.path)).map(unreceipted)]),
                accepting,
                pushBranches: config.pushBranches,
              }),
              ...extra,
            ].join("\n"),
            metadata: { action: "land" as const, source, path: integration, rifts: paths },
          })
          if (Option.isSome(byReceipts) && Arr.isReadonlyArrayNonEmpty(merged)) {
            // By receipts: the merge check is the batch's gate; the accept check runs apart, a receipt for the next verifier that holds no Rift.
            const command = byReceipts.value
            const by = yield* mergeGate(integration, covered, command, started.base).pipe(Effect.mapError((failure) => stopped("merge-check", failure.message)))
            const ran = Option.getOrElse(mergedRan(by), () => COVERED_RAN)
            const lines = receiptLines(covered, mergedRan(by), yield* recordOf(integration, started.base, by))
            if (ran.code !== 0) return answer(merged.map((unit) => ({ unit, verdict: "red" as const, note: "the merge check failed" })), ran, lines)
            const apart = Option.map(Option.fromUndefinedOr(config.accept), (accepted) =>
              accept(sessionID, merged, acceptApart(source, config.main, merged, accepted, started.base)),
            )
            yield* Effect.forkIn(Option.getOrElse(apart, () => Effect.void), scope)
            return answer(yield* greens(merged, config.pushBranches), ran, [...lines, ...Option.toArray(Option.map(apart, () => ACCEPT_APART))])
          }
          if (gate === undefined) return answer([])
          if (gate.code !== 0) return answer(merged.map((unit) => ({ unit, verdict: "red" as const, note: "the batch gate failed" })))
          if (config.accept === undefined) return answer(yield* greens(merged, config.pushBranches))
          busy.set(integration, `the accept check of ${branchList(merged)} runs there`)
          accepting = true
          const reds = units.filter((unit) => conflicts.has(unit.path)).map(conflicted)
          yield* Effect.forkIn(
            acceptChecked(sessionID, integration, merged, reds, units, config.accept, started.base, config).pipe(Effect.ensuring(Effect.sync(() => busy.delete(integration)))),
            scope,
          )
          return answer(merged.map((unit) => ({ unit, verdict: "pending" as const, note: "the accept check runs" })))
        }

        const gated = yield* Option.match(byReceipts, {
          onNone: () => fullGate(integration, Option.fromUndefinedOr(gate)),
          onSome: (command) => pushedMergeGate(integration, covered, command, started.base),
        })
        // Every check runs before main moves: nothing verifies after the push.
        yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(config.accept)), (command) =>
          acceptGate(integration, command, started.base).pipe(Effect.catchTag("RiftFailed", (failure) => Effect.fail(stopped("accept", failure.message)))),
        )
        const pushed = yield* landing.push(integration, config.main).pipe(Effect.mapError((failure) => stopped("push", failure.message)))
        // Owed at once: a restart from here on (the record, the trashing) does not lose the post-land step.
        yield* afterPush(sessionID, source, units, config, started.base, pushed.split(" ")[0] ?? "")
        const record = yield* recordOf(integration, started.base, gated)

        const kept: Array<{ path: string; why: string }> = []
        for (const unit of units) {
          const why = yield* removeLanded(unit.path, source, directory)
          if (why !== undefined) kept.push({ path: unit.path, why })
        }
        const landed = { units, main: config.main, base: started.base, pushed, locks: [...new Set(locks)], kept }
        const accepted = Predicate.isNotUndefined(config.accept)
        const postLands = Predicate.isNotUndefined(config.postLand)
        return {
          text: Gated.$match(gated, {
            Gate: ({ ran }) => landedText({ ...landed, gate: ran } satisfies Landed, accepted, postLands),
            Receipts: (by) => receiptLandedText({ ...landed, covered: by.covered, merge: Option.map(by.merge, (done) => done.ran), record }, accepted, postLands),
          }),
          // A pushed land names what it pushed and each workspace's head it merged, for a reader that records lands (the
          // orchestrate plugin's commitments); a land that did not push names neither.
          metadata: { action: "land" as const, source, path: integration, rifts: paths, pushed: pushed.split(" ")[0] ?? "", landed: found.map((each) => ({ path: each.unit.path, head: each.head })) },
        }
      }).pipe(Effect.ensuring(Effect.sync(() => (accepting ? undefined : busy.delete(integration)))))
    })

    /** A unit of a run as the batch merges it, or why it cannot be merged. */
    const lanedUnit = (each: RunUnit, source: string) =>
      unitOf(each.path, source).pipe(
        Effect.map(({ unit }) => ({ ...unit, unit: each.unit, head: each.head })),
        Effect.catch((failure) => Effect.fail<Fallen>({ unit: each.unit, line: "workspace", detail: explain(failure) })),
      )

    /** One unit merged onto the candidate, or why it falls out: the files it conflicts in, or what Git said. */
    const merging = (integration: string, unit: Unit & { readonly unit: string }, config: LandConfig) =>
      landing.merge(integration, unit, config).pipe(
        Effect.catch((failure: RiftFailed) => Effect.fail<Fallen>({ unit: unit.unit, line: "merge", detail: failureText(failure) })),
        Effect.flatMap((merged) =>
          Match.value(merged).pipe(
            Match.tag("Conflict", ({ files }) => Effect.fail<Fallen>({ unit: unit.unit, line: "conflict", detail: files.join(", ") })),
            Match.orElse(() => Effect.void),
          ),
        ),
      )

    /** `units` as one candidate on main, before its lines: installed and regenerated; a step that fails is a red line. */
    const candidateReady = (integration: string, previous: string, config: LandConfig): Effect.Effect<Option.Option<RunLine>> =>
      Effect.gen(function* () {
        yield* landing.install(integration, previous).pipe(Effect.mapError((failure) => stepLine("install", failure.message)))
        yield* landing.regenerate(integration, config).pipe(Effect.mapError((failure) => stepLine("regenerate", failure.message)))
      }).pipe(Effect.as(Option.none<RunLine>()), Effect.catch((line) => Effect.succeed(Option.some(line))))

    /** Every line of the candidate: the repository's check with the units' laws, then its accept check when those are green. */
    const candidateLines = Effect.fn("RiftTool.candidateLines")(function* (integration: string, config: LandConfig, gate: string, base: string, laws: LineRun["laws"]) {
      const asked = Option.match(config.mergeCheck, {
        onNone: (): LineRun => ({ kind: "gate", command: gate, base, laws }),
        onSome: (command): LineRun => ({ kind: "merge", command, base, laws }),
      })
      const { lines, merge } = yield* landing.lines(integration, asked)
      const accept = Arr.filter(Option.toArray(Option.fromUndefinedOr(config.accept)), () => lines.every((line) => line.exit === 0))
      const accepted = yield* Effect.forEach(accept, (command) =>
        Effect.map(landing.check(integration, "accept", command, { RIFT_LAND_BASE: base }), (ran): RunLine => ({ name: "accept", exit: ran.code, seconds: ran.seconds, units: [], paths: [], log: ran.log })),
      )
      return { lines: [...lines, ...accepted], merge }
    })

    /**
     * One attempt of a run (run.ts): the units main lacks merged at their handed-back heads onto main as it is now, every
     * line once on that candidate, then main moved to that same commit. A unit that does not merge, or that a red line
     * blames, ends the attempt as its fallout, with nothing pushed: the caller asks again with the rest.
     */
    const attempt = Effect.fn("RiftTool.attempt")(function* (ask: AttemptAsk) {
      const source = yield* rifts.source(ask.source)
      const config = yield* landing.config(source)
      const gate = yield* Effect.fromOption(Option.fromUndefinedOr(config.gate)).pipe(Effect.mapError(() => new GateMissing({ source })))
      const directory = yield* sessions.directoryOf(ask.sessionID).pipe(Effect.orElseSucceed(() => source))
      const integration = yield* claimed(
        Effect.gen(function* () {
          const path = yield* keptRift(source, [INTEGRATION, ...Arr.filter([ask.batch], () => ask.apart === true)].join("-"))
          const by = Option.fromUndefinedOr(busy.get(path))
          if (Option.isSome(by)) return yield* new LandRefused({ path, reason: `is busy: ${by.value}.` })
          busy.set(path, `the run of ${ask.batch}`)
          return path
        }),
      )
      return yield* Effect.gen(function* () {
        const started = yield* landing.start(integration, config.main)
        const none: Attempt = { base: started.base, head: started.base, text: "", landed: [], fallen: [], moved: false, lines: [] }
        const back = (fallen: ReadonlyArray<Fallen>, lines: ReadonlyArray<RunLine> = [], head = started.base): Attempt => ({ ...none, head, fallen, lines: ranLines(lines), text: "nothing was pushed" })
        const landedOf = (units: ReadonlyArray<RunUnit>) => units.map(({ unit, path, head }) => ({ unit, path, head }))
        const [holding, waiting] = Arr.partition(
          yield* Effect.forEach(ask.units, (unit) => Effect.map(landing.holds(integration, unit.head), (held) => ({ unit, held }))),
          (each) => Result.fromOption(Option.liftPredicate(each.unit, () => each.held), () => each.unit),
        )
        // A run that stopped after its push left only its record to write: what main holds is not run again.
        if (Arr.isReadonlyArrayNonEmpty(holding)) return { ...none, landed: landedOf(holding), pushed: started.base, text: `${config.main} holds it already` } satisfies Attempt
        const [units, gone] = Arr.partition(yield* Effect.forEach(waiting, (each) => Effect.result(lanedUnit(each, source))), (each) => each)
        if (Arr.isReadonlyArrayNonEmpty(gone)) return back(gone)
        for (const unit of units) {
          const merged = yield* Effect.result(merging(integration, unit, config))
          // Later units may merge with the rest once this one is out, so the next attempt says so.
          if (Result.isFailure(merged)) return back([merged.failure])
        }
        const changed = yield* Effect.forEach(units, (each) => Effect.map(landing.changed(each.path, config.main), (files) => ({ unit: each.unit, path: each.path, files })))
        const unready = yield* candidateReady(integration, started.previous, config)
        const head = yield* landing.headOf(integration)
        if (Option.isSome(unready)) return back(falloutOf(changed, [unready.value]), [unready.value], head)
        const { lines, merge } = yield* candidateLines(integration, config, gate, started.base, lawsOf(ask.units))
        if (lines.some((line) => line.exit !== 0)) return back(falloutOf(changed, lines), lines, head)
        // Main moves to the very commit the lines were green on: a check that committed is a red line of its own.
        const after = yield* landing.headOf(integration)
        if (after !== head) return back(falloutOf(changed, [stepLine("tested head", `a line moved it to ${after}`)]), [...lines, stepLine("tested head", `a line moved it to ${after}`)], head)
        if (!config.push) {
          const outcomes = yield* greens(units, config.pushBranches)
          return { ...none, head, lines: ranLines(lines), landed: landedOf(ask.units), text: outcomes.map((each) => `${each.unit.branch}: ${Option.getOrElse(Option.fromUndefinedOr(each.note), () => "green")}`).join("; ") } satisfies Attempt
        }
        const pushed = yield* landing.push(integration, config.main).pipe(Effect.map(Result.succeed), Effect.catch((failure) => Effect.succeed(Result.fail(failure))))
        if (Result.isFailure(pushed)) {
          if (pushed.failure.operation === MAIN_MOVED) return { ...none, head, moved: true, text: pushed.failure.message } satisfies Attempt
          const line = stepLine("push", failureText(pushed.failure))
          return back(falloutOf(changed, [line]), [...lines, line], head)
        }
        const sha = pushed.success.split(" ")[0] ?? ""
        yield* afterPush(ask.sessionID, source, units, config, started.base, sha)
        const at = DateTime.formatIso(yield* DateTime.now)
        yield* landing.record({ head, base: started.base, units: [], merge, at }).pipe(Effect.catch((failure: RiftFailed) => Effect.logWarning("work: the run's land record was not written", failure)))
        const kept = yield* Effect.forEach(units, (unit) => Effect.map(removeLanded(unit.path, source, directory), (why) => Option.map(Option.fromUndefinedOr(why), (words) => `Kept ${unit.path}: ${words}`)))
        return { ...none, head, lines: ranLines(lines), pushed: sha, landed: landedOf(ask.units), text: [`${pushed.success} to ${config.main}`, ...kept.flatMap(Option.toArray)].join("\n") } satisfies Attempt
      }).pipe(Effect.ensuring(Effect.sync(() => busy.delete(integration))))
    })

    const onWorkbox = Effect.fn("RiftTool.onWorkbox")(function* (directory: string, input: RiftInput, action: WorkboxCommand["_tag"]) {
      const sourceOf = () => rifts.source(input.source === undefined ? directory : resolvePath(directory, input.source))
      switch (action) {
        case "init": {
          if (input.repository === undefined || input.repository.trim() === "") return yield* new RepositoryMissing()
          const command = { _tag: "init" as const, repository: input.repository, path: input.path === undefined ? undefined : resolvePath(directory, input.path) }
          return { text: ranOnWorkbox(commandLine(command), yield* workbox.run(command, directory)), metadata: { action } }
        }
        case "deps": {
          // In the named Rift, else where the session runs.
          const where = input.name === undefined && input.path === undefined ? directory : yield* locate(directory, yield* sourceOf(), input)
          return { text: ranOnWorkbox(`${commandLine({ _tag: action })} in ${where}`, yield* workbox.run({ _tag: action }, where)), metadata: { action, path: where } }
        }
        case "refresh":
        case "check": {
          const source = yield* sourceOf()
          return { text: ranOnWorkbox(`${commandLine({ _tag: action })} of ${source}`, yield* workbox.run({ _tag: action }, directory, source)), metadata: { action, source } }
        }
        case "sources":
        case "prune":
        case "storage":
          return { text: ranOnWorkbox(commandLine({ _tag: action }), yield* workbox.run({ _tag: action }, directory)), metadata: { action } }
      }
    })

    const run = Effect.fn("RiftTool.run")(function* (sessionID: string, input: RiftInput, at: Option.Option<string> = Option.none()) {
      const directory = yield* sessions.directoryOf(sessionID)
      const source = () => rifts.source(input.source === undefined ? directory : resolvePath(directory, input.source))
      switch (input.action) {
        case "create":
          return yield* create(directory, yield* source(), input, at)
        case "list":
          return yield* list(yield* source())
        case "remove":
          return yield* claimed(remove(directory, yield* source(), input))
        case "land": {
          // Unless named, a land's base is that of its first workspace given by path, else the session's: a session lands another repository's workspace by its path.
          const byPath = Option.filter(Arr.findFirst(landTargets(input), isPath), () => Predicate.isUndefined(input.source))
          const base = yield* Option.match(byPath, { onNone: source, onSome: (path) => rifts.source(resolvePath(directory, path)) })
          return yield* land(sessionID, directory, base, input)
        }
        default:
          return yield* onWorkbox(directory, input, input.action)
      }
    })

    return RiftTool.of({ run, attempt })
  }),
)

/** What the model reads when a command fails or the session cannot be read. */
export const failureText = (failure: RiftFailed | SessionUnreadable): string =>
  failure._tag === "RiftFailed" ? `${failure.operation} failed: ${failure.message}` : `Cannot tell where this session runs (${failure.message}).`

/** What the model reads when a call does not act. */
export const explain = (failure: Failure): string => {
  switch (failure._tag) {
    case "BranchMissing":
    case "TargetMissing":
    case "NoSuchRift":
    case "AmbiguousRift":
    case "RiftsMissing":
    case "TargetsTwice":
    case "RepositoryMissing":
      return explainInput(failure)
    case "SourceKept":
    case "SessionInside":
    case "ChildrenKept":
    case "WorkUnsaved":
    case "StepRunning":
      return explainRefusal(failure)
    case "GateMissing":
    case "LandRefused":
    case "LandStopped":
      return explainLand(failure)
    case "NotOnWorkbox":
      return notOnWorkbox(failure.command)
    case "RiftFailed":
    case "SessionUnreadable":
      return failureText(failure)
  }
}
