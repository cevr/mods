// The `orchestrate` tool's domain, pure: its input (`OrchestrateInput`), its one description, which tells the
// loop `lane → implement → land`, the input rule (which fields each action takes), the rule that names a unit's
// workspace, and the words of every answer. The plugin (cmd/orchestrate/server.ts) runs it and keeps no state of a run:
// every answer is computed at the call from the run tables (through the status plugin), the run's documents and batches
// on the host's ledger (ledger/run-docs.ts), and the base's workspace list (the rift RPC), so a restart or another root
// session gets the same answer. `land` queues handed-back units into a batch; the batch's one run merges, checks and
// pushes them (merge-queue.ts).
import { Array as Arr, Match, Option, Predicate, Result, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { headsOf } from "./fleet.ts"
import type { Run, RunUnit } from "./idle.ts"
import { normalizeState } from "./idle.ts"
import { roundOf } from "./run-docs.ts"
import type { LaneBaseSync } from "./service.ts"

/** The tool's name: a direct tool, its policy in the plugin's hooks. */
export const ORCHESTRATE = "orchestrate"


/** A lane's purpose is one line of at most this many characters. */
export const PURPOSE_MAX = 80

export const ACTIONS = ["status", "lane", "land"] as const
export type Action = (typeof ACTIONS)[number]

/** A unit with the Rift to land it from. */
export const UnitRift = Schema.Struct({ unit: Schema.String, path: Schema.String })
export interface UnitRift extends Schema.Schema.Type<typeof UnitRift> {}

/** A unit a land names: by name, or `{ unit, path }`. */
export const LandUnit = Schema.Union([Schema.String, UnitRift])
export type LandUnit = typeof LandUnit.Type

export const OrchestrateInput = toolInput(
  Schema.Struct({
    action: Schema.Literals(ACTIONS).annotate({
      description:
        "status: the run tables, each open unit's lane, the batches that wait or run, and the one next call. lane: the unit's workspace (made, or answered when it exists). land: queue the named (default: every handed-back) units; one run merges them, runs every line once and pushes what is green.",
      message: `orchestrate's actions are ${ACTIONS.join(", ")}. A landing and a verification are one run, so units handed back need one call: ${ORCHESTRATE}({ action: "land" })`,
    }),
    unit: Schema.optional(Schema.String).annotate({ description: "lane: the unit, as its role calls name it (`implementor <unit> r1`)." }),
    run: Schema.optional(Schema.String).annotate({ description: "lane: the run, for the branch `<run>/<unit>`." }),
    branch: Schema.optional(Schema.String).annotate({ description: "lane: the branch, in place of `<run>/<unit>` or `feat/<unit>`." }),
    source: Schema.optional(Schema.String).annotate({ description: "lane: a directory of the repository whose base to use. Default: this session's directory." }),
    purpose: Schema.optional(Schema.String).annotate({
      description: `lane: the lane's one-line purpose, the outcome in plain words (at most ${PURPOSE_MAX} characters), as in "Land notices only when red". Kept as its branch's description.`,
    }),
    units: Schema.optional(Schema.Array(LandUnit)).annotate({
      description:
        "land: the units by name, or { unit, path }. Default: every handed-back unit with a lane that no batch holds.",
    }),
    departs: Schema.optional(Schema.String).annotate({ description: "land: ignored; kept so an older call decodes." }),
  }),
)
export type OrchestrateInput = typeof OrchestrateInput.Type

/** An input field other than `action`. */
export type Field = Exclude<keyof OrchestrateInput, "action">

/** The fields each action takes, and the ones it needs. */
export const FIELDS = {
  status: [],
  lane: ["unit", "run", "branch", "source", "purpose"],
  land: ["units", "departs"],
} as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }
export const REQUIRED = { status: [], lane: ["unit"], land: [] } as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }

const ALL_FIELDS: ReadonlyArray<Field> = ["unit", "run", "branch", "source", "purpose", "units", "departs"]

/** A unit's name: what a Rift's name and a role call's step can hold. */
export const UNIT_NAME = /^[a-z0-9][a-z0-9._-]*$/
/** A run name on a lane call: one token without whitespace or control chars (matches the record's run column). */
export const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,119}$/
/** Whether `branch` is a valid git branch name (rejects whitespace, control chars, .., @{, //, and reserved punctuation). */
const validBranch = (branch: string): boolean => {
  if (branch === "" || branch.length > 255) return false
  for (let i = 0; i < branch.length; i += 1) {
    const code = branch.charCodeAt(i)
    if (code < 32 || code === 127) return false
  }
  if (/[\s~^:?*[\\]/.test(branch)) return false
  if (branch.startsWith("/") || branch.endsWith("/") || branch.startsWith("-") || branch.startsWith(".") || branch.endsWith(".")) return false
  if (branch.includes("..") || branch.includes("//") || branch.includes("@{") || branch.endsWith(".lock")) return false
  return branch.split("/").every((seg) => seg !== "" && !seg.startsWith(".") && !seg.endsWith(".lock"))
}

// ── The calls as the model reads them ──

/** A string as a call's literal. */
export const quote = (text: string): string => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`

/** A land's unit as the call writes it. */
const unitLiteral = (unit: LandUnit): string =>
  Match.value(unit).pipe(
    Match.when(Predicate.isString, quote),
    Match.orElse((named) => `{ unit: ${quote(named.unit)}, path: ${quote(named.path)} }`),
  )

/** An `orchestrate` call as the model writes it: `orchestrate({ action: "lane", unit: "billing" })`. */
export const callOf = (action: Action, fields: ReadonlyArray<readonly [Field, string]> = []): string =>
  `${ORCHESTRATE}({ ${[`action: ${quote(action)}`, ...fields.map(([field, literal]) => `${field}: ${literal}`)].join(", ")} })`

/** The land call: every handed-back unit with a lane with no `units`, else those named. */
export const landCallOf = (units: ReadonlyArray<LandUnit>): string =>
  callOf("land", Arr.match(units, { onEmpty: () => [], onNonEmpty: (named) => [["units", `[${named.map(unitLiteral).join(", ")}]`] as const] }))

/** The lane call for a unit. */
export const laneCallOf = (unit: string): string => callOf("lane", [["unit", quote(unit)]])

export const STATUS_CALL = callOf("status")

/** Each action's call that decodes, as a refusal names it. */
const EXAMPLES = {
  status: STATUS_CALL,
  lane: laneCallOf("<unit>"),
  land: landCallOf([]),
} as const satisfies { readonly [A in Action]: string }

// ── The description ──

/** The steps of the loop, in order: each heads one paragraph of the description. */
export const STEP_ORDER = ["lane", "implement", "land"] as const

export const ORCHESTRATE_DESCRIPTION = [
  "The steps of an orchestrate run, for the root session that runs its units, in this order: lane → implement → land. Every answer is read at the call from the run tables, the run's records (each unit's moves, the run's documents, its batches and what became of them) and the base's workspaces, so a restart or another root session gets the same answer; status names the one next call.",
  `lane: ${callOf("lane", [["unit", quote("billing")], ["run", quote("pc")], ["purpose", quote("Bill each seat once")]])} makes the unit's workspace (an isolated copy-on-write copy of the base), named for the unit, on branch \`branch\` (\`<prefix>/<unit>\`), else \`<run>/<unit>\`, else \`feat/<unit>\`, with its one-line purpose. A lane that exists is answered, never made again by hand. One lane is one unit's, on one branch, for its life: a lane it made that now holds another unit's branch is refused; an older one only warns. Name a unit for its outcome in words, with no round and no run prefix. Each answer ends with the subagent call that starts its implementor, its \`step\` filled in.`,
  'implement: a subagent call, not an action: subagent({ agent: "implementor", step: { run: "<run>", unit: "<unit>", round: 1 }, description: "<purpose> (lane: <path>)", prompt, background: true }). `step` says which unit of which run it works on and in which round, and an implementor or a verifier without it is refused; the description is free text for people. Its start moves the unit to implement and its hand-back moves the unit to verify, where it waits for its landing; a planner stays outside the loop.',
  `land: ${landCallOf([])} queues every handed-back unit, ${landCallOf(["billing", "auth"])} those named (\`{ unit, path }\` picks a workspace by path). A landing and a verification are one run: the open batch closes on count or time, then its one run merges the units onto main, runs every line once and pushes that commit when all are green. A unit's request names the line that proves it, \`Law: <command>\`; a unit without one is refused. A unit whose merge or line fails goes back to implement at the next round, and you get one letter with the line and its log. No letter means it landed: start no agent to check a batch, and go on with other work.`,
  `status: ${STATUS_CALL} answers the run tables, each open unit's lane, the batches that wait or run, and one next: line naming the call to make. Call it after a compaction, or whenever the next step is unclear.`,
  "A subagent never lanes or lands: the root does. The work tool is for a session that runs no units; in a root that runs units, lane replaces work's create and land replaces work's land.",
].join("\n\n")

// ── The input rule ──

/** The action that takes `field`. */
export const ownerOf = (field: Field): Action => Option.getOrElse(Arr.findFirst(ACTIONS, (action) => Arr.contains(FIELDS[action], field)), () => "status" as const)

/** The fields `input` carries. */
export const fieldsIn = (input: OrchestrateInput): ReadonlyArray<Field> => ALL_FIELDS.filter((field) => Predicate.isNotUndefined(input[field]))

/** Why `input` does not run, by the input rule: a field another action takes, or a field its action needs; none when it runs. */
export const inputRefusal = (input: OrchestrateInput): Option.Option<string> => {
  const action = input.action
  const stray = Arr.findFirst(fieldsIn(input), (field) => !Arr.contains(FIELDS[action], field))
  if (Option.isSome(stray)) {
    const owner = ownerOf(stray.value)
    return Option.some(
      `orchestrate: ${action} takes no ${stray.value}: ${stray.value} belongs to ${owner}, as in ${EXAMPLES[owner]}. ${action} takes ${takesOf(action)}: ${EXAMPLES[action]}.`,
    )
  }
  const missing = Arr.findFirst(REQUIRED[action], (field) => Predicate.isUndefined(input[field]))
  if (Option.isSome(missing)) return Option.some(`orchestrate: ${action} needs ${missing.value}: ${EXAMPLES[action]}.`)
  return Option.none()
}

const laneNameRefusal = (input: OrchestrateInput): Option.Option<string> => {
  if (!UNIT_NAME.test(input.unit ?? ""))
    return Option.some(`orchestrate: ${quote(input.unit ?? "")} is no unit name: a unit is lowercase letters, digits, ., _ and -, as in ${EXAMPLES.lane}.`)
  if (Option.exists(Option.fromUndefinedOr(input.run), (run) => !RUN_NAME.test(run) || !validBranch(`${run}/${input.unit ?? ""}`)))
    return Option.some(`orchestrate: ${quote(input.run ?? "")} is no run name: a run is one token (letters, digits, ., _, -), as in ${EXAMPLES.lane}.`)
  if (Option.exists(Option.fromUndefinedOr(input.branch), (branch) => !validBranch(branch)))
    return Option.some(`orchestrate: ${quote(input.branch ?? "")} is not a valid git branch name: name it <prefix>/${input.unit ?? "<unit>"}, as in ${EXAMPLES.lane}.`)
  if (Option.exists(Option.fromUndefinedOr(input.branch), (branch) => baseOf(branch) !== input.unit))
    return Option.some(
      `orchestrate: branch ${quote(input.branch ?? "")} does not name unit ${input.unit}: a lane is one unit's, on one branch named for it, for its life. Name it <prefix>/${input.unit}: ${callOf("lane", [
        ["unit", quote(input.unit ?? "")],
        ["branch", quote(`${Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.branch?.split("/").slice(0, -1).join("/")), (prefix) => prefix !== ""), () => "feat")}/${input.unit}`)],
      ])}.`,
    )
  if (Option.exists(Option.fromUndefinedOr(input.purpose), (purpose) => purpose.trim() === "" || purpose.includes("\n") || purpose.trim().length > PURPOSE_MAX))
    return Option.some(
      `orchestrate: a lane's purpose is one line of plain words, at most ${PURPOSE_MAX} characters, the outcome: ${callOf("lane", [
        ["unit", quote(input.unit ?? "")],
        ["purpose", quote("Land notices only when red")],
      ])}.`,
    )
  return Option.none()
}

/** Why a call that passes the input rule names no unit: a lane's unit that is no unit name. */
export const nameRefusal = (input: OrchestrateInput): Option.Option<string> => Option.flatMap(Option.liftPredicate(input, (each) => each.action === "lane"), laneNameRefusal)

const takesOf = (action: Action): string =>
  Arr.match(FIELDS[action], { onEmpty: () => "no field", onNonEmpty: (fields) => fields.join(", ") })

/** A subagent's call of an action only the root makes. */
export const parentRefusal = (action: Action): string =>
  `orchestrate: ${action} is the root's: a subagent never lanes or lands. Hand back to the root, which does. ${STATUS_CALL} answers here.`

// ── A unit's lane ──

/** A Rift as the tool reads it (the rift RPC's `Lane`): its directory, its branch (none when detached), its head and its unsaved work. */
export interface Lane {
  readonly path: string
  readonly branch?: string
  readonly head: string
  readonly state: string
  /** Its one-line purpose: its branch's description (`branch.<branch>.description`); none when it has none. */
  readonly purpose?: string
  /**
   * The branch `orchestrate lane` made it on, by its mark (`branch.<branch>.orchestrate-lane`, the lane's path); none
   * for a lane made otherwise (before the one-lane rule, by `work` or workrift by hand, by another run).
   */
  readonly madeOn?: string
}

/** The branch a lane is made on: `branch`, else `<run>/<unit>`, else `feat/<unit>`. */
export const laneBranchOf = (input: { readonly unit: string; readonly run?: string; readonly branch?: string }): string =>
  Option.getOrElse(Option.fromUndefinedOr(input.branch), () =>
    Option.match(Option.fromUndefinedOr(input.run), { onNone: () => `feat/${input.unit}`, onSome: (run) => `${run}/${input.unit}` }),
  )

/** The last segment of a path. */
const baseOf = (path: string): string => Option.getOrElse(Arr.last(path.replace(/\/+$/, "").split("/")), () => path)

/**
 * Whether `lane` is `unit`'s, by the exact name a lane gives it: its branch's last segment is the unit (`feat/<unit>`,
 * `<run>/<unit>`); or, on the Mac, where `rift create` names the Rift for the unit, its folder is. On the workbox
 * workrift names a Rift after its whole branch (`feat-y` for `feat/y`), so a folder name there is never a unit's: the
 * Rift `feat-y` of unit `y` is never unit `feat-y`'s (orch-tools r4 M1).
 */
export const isLaneOf = (unit: string, lane: Lane, workrift: boolean): boolean =>
  Option.exists(Option.fromUndefinedOr(lane.branch), (branch) => baseOf(branch) === unit) || (!workrift && baseOf(lane.path) === unit)

/** The Rifts of `lanes` that are `unit`'s. */
export const lanesOf = (unit: string, lanes: ReadonlyArray<Lane>, workrift: boolean): ReadonlyArray<Lane> => lanes.filter((lane) => isLaneOf(unit, lane, workrift))

/**
 * The folder workrift gives the Rift of `branch` on the workbox: rift.ts `workspaceName` (the work mod's, which this
 * pure domain does not import), its parity held by cmd/orchestrate/orch-tools.sim.test.ts.
 */
export const workriftFolderOf = (branch: string): string =>
  branch
    .replace(/[/\s]/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .replace(/^-+|-+$/g, "")

/**
 * The workspaces a land makes for itself (the work mod's land.ts `INTEGRATION` and `POST_LAND`; `verify-<batch>` and
 * `land-accept`, which older ones made), never a unit's lane: by kind they are never flagged, detached or not.
 */
const INTERNAL = /^(?:verify-.+|integrate(?:-batch-\d+)?|post-land|land-accept)(?:-[2-9])?$/

/** Whether `lane` is a land's own workspace. */
export const isInternal = (lane: Lane): boolean => INTERNAL.test(baseOf(lane.path))

/** The name a lane of `branch` is made under: workrift's for the branch on the workbox, the unit (its last segment) on the Mac. */
const nameFor = (branch: string, workrift: boolean): string =>
  Match.value(workrift).pipe(
    Match.when(true, () => workriftFolderOf(branch)),
    Match.orElse(() => baseOf(branch)),
  )

/**
 * Why a lane `orchestrate lane` made (its `madeOn` mark) is off the branch it was made on: switched to another branch
 * (reused for another unit), or detached (a rebase or merge stopped part way). A lane is one unit's, on one branch,
 * for its life, so a land of it refuses. None for a lane on its branch, an unmarked lane (`strayOf` warns of it) and
 * a land's own workspace.
 */
export const reusedOf = (lane: Lane): Option.Option<string> =>
  Option.flatMap(
    Option.filter(Option.fromUndefinedOr(lane.madeOn), () => !isInternal(lane)),
    (madeOn) =>
      Option.match(Option.fromUndefinedOr(lane.branch), {
        onNone: () => Option.some(`detached at ${lane.head}, off ${madeOn}, the branch orchestrate lane made it on`),
        onSome: (branch) => Option.liftPredicate(`branch ${branch} is not ${madeOn}, the branch orchestrate lane made it on`, () => branch !== madeOn),
      }),
  )

/**
 * Why a lane `orchestrate lane` did not mark (made before the one-lane rule, by `work` or workrift by hand, by another
 * run) no longer says what happens in it: its branch is not the one its name would be made for (on the Mac the
 * branch's last segment is its folder, `<name>-2` to `-9` aside; on the workbox the folder is workrift's for the
 * branch), or it is detached. Only a warning: such a lane is taken as before the rule. None for a marked lane and a
 * land's own workspace.
 */
export const strayOf = (lane: Lane, workrift: boolean): Option.Option<string> => {
  const name = baseOf(lane.path)
  // A name a removed lane still held is made again under a suffix (the work mod's `freshly`: `<name>-2` to `<name>-9`).
  const names = [name, name.replace(/-[2-9]$/, "")]
  return Option.flatMap(
    Option.liftPredicate(lane, (each) => Option.isNone(Option.fromUndefinedOr(each.madeOn)) && !isInternal(each)),
    (unmarked) =>
      Option.match(Option.fromUndefinedOr(unmarked.branch), {
        onNone: () => Option.some(`is detached at ${unmarked.head}, on no branch`),
        onSome: (branch) => Option.liftPredicate(`holds branch ${branch}, not ${name}'s`, () => !names.includes(nameFor(branch, workrift))),
      }),
  )
}

/** The lanes of `lanes` a land and a lane take: all but a marked lane off its branch. */
const kept = (lanes: ReadonlyArray<Lane>): ReadonlyArray<Lane> => lanes.filter((lane) => Option.isNone(reusedOf(lane)))

/** The unit a lane's branch names (its last segment); none when detached. */
const branchUnitOf = (lane: Lane): Option.Option<string> => Option.map(Option.fromUndefinedOr(lane.branch), baseOf)

/** The fix for a lane off its branch: finish the rebase or merge a marked detached lane stopped in, else a lane of its own for the unit its branch names. */
const reusedFix = (lane: Lane): string =>
  Option.match(branchUnitOf(lane), {
    onNone: () =>
      Option.match(Option.fromUndefinedOr(lane.madeOn), {
        onNone: () => `Switch it back to its unit's branch, or make a lane for the unit its work is: ${laneCallOf("<unit>")}.`,
        onSome: (madeOn) => `Finish or abort the rebase or merge in progress there (git rebase --continue or --abort, git merge --continue or --abort), or check out ${madeOn} again.`,
      }),
    onSome: (other) => `Make a lane for the unit its branch names, ${laneCallOf(other)}, and move that work there (push the branch from ${lane.path} first).`,
  })

/** The branch a marked lane was made on, in words. */
const madeOnOf = (lane: Lane): string => Option.getOrElse(Option.fromUndefinedOr(lane.madeOn), () => "its branch")

/** A lane call of a unit whose marked lane holds another branch, or a land of a marked lane off its branch: what it holds, and the fix. */
export const reusedRefusal = (unit: string, lane: Lane): string =>
  Option.match(Option.fromUndefinedOr(lane.branch), {
    onNone: () =>
      `orchestrate: ${unit}'s lane ${lane.path} is detached at ${lane.head}, off ${madeOnOf(lane)}, the branch orchestrate lane made it on: a rebase or merge stopped part way leaves it so, and a land takes a branch. ${reusedFix(lane)} Then land again.`,
    onSome: (branch) =>
      `orchestrate: ${unit}'s lane ${lane.path} holds branch ${branch}, not ${madeOnOf(lane)}, the branch orchestrate lane made it on. One lane is one unit's, on one branch, for its life: a lane is never reused for another unit. ${reusedFix(lane)}`,
  })

/** The warning a lane's or a land's answer starts with for an unmarked lane off its name's branch: taken as before the one-lane rule. */
export const strayWarning = (unit: string, lane: Lane, workrift: boolean): Option.Option<string> =>
  Option.map(
    strayOf(lane, workrift),
    (why) => `orchestrate: warning: ${unit}'s lane ${lane.path} ${why}; orchestrate lane did not make it, so it is taken as before the one-lane rule. ${reusedFix(lane)}`,
  )

/** The warning a lane's answer starts with for its lane: a marked one detached (a land of it refuses), or an unmarked one off its name's branch. */
export const laneWarnings = (unit: string, lane: Lane, workrift: boolean): ReadonlyArray<string> => [
  ...Option.toArray(Option.map(reusedOf(lane), () => `orchestrate: warning: ${reusedRefusal(unit, lane).replace(/^orchestrate: /, "")}`)),
  ...Option.toArray(strayWarning(unit, lane, workrift)),
]

/** What a lane does: answers the Rift it finds, makes one of `name`, or is refused. */
export type LaneDecision = { readonly found: Lane } | { readonly make: string } | { readonly refused: string }

/**
 * A lane of `unit` on `branch`, where the Rift it makes is named `name`. On the workbox (`workrift`), workrift names a
 * Rift after its branch (`workspaceName`), so two branches can take one name (`feat/w` and `feat/w-` are both
 * `feat-w`): a Rift of that name on another branch is another lane's, and this one is refused rather than answered
 * it. On the Mac the name is the unit's own, so its Rift is the unit's on any branch.
 */
export const laneDecision = (unit: string, branch: string, name: string, workrift: boolean, lanes: ReadonlyArray<Lane>): LaneDecision => {
  const named = Arr.findFirst(lanes, (lane) => baseOf(lane.path) === name)
  // A marked lane now on another branch is refused; one detached (a rebase stopped part way) is still its unit's,
  // answered with the warning, and its land refuses until it is back on its branch.
  const off = Option.filter(named, (lane) => Option.isSome(reusedOf(lane)))
  if (Option.isSome(off))
    return Option.match(Option.fromUndefinedOr(off.value.branch), {
      onNone: (): LaneDecision => ({ found: off.value }),
      onSome: (): LaneDecision => ({ refused: reusedRefusal(unit, off.value) }),
    })
  if (Option.isSome(named) && workrift && named.value.branch !== branch)
    return {
      refused: `orchestrate: workrift names the workspace of branch ${branch} ${name}, and ${named.value.path} (${Option.getOrElse(
        Option.map(Option.fromUndefinedOr(named.value.branch), (other) => `branch ${other}`),
        () => `detached at ${named.value.head}`,
      )}) already has that name: it is another lane's. Lane ${unit} on a branch whose name is its own: ${callOf("lane", [
        ["unit", quote(unit)],
        ["branch", quote("<branch>")],
      ])}.`,
    }
  if (Option.isSome(named)) return { found: named.value }
  // A marked lane of another name that holds this unit's branch was reused: it is not this unit's lane, and this one
  // is made. An unmarked one is taken as before the one-lane rule.
  return Arr.match(kept(lanesOf(unit, lanes, workrift)), {
    onEmpty: (): LaneDecision => ({ make: name }),
    onNonEmpty: (found): LaneDecision =>
      Arr.match(Arr.drop(found, 1), { onEmpty: () => ({ found: Arr.headNonEmpty(found) }), onNonEmpty: () => ({ refused: lanesRefusal(unit, found) }) }),
  })
}

/** Two Rifts read as one unit: never one picked; the call names them and the form that picks. */
export const lanesRefusal = (unit: string, lanes: ReadonlyArray<Lane>): string =>
  `orchestrate: ${lanes.length} workspaces read as ${unit}: ${lanes.map((lane) => lane.path).join(", ")}. Name the one to land: ${landCallOf([{ unit, path: "<its workspace>" }])}.`

// ── The run tables ──

/** A unit's state that ends it: it has nothing left to land. */
const CLOSED = /^(merged|dropped|done)\b/

/** Whether a unit is open: its state does not end it. */
export const isOpen = (unit: RunUnit): boolean => !CLOSED.test(unit.state)

/** The state the run tables show for `unit`, from the first run that holds it (legacy `ready` normalized to `verify`). */
export const stateOf = (unit: string, runs: ReadonlyArray<Run>): Option.Option<string> =>
  Arr.findFirst(runs, (run) => Option.map(Arr.findFirst(run.units, (each) => each.unit === unit), (each) => normalizeState(each.state)))

/** The units the run tables show in `state`, once each, in the tables' order (legacy `ready` normalized to `verify`). */
const unitsIn = (runs: ReadonlyArray<Run>, state: string): ReadonlyArray<string> =>
  Arr.dedupe(runs.flatMap((run) => run.units.filter((unit) => normalizeState(unit.state) === state).map((unit) => unit.unit)))

// ── The land ──

/** The rift RPC gave no answer this plugin reads: the cause's own words, then where the work plugin should be. */
export const riftUnanswered = (cause: { readonly message: string }): string =>
  `orchestrate: the work plugin did not answer over the rift RPC (${cause.message}); it is loaded with this plugin in every location.`

/** Two paths name one workspace: the same, trailing slashes aside. */
const samePath = (one: string, other: string): boolean => one.replace(/\/+$/, "") === other.replace(/\/+$/, "")

/** What stands beside the run tables: the accepted verdict of each unit at its lane's head, the batch each queued unit is in, and a line for each batch. */
export interface Standing {
  readonly accepted: ReadonlyMap<string, AcceptedVerdict>
  readonly queued: ReadonlyMap<string, string>
  readonly batches: ReadonlyArray<string>
}

/** Nothing accepted, and no batch. */
export const NOTHING_STANDS: Standing = { accepted: new Map(), queued: new Map(), batches: [] }

/** The handed-back units no run has taken: in `verify` (legacy `ready` too), in no batch, not accepted. */
const handedBack = (runs: ReadonlyArray<Run>, standing: Standing): ReadonlyArray<string> =>
  unitsIn(runs, "verify").filter((unit) => !standing.queued.has(unit) && !standing.accepted.has(unit))

/** A unit a land queues, with its lane. */
export interface LandLane {
  readonly unit: string
  readonly lane: Lane
}

/** The units a land queues, and what its answer starts with; or why it queues none. */
export type Resolved = { readonly units: ReadonlyArray<LandLane>; readonly warnings: ReadonlyArray<string> } | { readonly refused: string } | { readonly nothing: string }

/** Why a unit a land names is not one handed back; none when it is, or when no run table holds it. */
const stateRefusal = (unit: string, runs: ReadonlyArray<Run>): Option.Option<string> =>
  Option.map(
    Option.filter(stateOf(unit, runs), (state) => state !== "verify"),
    (state) =>
      `orchestrate: ${unit} is ${state}, not handed back, so it is in no batch. ${Match.value(CLOSED.test(state)).pipe(
        Match.when(true, () => "It is closed: nothing of it is left to land."),
        Match.orElse(() => `Its implementor's hand-back moves it on; then ${landCallOf([unit])}.`),
      )}`,
  )

const landLane = (each: LandUnit, lanes: ReadonlyArray<Lane>, workrift: boolean): Result.Result<LandLane, string> => {
  if (!Predicate.isString(each))
    return Option.match(Arr.findFirst(lanes, (lane) => samePath(lane.path, each.path)), {
      onNone: () => Result.fail(`orchestrate: no workspace at ${each.path} reads for ${each.unit}.`),
      onSome: (lane) => Option.match(reusedOf(lane), { onNone: () => Result.succeed({ unit: each.unit, lane }), onSome: () => Result.fail(reusedRefusal(each.unit, lane)) }),
    })
  const found = lanesOf(each, lanes, workrift)
  const own = kept(found)
  if (Arr.isReadonlyArrayNonEmpty(own)) {
    if (own.length > 1) return Result.fail(lanesRefusal(each, own))
    return Result.succeed({ unit: each, lane: Arr.headNonEmpty(own) })
  }
  return Option.match(Arr.head(found), {
    onNone: () => Result.fail(`orchestrate: no workspace of the base reads as ${each}. Name its workspace: ${landCallOf([{ unit: each, path: "<its workspace>" }])}.`),
    onSome: (lane) => Result.fail(reusedRefusal(each, lane)),
  })
}

/** What a land with no units answers when no handed-back unit waits outside a batch. */
export const NOTHING_TO_LAND = "orchestrate: no handed-back unit with a lane is outside a batch, so nothing was queued."

/**
 * The units a land queues: those named, each handed back and with one lane (the first that is not refuses the call), or
 * with none named every handed-back unit no batch holds, one whose lane is missing, doubled or reused named and left out.
 * A lane `orchestrate lane` made that is off its branch is refused with the fix; an unmarked one is taken with a warning.
 */
export const resolveLand = (input: OrchestrateInput, runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, standing: Standing = NOTHING_STANDS): Resolved => {
  const strays = (units: ReadonlyArray<LandLane>) => units.flatMap(({ unit, lane }) => Option.toArray(strayWarning(unit, lane, workrift)))
  const asked = Option.getOrElse(Option.fromUndefinedOr(input.units), () => [])
  if (asked.length === 0) {
    const each = handedBack(runs, standing).map((unit) => landLane(unit, lanes, workrift))
    const units = each.flatMap((one) => Option.toArray(Result.getSuccess(one)))
    const left = each.flatMap((one) => Option.toArray(Result.getFailure(one)))
    if (units.length === 0) return { nothing: [NOTHING_TO_LAND, ...standing.batches, ...left].join("\n") }
    return { units, warnings: [...left, ...strays(units)] }
  }
  const units: Array<LandLane> = []
  for (const each of asked) {
    const unit = Match.value(each).pipe(Match.when(Predicate.isString, (name) => name), Match.orElse((named) => named.unit))
    const refused = stateRefusal(unit, runs)
    if (Option.isSome(refused)) return { refused: refused.value }
    const one = landLane(each, lanes, workrift)
    if (Result.isFailure(one)) return { refused: one.failure }
    units.push(one.success)
  }
  return { units, warnings: strays(units) }
}

/**
 * The command a request names as its unit's law: the line `Law: <command>` (a list mark, bold and backticks aside; words
 * after a command in backticks are not its).
 */
export const lawCommandOf = (request: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullishOr(/^[ \t>*-]*law:[ \t*]*(.+)$/im.exec(request)?.[1]), (said) =>
    Option.liftPredicate(Option.getOrElse(Option.fromNullishOr(/^`([^`]+)`/.exec(said.trim())?.[1]), () => said).trim(), (command) => command !== ""),
  )

/** Units whose newest request names no law: a run could prove nothing of them, so none is queued. */
export const lawlessLine = (units: ReadonlyArray<string>): string =>
  `orchestrate: not queued, no law: ${units.join(", ")}. Each unit's newest request needs the line \`Law: <command>\`, one command that proves the unit; its implementor adds it (\`orchestrate doc-put\`), then ${landCallOf(units)}.`

// ── The answers ──

/** A role call's `step` as the call writes it: the run, the unit and the round it works on. */
export const stepLiteral = (run: string, unit: string, round: number): string => `step: { run: ${quote(run)}, unit: ${quote(unit)}, round: ${round} }`

/** The description an implementor's call takes, for people: the lane's purpose (the unit's name when it has none), and its lane. */
export const implementorDescriptionOf = (unit: string, lane: Lane): string => `${Option.getOrElse(Option.fromUndefinedOr(lane.purpose), () => unit)} ${laneNote(lane.path)}`

/** The call that starts a unit's implementor again, at `round` in its lane. */
export const implementorAgainOf = (run: string, unit: string, round: number, path: string): string =>
  `subagent({ agent: "implementor", ${stepLiteral(run, unit, round)}, description: ${quote(`${unit} ${laneNote(path)}`)}, prompt, background: true })`

/** The hint a lane with no purpose answers with: missing is allowed for one release. */
export const purposeHint = (unit: string): string =>
  `orchestrate: hint: lane ${unit} has no purpose. Give it one, the outcome in plain words (at most ${PURPOSE_MAX} characters): ${callOf("lane", [
    ["unit", quote(unit)],
    ["purpose", quote("<the outcome, in words>")],
  ])}. A lane with none is allowed for this release only.`

/**
 * A lane's answer: the naming warnings first, then the Rift, its branch, head and unsaved work, whether it was made,
 * its purpose (or the hint to give one), and the implementor's call last, with its step in `run`, and its lane's note.
 */
const madeSuffixOf = (made: boolean, baseSync?: LaneBaseSync): string => {
  if (!made) return "; it existed, so nothing was made."
  return Option.match(Option.fromUndefinedOr(baseSync), {
    onNone: () => "; made now.",
    onSome: (sync) =>
      Match.value(sync).pipe(
        Match.when({ kind: "no-remote" }, () => "; made now."),
        Match.when({ kind: "current" }, () => "; made now."),
        Match.when({ kind: "advanced" }, (each) => `; made now at ${each.ref} (base was ${each.behind} behind).`),
        Match.when({ kind: "behind" }, (each) => `; made now (base is ${each.behind} behind ${each.ref}).`),
        Match.when({ kind: "ahead" }, (each) => `; made now (base is ${each.ahead} ahead of ${each.ref}).`),
        Match.when({ kind: "diverged" }, (each) => `; made now (base is ${each.behind} behind and ${each.ahead} ahead of ${each.ref}).`),
        Match.when({ kind: "offline" }, () => "; made now (origin unreachable; offline)."),
        Match.exhaustive,
      ),
  })
}

export const laneAnswer = (run: string, unit: string, lane: Lane, made: boolean, warnings: ReadonlyArray<string> = [], baseSync?: LaneBaseSync): string =>
  [
    ...warnings,
    `orchestrate: lane ${unit}: ${lane.path} · ${Option.getOrElse(Option.map(Option.fromUndefinedOr(lane.branch), (branch) => `branch ${branch}`), () => `detached at ${lane.head}`)} · head ${lane.head} · ${lane.state}${madeSuffixOf(made, baseSync)}`,
    Option.match(Option.fromUndefinedOr(lane.purpose), { onNone: () => purposeHint(unit), onSome: (purpose) => `Purpose: ${purpose}` }),
    `Start its implementor: subagent({ agent: "implementor", ${stepLiteral(run, unit, 1)}, description: ${quote(implementorDescriptionOf(unit, lane))}, prompt, background: true }).`,
    laneNote(lane.path),
  ].join("\n")

// ── The naming rule, kept softly: a warning, never a refusal ──

/** A segment of a name: split at `-`, `_`, `.` and `/`. */
const segmentsOf = (name: string): ReadonlyArray<string> => name.split(/[-_./]+/).filter((segment) => segment !== "")

/** The unit a lane is for: its branch's last segment, else its folder. */
const laneUnitOf = (lane: Lane): string => Option.getOrElse(branchUnitOf(lane), () => baseOf(lane.path))

/**
 * The warnings a lane of `unit` answers with, each saying what to name it instead: a name that ends in a round
 * (`-r2`), one that is only a code (no word of four letters or more), and one that starts with a segment every other
 * lane of the repository shares (a run or batch prefix: at least two others, older verify checkouts aside). None for a
 * name of words.
 */
export const namingWarnings = (unit: string, lanes: ReadonlyArray<Lane>): ReadonlyArray<string> => {
  const stem = Option.fromNullishOr(/^(.+)[-_.]r\d+$/.exec(unit)?.[1])
  const words = segmentsOf(unit)
  const others = lanes.flatMap((lane) => Option.toArray(Option.liftPredicate(laneUnitOf(lane), (name) => name !== unit && !name.startsWith("verify-"))))
  const prefix = Option.filter(Arr.head(words), (first) => words.length > 1 && others.length >= 2 && others.every((name) => Option.contains(Arr.head(segmentsOf(name)), first)))
  return [
    ...Option.toArray(
      Option.map(
        stem,
        (named) => `orchestrate: warning: ${unit} ends in a round: a round is no part of a unit's name, and the next round reuses the unit's lane. Name it ${named}.`,
      ),
    ),
    ...Arr.filter([`orchestrate: warning: ${unit} is only a code: name a unit for its outcome, in words (one of four letters or more), as in land-notices-red.`], () => !/[a-z]{4,}/.test(unit)),
    ...Option.toArray(
      Option.map(
        prefix,
        (first) =>
          `orchestrate: warning: ${unit} starts with ${first}, which every other lane here shares: a run or batch prefix says nothing of the lane. Name it ${words.slice(1).join("-")}, and pass the run as run: "${first}" for the branch ${first}/<unit>.`,
      ),
    ),
  ]
}
/** The note naming a unit's lane, as its implementor's description carries it: `(lane: <path>)`. */
export const laneNote = (path: string): string => `(lane: ${path})`

/** The round the run tables show for `unit` (its log's, 1 when it shows none); none when no table holds it. */
export const roundIn = (unit: string, runs: ReadonlyArray<Run>): Option.Option<number> =>
  Arr.findFirst(runs, (run) =>
    Option.map(Arr.findFirst(run.units, (each) => each.unit === unit), (each) => Option.getOrElse(Option.filter(Option.map(Option.fromUndefinedOr(each.round), Number), (n) => Number.isInteger(n) && n > 0), () => 1)),
  )

/** A repository whose run tables hold no unit, as status answers it. */
export const NO_UNITS = `orchestrate: no run of this repository holds a unit; ${laneCallOf("<unit>")} starts one.`

/** The one next step: its line, and the call it names when it names one. */
export interface Next {
  readonly line: string
  readonly input: Option.Option<OrchestrateInput>
}

/**
 * The one next step, from the derived run tables, the lanes and what stands: land the handed-back units; else wait for
 * the batches that wait or run; else for the units implementing; else merge what is accepted where a land pushes
 * nothing; else none.
 */
export const nextOf = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, standing: Standing = NOTHING_STANDS): Next => {
  const landable = handedBack(runs, standing).filter((unit) => kept(lanesOf(unit, lanes, workrift)).length === 1)
  if (landable.length > 0) return { line: `next: ${landCallOf([])} (handed back: ${landable.join(", ")}).`, input: Option.some({ action: "land" }) }
  const waiting = unitsIn(runs, "implement")
  const waits = [
    ...Arr.filter([`the letter or the push of ${[...standing.queued.keys()].join(", ")}`], () => standing.queued.size > 0),
    ...Arr.filter([`the hand-backs of ${waiting.join(", ")} (implementing)`], () => waiting.length > 0),
  ]
  if (waits.length > 0) return { line: `next: wait for ${waits.join(" and ")}.`, input: Option.none() }
  const accepted = unitsIn(runs, "verify").filter((unit) => standing.accepted.has(unit))
  if (accepted.length > 0) return { line: `next: ${accepted.join(", ")} is green at its head and not on main: merge its pull request where a land pushes nothing, else name it in a land.`, input: Option.none() }
  return { line: "next: none (no unit is handed back or implementing).", input: Option.none() }
}

/** One lane as status says it: its path, branch and purpose, and the flag of a lane that was reused. */
const oneLaneText = (lane: Lane, workrift: boolean): string =>
  [
    `lane ${lane.path} (${Option.getOrElse(Option.map(Option.fromUndefinedOr(lane.branch), (branch) => `branch ${branch}`), () => `detached at ${lane.head}`)})`,
    ...Option.toArray(Option.map(Option.fromUndefinedOr(lane.purpose), (purpose) => ` — ${purpose}`)),
    ...Option.toArray(
      Option.map(reusedOf(lane), (why) =>
        Option.match(Option.fromUndefinedOr(lane.branch), {
          onNone: () => ` · DETACHED: ${why}; a land of it refuses until it is back on its branch. ${reusedFix(lane)}`,
          onSome: () => ` · REUSED: ${why}; a land of it refuses. ${reusedFix(lane)}`,
        }),
      ),
    ),
    ...Option.toArray(Option.map(strayOf(lane, workrift), (why) => ` · warning: it ${why}; orchestrate lane did not make it, so it lands as asked. ${reusedFix(lane)}`)),
  ].join("")

/** A unit's lane as status says it. */
const laneText = (found: ReadonlyArray<Lane>, workrift: boolean): string =>
  Arr.match(found, {
    onEmpty: () => "no lane",
    onNonEmpty: (each) =>
      Arr.match(Arr.drop(each, 1), {
        onEmpty: () => oneLaneText(Arr.headNonEmpty(each), workrift),
        onNonEmpty: () => `${each.length} lanes: ${each.map((lane) => oneLaneText(lane, workrift)).join("; ")}`,
      }),
  })

/** Status: each run's units with their states (legacy `ready` shown as `verify`) and, for an open one, its batch and lane; a line for each batch; then the one next call. */
export const statusAnswer = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, standing: Standing = NOTHING_STANDS): string => {
  const held = runs.filter((run) => run.units.length > 0)
  if (held.length === 0) return NO_UNITS
  const noteOf = (unit: string): string =>
    Option.getOrElse(
      Option.orElse(Option.map(Option.fromUndefinedOr(standing.queued.get(unit)), (batch) => ` (in ${batch})`), () => Option.as(Option.fromUndefinedOr(standing.accepted.get(unit)), " (accepted)")),
      () => "",
    )
  const stateLabel = (unit: RunUnit): string => {
    const state = normalizeState(unit.state)
    return `${state}${Match.value(state).pipe(Match.when("verify", () => noteOf(unit.unit)), Match.orElse(() => ""))}`
  }
  return [
    ...held.flatMap((run) => [
      `orchestrate: run ${run.name}:`,
      ...run.units.map((unit) => [`- ${unit.unit}: ${stateLabel(unit)}`, ...Arr.filter([unit], isOpen).map((open) => laneText(lanesOf(open.unit, lanes, workrift), workrift))].join(" · ")),
    ]),
    ...standing.batches,
    nextOf(held, lanes, workrift, standing).line,
  ].join("\n")
}

// ── Time in cells ──

/** A root's hour in cells as the kernel's time RPC reads it (the kernel's `SessionTime`, as far as status needs it). */
export interface CellTimeReading {
  /** `cells 4% of the last hour · 31 cells · 2 cut`. */
  readonly line: string
  /** Over the kernel's bound. */
  readonly unwell: boolean
}

const cellTimeLine = (time: CellTimeReading, boundPercent: number) => {
  if (!time.unwell) return `orchestrate: ${time.line}.`
  return `orchestrate: ${time.line} · warning: over the ${boundPercent}% bound; a long wait belongs in the background, where it wakes you.`
}

/**
 * The status lines of each root's last hour in cells (law W6): `orchestrate: cells 4% of the last hour · 31 cells ·
 * 2 cut`, with a warning over the bound. None when the kernel did not answer.
 */
export const cellTimeLines = (times: Option.Option<ReadonlyArray<CellTimeReading>>, boundPercent: number): ReadonlyArray<string> =>
  Option.match(times, { onNone: () => [], onSome: (read) => read.map((time) => cellTimeLine(time, boundPercent)) })

// ── Decided batches ──

/** A batch with a verdict, as the ledger holds it: its run and id, each unit's head, and when its verdict was recorded. */
export interface Verified {
  readonly run: string
  readonly batch: string
  readonly heads: ReadonlyArray<{ readonly unit: string; readonly head: string }>
  readonly at: number
}

/** A first-parent merge on the default branch: its commit, its first parent and its subject. */
export interface Merge {
  readonly sha: string
  readonly parent: string
  readonly subject: string
}

// ── A unit's documents ──

/** A unit's newest request and findings (its highest round's), with the head the request names, the findings' verdict, and when each was put (epoch ms). */
export interface UnitDocs {
  readonly run: string
  readonly unit: string
  readonly request: Option.Option<{ readonly round: number; readonly name: string; readonly head: Option.Option<string>; readonly at: number }>
  readonly findings: Option.Option<{ readonly round: number; readonly name: string; readonly verdict: Option.Option<string>; readonly at: number }>
}

/** The head commit a request names: `Head: <sha>`, or the right side of `<base>..<head>` (the skill's request.ts `headOf`). */
export const requestHeadOf = (request: string): Option.Option<string> =>
  Option.orElse(Option.fromNullishOr(/\bhead\b[^\n]*?\b([0-9a-f]{7,40})\b/i.exec(request)?.[1]), () =>
    Option.fromNullishOr(/\b[0-9a-f]{7,40}\.\.([0-9a-f]{7,40})\b/.exec(request)?.[1]),
  )

/** The verdict a findings document's first non-blank line states, lowercased. */
export const findingsVerdictOf = (text: string): Option.Option<string> =>
  Option.map(Option.fromNullishOr(/\b(pass|issues|accepted|changes|stuck)\b/i.exec(Option.getOrElse(Arr.findFirst(text.split("\n"), (line) => line.trim() !== ""), () => ""))?.[1]), (verdict) => SKILL_VERDICTS[verdict.toLowerCase()] ?? verdict.toLowerCase())

/** The skill's verifier words as the record's verdicts. */
const SKILL_VERDICTS: Readonly<Record<string, string>> = Object.freeze({ pass: "accepted", issues: "changes" })

/** Whether a verifier's findings hold a verdict line: `verifier <batch> r<N>: <verdict>`, `Verdict: <verdict>`, or the verdict alone. */
export const holdsVerdict = (text: string): boolean => /^[\s>*#`_-]*(?:verifier\s+\S+\s+r\d+:\s*|verdict:\s*)?[*`_]*(pass|issues|accepted|changes|stuck)\b/im.test(text)

/** The head a batch's brief names: its `Head: <sha>`, else the dotfiles commit of its `Heads:` line as the fleet reads it (fleet.ts `headsOf`). */
export const batchHeadOf = (text: string): Option.Option<string> =>
  Option.orElse(Option.fromNullishOr(/\bHead: ([0-9a-f]{7,40})\b/.exec(text)?.[1]), () => Option.map(Result.getSuccess(headsOf(text)), (heads) => heads.dotfiles))

/** The newest of the decided batches, by when their verdict was recorded. */
export const newestVerified = (verifies: ReadonlyArray<Verified>): Option.Option<Verified> =>
  Arr.reduce(verifies, Option.none<Verified>(), (found, each) => Option.orElse(Option.filter(found, (best) => best.at >= each.at), () => Option.some(each)))

// ── A batch's units and verdicts ──

/** One row of a findings document's verdict table: `| <unit> | r<N> | <verdict> |`. */
export interface FindingsRow {
  readonly unit: string
  readonly round: number
  readonly verdict: string
}

/** A findings document's verdict table, one row per unit: `| <unit> (…) | r<N> or <N> | <verdict> … |`. */
export const findingsRowsOf = (findings: string): ReadonlyArray<FindingsRow> =>
  findings.split("\n").flatMap((line) =>
    Option.toArray(
      Option.map(Option.fromNullishOr(/^\|\s*`?([a-z0-9][a-z0-9._-]*)`?[^|]*\|\s*r?(\d+)\s*\|\s*[*_`]*(accepted|changes|stuck)\b/i.exec(line)), ([, unit = "", round = "0", verdict = ""]) => ({
        unit,
        round: Number(round),
        verdict: verdict.toLowerCase(),
      })),
    ),
  )

/** One unit entry in a candidate batch's brief: its name, round, and lane head. */
export interface BatchUnit {
  readonly unit: string
  readonly round: number
  readonly head: string
  /** The run the brief says holds it; none when it names none. */
  readonly run: Option.Option<string>
}

/** The units and heads a candidate batch's brief records (`- <unit> r<N>: head <sha>, run <run>...`). */
export const batchUnitsOf = (text: string): ReadonlyArray<BatchUnit> =>
  text.split("\n").flatMap((line) =>
    Option.toArray(
      Option.map(Option.fromNullishOr(/^-\s+([a-z0-9][a-z0-9._-]*)\s+r(\d+):\s+head\s+([0-9a-f]{7,40})\b(?:,\s+run\s+([^\s,]+))?/i.exec(line.trim())), ([, unit = "", round = "1", head = "", run]) => ({
        unit,
        round: Number(round),
        head: head.toLowerCase(),
        run: Option.fromUndefinedOr(run),
      })),
    ),
  )

const HEX_HEAD = /^[0-9a-f]{7,40}$/

/** Whether two commit SHAs (full or unambiguous >=7-hex prefix) name the same commit. */
export const headMatches = (recorded: string, current: string): boolean => {
  const a = recorded.toLowerCase()
  const b = current.toLowerCase()
  if (!HEX_HEAD.test(a) || !HEX_HEAD.test(b)) return false
  return a === b || a.startsWith(b) || b.startsWith(a)
}

/** An accepted verdict for one unit at its lane head, as its batch on the ledger recorded it. */
export interface AcceptedVerdict {
  readonly batch: string
  readonly run: string
  readonly unit: string
  readonly head: string
  readonly at: number
  /** The batch's candidate (its `Head:`) and the main it was built on (its `Base:`): what a land pushes, when known. */
  readonly candidate: Option.Option<Candidate>
}

/** A candidate batch's commit (`Head:`), the main it merged the units onto (`Base:`), and the units it merged. */
export interface Candidate {
  readonly head: string
  readonly base: string
  readonly units: ReadonlyArray<string>
}

/** One verdict on a unit: a batch's (at the head it ran) or the unit's own findings' (no head). */
export interface UnitVerdictSeen {
  readonly batch: string
  readonly run: string
  readonly unit: string
  readonly head: Option.Option<string>
  readonly verdict: string
  readonly at: number
  /** The batch's candidate, for a candidate batch (none for a unit's own findings). */
  readonly candidate?: Candidate
}

/** A candidate batch's `Base:` and `Head:` lines, when it has both. */
export const candidateOf = (batchText: string): Option.Option<Omit<Candidate, "units">> =>
  Option.all({
    base: Option.fromNullishOr(/^Base: ([0-9a-f]{7,40})$/m.exec(batchText)?.[1]),
    head: Option.fromNullishOr(/^Head: ([0-9a-f]{7,40})$/m.exec(batchText)?.[1]),
  })

/**
 * Each unit's verdict in a decided batch: the batch's own, at the head the batch
 * took the unit at. The findings' words never change it. An undecided batch gives none.
 */
export const verdictsInBatch = (batch: { readonly run: string; readonly id: string; readonly heads: ReadonlyArray<{ readonly unit: string; readonly head: string }>; readonly text: string; readonly verdict: Option.Option<string>; readonly at: number }): ReadonlyArray<UnitVerdictSeen> => {
  if (Option.isNone(batch.verdict)) return []
  const verdict = batch.verdict.value
  const units = batch.heads.map((entry) => entry.unit)
  const candidate = Option.match(candidateOf(batch.text), { onNone: () => ({}), onSome: (found) => ({ candidate: { ...found, units } }) })
  return batch.heads.map((entry) => ({ batch: batch.id, run: batch.run, unit: entry.unit, head: Option.some(entry.head), verdict, at: batch.at, ...candidate }) satisfies UnitVerdictSeen)
}

/** A unit's document as a read gives it: its name, newest body, and when that was put (epoch ms). */
export interface DocSeen {
  readonly name: string
  readonly body: string
  readonly at: number
}

/** The newest of a unit's documents of `kind`: its highest round's. */
const newestOf = (docs: ReadonlyArray<DocSeen>, kind: "request" | "findings") =>
  Arr.reduce(docs, Option.none<DocSeen & { readonly round: number }>(), (found, doc) =>
    Option.match(roundOf(doc.name, kind), {
      onNone: () => found,
      onSome: (round) => Option.orElse(Option.filter(found, (each) => each.round >= round), () => Option.some({ ...doc, round })),
    }),
  )

/** A unit's newest request and findings among its documents. */
export const unitDocsOf = (run: string, unit: string, docs: ReadonlyArray<DocSeen>): UnitDocs => ({
  run,
  unit,
  request: Option.map(newestOf(docs, "request"), (doc) => ({ round: doc.round, name: doc.name, head: requestHeadOf(doc.body), at: doc.at })),
  findings: Option.map(newestOf(docs, "findings"), (doc) => ({ round: doc.round, name: doc.name, verdict: findingsVerdictOf(doc.body), at: doc.at })),
})

/** The verdicts a unit's own findings documents state (no head: a verdict that is not a batch's only supersedes). */
export const ownVerdictsOf = (run: string, unit: string, docs: ReadonlyArray<DocSeen>): ReadonlyArray<UnitVerdictSeen> =>
  docs.flatMap((doc) =>
    Option.toArray(Option.flatMap(roundOf(doc.name, "findings"), () => Option.map(findingsVerdictOf(doc.body), (verdict): UnitVerdictSeen => ({ batch: "", run, unit, head: Option.none(), verdict, at: doc.at })))),
  )

/**
 * The newest accepted verdict for `unit` matching `head`, when no newer `changes` or `stuck` verdict supersedes it.
 */
export const acceptedVerdictAt = (verdicts: ReadonlyArray<UnitVerdictSeen>, unit: string, head: string): Option.Option<AcceptedVerdict> => {
  const ours = verdicts.filter((each) => each.unit === unit)
  // A land moves the lane to its batch's candidate before it pushes: the verdict holds at either head.
  const atCandidate = (each: UnitVerdictSeen) => Option.exists(Option.fromUndefinedOr(each.candidate), (candidate) => headMatches(candidate.head, head))
  const newest = Arr.reduce(
    ours.filter((each) => each.verdict === "accepted" && (Option.exists(each.head, (recorded) => headMatches(recorded, head)) || atCandidate(each))),
    Option.none<UnitVerdictSeen>(),
    (best, each) => Option.orElse(Option.filter(best, (found) => found.at >= each.at), () => Option.some(each)),
  )
  return Option.flatMap(newest, (found) => {
    const superseded = ours.some(
      (each) =>
        (each.verdict === "changes" || each.verdict === "stuck") &&
        (each.at > found.at || (each.at === found.at && Option.exists(each.head, (recorded) => headMatches(recorded, head)))),
    )
    if (superseded) return Option.none()
    return Option.map(found.head, (recorded): AcceptedVerdict => ({
      batch: found.batch,
      run: found.run,
      unit: found.unit,
      head: Option.getOrElse(Option.liftPredicate(head, () => atCandidate(found)), () => recorded),
      at: found.at,
      candidate: Option.fromUndefinedOr(found.candidate),
    }))
  })
}

/** A unit in a candidate batch: its run (none when the ledger has no row of it), round, lane head, and its newest request's name. */
export interface CandidateBatchUnit {
  readonly unit: string
  readonly run: Option.Option<string>
  readonly round: number
  readonly head: string
  readonly request: Option.Option<string>
}

/** A batch as its brief says it: its units, once a run was green the commit it made and the main under it, and optional fleet heads. */
export interface CandidateBatch {
  readonly name: string
  readonly candidate: Option.Option<{ readonly base: string; readonly head: string }>
  readonly units: ReadonlyArray<CandidateBatchUnit>
  readonly heads: Option.Option<{ readonly dotfiles: string; readonly fork: string }>
}

/** A batch's brief: Base and Head when it has a commit, optional Heads, and each unit's lane head. */
export const candidateBatchText = (batch: CandidateBatch): string =>
  [
    `# ${batch.name}`,
    "",
    ...Option.match(batch.candidate, { onNone: () => [], onSome: ({ base, head }) => [`Base: ${base}`, `Head: ${head}`] }),
    ...Option.toArray(Option.map(batch.heads, (heads) => `Heads: dotfiles=${heads.dotfiles} fork=${heads.fork}`)),
    "",
    `## Units (${batch.units.length})`,
    "",
    ...batch.units.map((unit) => {
      const parts = [
        `head ${unit.head}`,
        ...Option.toArray(Option.map(unit.run, (run) => `run ${run}`)),
        ...Option.toArray(Option.map(unit.request, (request) => `request ${request}`)),
      ]
      return `- ${unit.unit} r${unit.round}: ${parts.join(", ")}`
    }),
    "",
  ].join("\n")

/** The compaction note's last line: what the root does first. */
export const REREAD = 'Re-read your plan (plan.md in the run dir) and run `orchestrate({ action: "status" })` before any other action.'

/** What a compacted root that runs units is told: its status, and to re-read its plan and run status. Its rules are its agent's own. */
export const compactedNote = (status: string): string => [status, REREAD].join("\n\n")

/** The notice row the compaction note draws. */
export const COMPACTED_DESCRIPTION = "orchestrate: your run, after the compaction"
