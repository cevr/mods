// The `orchestrate` tool's domain, pure: its input (`OrchestrateInput`), its one description, which tells the
// loop `lane → implement → ready → land → verify`, the input rule (which fields each action takes), the rule that
// names a unit's workspace, and the words of every answer. The plugin (cmd/orchestrate/server.ts) runs it and keeps no
// state of a run: every answer is computed at the call from the run tables (the skill's status script, through the
// status plugin) and the base's workspace list (the rift RPC), so a restart or another root session gets
// the same answer. The work plugin makes and lands the workspaces; nothing here refuses a land for a batch rule.
import { Array as Arr, Match, Option, Predicate, Result, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { headsOf } from "./fleet.ts"
import { CLOSING } from "./heavy.ts"
import type { Run, RunUnit } from "./idle.ts"
import { normalizeState } from "./unit-log.ts"

/** The tool's name: a direct tool, its policy in the plugin's hooks. */
export const ORCHESTRATE = "orchestrate"

/** A verify of main is due after this many lands on it since the last one (`landsOf`)… */
export const VERIFY_EVERY = 5
/** …or once the last one is this old, with at least one land since. */
export const VERIFY_MAX_AGE_MS = 24 * 3_600_000

/** A lane's purpose is one line of at most this many characters. */
export const PURPOSE_MAX = 80

export const ACTIONS = ["status", "lane", "land", "verify"] as const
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
        "status: the run tables, each open unit's lane and the one next call. lane: the unit's workspace (made, or answered when it exists). land: the units named, or every ready unit with a lane. verify: a verifier's clean checkout and the subagent call that starts it.",
    }),
    unit: Schema.optional(Schema.String).annotate({ description: "lane: the unit, as its role calls name it (`implementor <unit> r1`)." }),
    run: Schema.optional(Schema.String).annotate({ description: "lane: the run, for the branch `<run>/<unit>`." }),
    branch: Schema.optional(Schema.String).annotate({ description: "lane: the branch, in place of `<run>/<unit>` or `feat/<unit>`." }),
    source: Schema.optional(Schema.String).annotate({ description: "lane: a directory of the repository whose base to use. Default: this session's directory." }),
    purpose: Schema.optional(Schema.String).annotate({
      description: `lane: the lane's one-line purpose, the outcome in plain words (at most ${PURPOSE_MAX} characters), as in "Land notices only when red". Kept as its branch's description.`,
    }),
    units: Schema.optional(Schema.Array(LandUnit)).annotate({
      description: "land: the units to land, by name, or { unit, path } to land the workspace at path as the unit. Default: every unit the run tables show ready that has a lane.",
    }),
    departs: Schema.optional(Schema.String).annotate({ description: "land: ignored; kept so an older call decodes." }),
    batch: Schema.optional(Schema.String).annotate({
      description: "verify: what the verifier is named for: `batch-<k>`, a unit, or `main-<sha>`. Default: main since the last verify, with its batch file written.",
    }),
    head: Schema.optional(Schema.String).annotate({ description: "verify: the commit to verify at. Default: origin's default branch head, read then." }),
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
  verify: ["units", "batch", "head"],
} as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }
export const REQUIRED = { status: [], lane: ["unit"], land: [], verify: [] } as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }

const ALL_FIELDS: ReadonlyArray<Field> = ["unit", "run", "branch", "source", "purpose", "units", "departs", "batch", "head"]

/** A unit's name: what a Rift's name and a role call's description can hold. A verify's name is one too. */
export const UNIT_NAME = /^[a-z0-9][a-z0-9._-]*$/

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

/** The land call: every ready unit with a lane with no `units`, else those named. */
export const landCallOf = (units: ReadonlyArray<LandUnit>): string =>
  callOf("land", Arr.match(units, { onEmpty: () => [], onNonEmpty: (named) => [["units", `[${named.map(unitLiteral).join(", ")}]`] as const] }))

/** The lane call for a unit. */
export const laneCallOf = (unit: string): string => callOf("lane", [["unit", quote(unit)]])

/** The verify call for a batch. */
export const verifyCallOf = (batch: string): string => callOf("verify", [["batch", quote(batch)]])

/** The verify call for one or more units (default: all awaiting-verify units with a lane). */
export const verifyUnitsCallOf = (units: ReadonlyArray<LandUnit>): string =>
  callOf("verify", Arr.match(units, { onEmpty: () => [], onNonEmpty: (named) => [["units", `[${named.map(unitLiteral).join(", ")}]`] as const] }))

/** The verify of main since the last verify. */
export const VERIFY_CALL = callOf("verify")

export const STATUS_CALL = callOf("status")

/** Each action's call that decodes, as a refusal names it. */
const EXAMPLES = {
  status: STATUS_CALL,
  lane: laneCallOf("<unit>"),
  land: landCallOf([]),
  verify: VERIFY_CALL,
} as const satisfies { readonly [A in Action]: string }

// ── The description ──

/** The steps of the loop, in order: each heads one paragraph of the description. */
export const STEP_ORDER = ["lane", "implement", "ready", "land", "verify"] as const

export const ORCHESTRATE_DESCRIPTION = [
  "The steps of an orchestrate run, for the root session that runs its units, in this order: lane → implement → ready → land → verify. Every answer is read at the call from the run tables (the units' log.md files, as the skill's status script derives them) and the base's workspaces, so a restart or another root session gets the same answer; status names the one next call.",
  `lane: ${callOf("lane", [["unit", quote("billing")], ["run", quote("pc")], ["purpose", quote("Bill each seat once")]])} makes the unit's workspace (an isolated copy-on-write copy of the base), named for the unit, on branch \`branch\` (\`<prefix>/<unit>\`), else \`<run>/<unit>\`, else \`feat/<unit>\`, with its one-line purpose. A lane that exists is answered, never made again by hand. One lane is one unit's, on one branch, for its life: a lane it made that now holds another unit's branch is refused; an older one only warns. Name a unit for its outcome in words, with no round and no run prefix. Each answer ends with the \`(lane: <path>)\` its implementor's description takes.`,
  'implement: a subagent call, not an action: subagent({ agent: "implementor", description: "implementor <unit> r1 — <purpose> (lane: <path>)", prompt, background: true }). Its start and its hand-back move the unit in its log.md.',
  "ready: the implementor's hand-back, `implementor <unit> r<N>: ready <request path>`, which the plugin writes to the unit's log.md when the implementor goes idle.",
  `land: ${landCallOf([])} lands every unit the run tables show ready that has a lane: their workspaces merged onto the default branch as one push, by their receipts, with one merge check. Name units to land those instead, or { unit, path } to land a workspace the plugin cannot name. A named unit that is not ready lands with a warning. A land does not wait for the deep run or the post-land step: they run in the background and wake you only when one fails or needs action: no notice means green.`,
  `verify: ${VERIFY_CALL} verifies main since the last verify, every ${VERIFY_EVERY} lands or ${VERIFY_MAX_AGE_MS / 3_600_000} h: it writes the batch file (base, head, the merges and units between them) into the run dir, makes the verifier's clean checkout, the workspace verify-<batch> detached at head (default: origin's default branch head, read then), and answers the one subagent call that starts it: subagent({ agent: "verifier", description: "verifier <batch> r1", prompt, background: true }). ${verifyCallOf("batch-7")} names a batch you wrote yourself.`,
  `status: ${STATUS_CALL} answers the run tables, each open unit's lane, and one next: line naming the call to make. Call it after a compaction, or whenever the next step is unclear. A land's and a status's answer start with a warning line when a verify is due.`,
  "A subagent never lanes, lands or verifies: the root does. The work tool is for a session that runs no units; in a root that runs units, lane replaces work's create and land replaces work's land.",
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

/** Why a call that passes the input rule names no unit: a lane's unit, or a verify's batch, that is no unit name. */
export const nameRefusal = (input: OrchestrateInput): Option.Option<string> => {
  const action = input.action
  if (action === "lane" && !UNIT_NAME.test(input.unit ?? ""))
    return Option.some(`orchestrate: ${quote(input.unit ?? "")} is no unit name: a unit is lowercase letters, digits, ., _ and -, as in ${EXAMPLES.lane}.`)
  if (action === "lane" && Option.exists(Option.fromUndefinedOr(input.branch), (branch) => baseOf(branch) !== input.unit))
    return Option.some(
      `orchestrate: branch ${quote(input.branch ?? "")} does not name unit ${input.unit}: a lane is one unit's, on one branch named for it, for its life. Name it <prefix>/${input.unit}: ${callOf("lane", [
        ["unit", quote(input.unit ?? "")],
        ["branch", quote(`${Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.branch?.split("/").slice(0, -1).join("/")), (prefix) => prefix !== ""), () => "feat")}/${input.unit}`)],
      ])}.`,
    )
  if (action === "lane" && Option.exists(Option.fromUndefinedOr(input.purpose), (purpose) => purpose.trim() === "" || purpose.includes("\n") || purpose.trim().length > PURPOSE_MAX))
    return Option.some(
      `orchestrate: a lane's purpose is one line of plain words, at most ${PURPOSE_MAX} characters, the outcome: ${callOf("lane", [
        ["unit", quote(input.unit ?? "")],
        ["purpose", quote("Land notices only when red")],
      ])}.`,
    )
  if (action === "verify" && Option.exists(Option.fromUndefinedOr(input.batch), (batch) => !UNIT_NAME.test(batch)))
    return Option.some(`orchestrate: ${quote(input.batch ?? "")} is no batch: name it batch-<k>, a unit or main-<sha>, as in ${EXAMPLES.verify}.`)
  return Option.none()
}

const takesOf = (action: Action): string =>
  Arr.match(FIELDS[action], { onEmpty: () => "no field", onNonEmpty: (fields) => fields.join(", ") })

/** A subagent's call of an action only the root makes. */
export const parentRefusal = (action: Action): string =>
  `orchestrate: ${action} is the root's: a subagent never lanes, lands or verifies. Hand back to the root, which does. ${STATUS_CALL} answers here.`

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
 * The workspaces a land and a verify make for themselves (the work mod's land.ts `INTEGRATION`, `POST_LAND`,
 * `ACCEPT`, and `verifyLaneOf`'s), never a unit's lane: by kind they are never flagged, detached or not.
 */
const INTERNAL = /^(?:verify-.+|integrate|post-land|land-accept)(?:-[2-9])?$/

/** Whether `lane` is a land's or a verify's own workspace. */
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
 * a land's or verify's own workspace.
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
 * land's or verify's own workspace.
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

/** The Rift a verify makes for a batch: `verify-<batch>`. */
export const verifyLaneOf = (batch: string): string => `verify-${batch}`

/** The Rift of `name` among `lanes`, by its last segment. */
export const laneNamed = (name: string, lanes: ReadonlyArray<Lane>): Option.Option<Lane> => Arr.findFirst(lanes, (lane) => baseOf(lane.path) === name)

/** Two Rifts read as one unit: never one picked; the call names them and the form that picks. */
export const lanesRefusal = (unit: string, lanes: ReadonlyArray<Lane>): string =>
  `orchestrate: ${lanes.length} workspaces read as ${unit}: ${lanes.map((lane) => lane.path).join(", ")}. Name the one to land: ${landCallOf([{ unit, path: "<its workspace>" }])}.`

// ── The run tables ──

/** A unit's state that ends it: it has nothing left to land or verify. */
const CLOSED = /^(merged|dropped|done)\b/

/** Whether a unit is open: its state does not end it. */
export const isOpen = (unit: RunUnit): boolean => !CLOSED.test(unit.state)

/** The state the run tables show for `unit`, from the first run that holds it (legacy `ready` normalized to `verify`). */
export const stateOf = (unit: string, runs: ReadonlyArray<Run>): Option.Option<string> =>
  Arr.findFirst(runs, (run) => Option.map(Arr.findFirst(run.units, (each) => each.unit === unit), (each) => normalizeState(each.state)))

/** The units the run tables show in `state`, once each, in the tables' order (legacy `ready` normalized to `verify`). */
const unitsIn = (runs: ReadonlyArray<Run>, state: string): ReadonlyArray<string> =>
  Arr.dedupe(runs.flatMap((run) => run.units.filter((unit) => normalizeState(unit.state) === state).map((unit) => unit.unit)))

/** The units that are ready with exactly one lane a land takes: what a land with no units lands. */
export const readyWithLane = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean): ReadonlyArray<string> =>
  unitsIn(runs, "ready").filter((unit) => kept(lanesOf(unit, lanes, workrift)).length === 1)

// ── The land ──

/** A land's Rifts, each with its unit, and the warnings its answer starts with; or why it does not run. */
export type Resolved = { readonly rifts: ReadonlyArray<UnitRift>; readonly warnings: ReadonlyArray<string> } | { readonly refused: string } | { readonly nothing: string }

/** The warning a land of a unit the run tables show in another state than `ready` starts with; it lands. */
export const warningOf = (unit: string, state: string): string => `orchestrate: warning: ${unit} is ${state}, not ready; landed as asked.`

/** What a land with no units answers when no unit is ready with a lane. */
export const nothingToLand = (runs: ReadonlyArray<Run>): string =>
  `orchestrate: no unit is ready with a lane, so nothing landed. Name the units to land: ${landCallOf(["<unit>"])}, or { unit, path } for a workspace the plugin cannot name.${Arr.match(unitsIn(runs, "ready"), { onEmpty: () => "", onNonEmpty: (ready) => ` Ready with no lane or two: ${ready.join(", ")}.` })}`

/** Two paths name one workspace: the same, trailing slashes aside. */
const samePath = (one: string, other: string): boolean => one.replace(/\/+$/, "") === other.replace(/\/+$/, "")

/**
 * The Rifts a land takes: `{ unit, path }` as given; a name, its one lane (none or two: the call names them and the
 * `{ unit, path }` form, never picks); no units, every unit the run tables show ready with one lane. A lane
 * `orchestrate lane` made that is off its branch is refused with the fix; an unmarked one off its name's branch lands,
 * with a warning, as before the one-lane rule. A named unit the run tables show in another state than `ready` lands
 * with a warning.
 */
export const resolveLand = (input: OrchestrateInput, runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean): Resolved => {
  const asked = Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.units), Arr.isReadonlyArrayNonEmpty), () => [])
  const strays = (rifts: ReadonlyArray<UnitRift>): ReadonlyArray<string> =>
    rifts.flatMap((rift) => Option.toArray(Option.flatMap(Arr.findFirst(lanes, (lane) => samePath(lane.path, rift.path)), (lane) => strayWarning(rift.unit, lane, workrift))))
  if (asked.length === 0) {
    const ready = readyWithLane(runs, lanes, workrift)
    if (ready.length === 0) return { nothing: nothingToLand(runs) }
    const rifts = ready.flatMap((unit) => kept(lanesOf(unit, lanes, workrift)).map((lane) => ({ unit, path: lane.path })))
    return { rifts, warnings: strays(rifts) }
  }
  const rifts: Array<UnitRift> = []
  for (const each of asked) {
    if (!Predicate.isString(each)) {
      // A workspace named by its path lands as given, unless it is a marked lane off its branch.
      const reused = Arr.findFirst(lanes, (lane) => samePath(lane.path, each.path) && Option.isSome(reusedOf(lane)))
      if (Option.isSome(reused)) return { refused: reusedRefusal(each.unit, reused.value) }
      rifts.push(each)
      continue
    }
    const found = lanesOf(each, lanes, workrift)
    const first = Arr.head(found)
    if (Option.isNone(first)) return { refused: `orchestrate: no workspace of the base reads as ${each}. Name its workspace: ${landCallOf([{ unit: each, path: "<its workspace>" }])}.` }
    const own = kept(found)
    const only = Arr.head(own)
    if (Option.isNone(only)) return { refused: reusedRefusal(each, first.value) }
    if (own.length > 1) return { refused: lanesRefusal(each, own) }
    rifts.push({ unit: each, path: only.value.path })
  }
  const warnings = rifts.flatMap((rift) => Option.toArray(Option.map(Option.filter(stateOf(rift.unit, runs), (state) => state !== "ready"), (state) => warningOf(rift.unit, state))))
  return { rifts, warnings: [...strays(rifts), ...warnings] }
}

// ── The answers ──

/** The description an implementor's call takes: `implementor <unit> r<N> — <purpose> (lane: <path>)`, the purpose left out when the lane has none. */
export const implementorDescriptionOf = (unit: string, round: number, lane: Lane): string =>
  `implementor ${unit} r${round}${Option.getOrElse(
    Option.map(Option.fromUndefinedOr(lane.purpose), (purpose) => ` — ${purpose}`),
    () => "",
  )} ${laneNote(lane.path)}`

/** The hint a lane with no purpose answers with: missing is allowed for one release. */
export const purposeHint = (unit: string): string =>
  `orchestrate: hint: lane ${unit} has no purpose. Give it one, the outcome in plain words (at most ${PURPOSE_MAX} characters): ${callOf("lane", [
    ["unit", quote(unit)],
    ["purpose", quote("<the outcome, in words>")],
  ])}. A lane with none is allowed for this release only.`

/**
 * A lane's answer: the naming warnings first, then the Rift, its branch, head and unsaved work, whether it was made,
 * its purpose (or the hint to give one), and the implementor's call and suffix last.
 */
export const laneAnswer = (unit: string, lane: Lane, made: boolean, warnings: ReadonlyArray<string> = []): string =>
  [
    ...warnings,
    `orchestrate: lane ${unit}: ${lane.path} · ${Option.getOrElse(Option.map(Option.fromUndefinedOr(lane.branch), (branch) => `branch ${branch}`), () => `detached at ${lane.head}`)} · head ${lane.head} · ${lane.state}${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    Option.match(Option.fromUndefinedOr(lane.purpose), { onNone: () => purposeHint(unit), onSome: (purpose) => `Purpose: ${purpose}` }),
    `Start its implementor: subagent({ agent: "implementor", description: ${quote(implementorDescriptionOf(unit, 1, lane))}, prompt, background: true }).`,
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
 * lane of the repository shares (a run or batch prefix: at least two others, the verify checkouts aside). None for a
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

/**
 * The lane path a description or a lane's answer names in its note: `(lane: <path>)`, or `(rift: <path>)` as
 * notes said before the rename (stored sessions and sessions in flight hold it); none without a note.
 */
export const lanePathOf = (text: string): Option.Option<string> => Option.fromNullishOr(/\((?:lane|rift): ([^)]+)\)/.exec(text)?.[1])

/**
 * The commit a land pushed, as the land's answer names it first (`Landed <n> workspace(s) as one push: <sha> …`, or
 * `Rift(s)` from a plugin before the words changed); none when it pushed nothing.
 */
export const pushedOf = (text: string): Option.Option<string> => Option.fromNullishOr(/^Landed \d+ (?:workspace|Rift)\(s\) as one push: ([0-9a-f]{7,40})\b/m.exec(text)?.[1])

/** The round the run tables show for `unit` (its log's, 1 when it shows none); none when no table holds it. */
export const roundIn = (unit: string, runs: ReadonlyArray<Run>): Option.Option<number> =>
  Arr.findFirst(runs, (run) =>
    Option.map(Arr.findFirst(run.units, (each) => each.unit === unit), (each) => Option.getOrElse(Option.filter(Option.map(Option.fromUndefinedOr(each.round), Number), (n) => Number.isInteger(n) && n > 0), () => 1)),
  )

/** A land's answer: its warnings, the work tool's land text, then the verify to make. */
export const landAnswer = (warnings: ReadonlyArray<string>, text: string): string => [...warnings, text, LAND_NEXT].join("\n")

/** A land's last line: the verify of main, when it is due. */
export const LAND_NEXT = `orchestrate: next: ${VERIFY_CALL} once a verify of main is due, at ${VERIFY_EVERY} lands or ${VERIFY_MAX_AGE_MS / 3_600_000} h after the last one (a warning line says when), then the subagent call it answers.`

/** How a verify's head was chosen. */
export type HeadChosen = "given" | "origin"

/** A verify's answer: its Rift at the commit, how the commit was chosen, and the subagent call to make last. */
export const verifyAnswer = (batch: string, lane: Lane, made: boolean, chosen: HeadChosen): string =>
  [
    `orchestrate: verify ${batch}: ${lane.path}, detached at ${lane.head} (${Match.value(chosen).pipe(
      Match.when("given", () => "the head you gave"),
      Match.orElse(() => "origin's default branch head, read now"),
    )})${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    `Start its verifier, in that checkout: subagent({ agent: "verifier", description: "verifier ${batch} r1", prompt, background: true }).`,
  ].join("\n")

/** A repository whose run tables hold no unit, as status answers it. */
export const NO_UNITS = `orchestrate: no run of this repository holds a unit; ${laneCallOf("<unit>")} starts one.`

/** The one next step: its line, and the call it names when it names one. */
export interface Next {
  readonly line: string
  readonly input: Option.Option<OrchestrateInput>
}

/**
 * The one next step, from the derived run tables, the lanes and the default branch since the last verify: a land of
 * the units ready with a lane; else the verify of main when it is due; else the wait for the units implementing;
 * else none.
 */
export const nextOf = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, since: Option.Option<MainSince> = Option.none(), now = 0): Next => {
  const ready = readyWithLane(runs, lanes, workrift)
  if (ready.length > 0) return { line: `next: ${landCallOf([])} (ready with a lane: ${ready.join(", ")}).`, input: Option.some({ action: "land" }) }
  const due = Option.filter(since, (each) => isDue(each, now))
  if (Option.isSome(due)) return { line: `next: ${VERIFY_CALL} (${landsWords(due.value.lands)} on ${due.value.branch} since the last verify).`, input: Option.some({ action: "verify" }) }
  const implementing = unitsIn(runs, "implement")
  if (implementing.length > 0) return { line: `next: wait for the hand-backs of ${implementing.join(", ")} (implementing).`, input: Option.none() }
  return { line: "next: none (no unit is ready with a lane or implementing, and no verify is due).", input: Option.none() }
}

/** The one next line (`nextOf`'s). */
export const nextLine = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, since: Option.Option<MainSince> = Option.none(), now = 0): string =>
  nextOf(runs, lanes, workrift, since, now).line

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

/** Status: the verify-due line when one is due, each run's units with their states and, for an open one, its lane; then the one next call. */
export const statusAnswer = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, since: Option.Option<MainSince> = Option.none(), now = 0): string => {
  const held = runs.filter((run) => run.units.length > 0)
  const due = Option.toArray(Option.flatMap(since, (each) => dueWarning(each, now)))
  // No open unit: a due verify is still the next call.
  if (held.length === 0) return [...due, NO_UNITS, ...due.map(() => nextLine([], [], workrift, since, now))].join("\n")
  return [
    ...due,
    ...held.flatMap((run) => [
      `orchestrate: run ${run.name}:`,
      ...run.units.map((unit) => [`- ${unit.unit}: ${unit.state}`, ...Arr.filter([unit], isOpen).map((open) => laneText(lanesOf(open.unit, lanes, workrift), workrift))].join(" · ")),
    ]),
    nextLine(held, lanes, workrift, since, now),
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

// ── Main since the last verify ──

/** A verify the run dirs record: its batch file, the head it names, and when its findings' verdict was written. */
export interface Verified {
  readonly file: string
  readonly head: string
  readonly at: number
}

/** A first-parent merge on the default branch: its commit, its first parent and its subject. */
export interface Merge {
  readonly sha: string
  readonly parent: string
  readonly subject: string
}

/** The default branch since the last verify: its name, the lands on it since (`landsOf`), and the base they count from. */
export interface MainSince {
  readonly branch: string
  readonly head: string
  readonly base: string
  readonly lands: number
  /** The last verify; none: none is recorded, and the base is the fifth first-parent merge before the head. */
  readonly last: Option.Option<Verified>
}

/** How many first-parent merges back the first verify starts, with none recorded. */
export const FIRST_VERIFY_BACK = VERIFY_EVERY

/**
 * Where the default branch's verify counts from: the last verified head; with none, the fifth first-parent merge
 * before the head (`newest` holds the head's newest merges, newest first, at least `FIRST_VERIFY_BACK + 1` when it
 * has them), else the first parent of the oldest one, else the head itself.
 */
export const verifyBaseOf = (head: string, last: Option.Option<Verified>, newest: ReadonlyArray<Merge>): string =>
  Option.match(last, {
    onSome: (verified) => verified.head,
    onNone: () =>
      Option.getOrElse(
        Option.orElse(
          Option.map(Arr.get(newest, FIRST_VERIFY_BACK), (merge) => merge.sha),
          () => Option.map(Arr.last(newest), (merge) => merge.parent),
        ),
        () => head,
      ),
  })

/** Whether a request's head (7 to 40 hex) is one of a range's commits (full names, `MainLine.between`). */
export const inRange = (commits: ReadonlyArray<string>, head: string): boolean => commits.some((commit) => commit.startsWith(head))

/**
 * The lands on the default branch since the last verify: the units whose request head the range holds, which counts a
 * fast-forward land (no merge commit) like a merge, or the first-parent merges when they are more (a land with no unit dir).
 */
export const landsOf = (merges: number, units: number): number => Math.max(merges, units)

/** Whether a verify of main is due: `VERIFY_EVERY` lands since the last one, or one land and the last is `VERIFY_MAX_AGE_MS` old. */
export const isDue = (since: MainSince, now: number): boolean =>
  since.lands >= VERIFY_EVERY || (since.lands >= 1 && Option.exists(since.last, (last) => now - last.at >= VERIFY_MAX_AGE_MS))

/** `count` and its noun, singular for one. */
const counted = (count: number, noun: string): string => `${count} ${noun}${"s".repeat(Number(count !== 1))}`

const mergesWords = (count: number): string => counted(count, "merge")

const landsWords = (count: number): string => counted(count, "land")

/** The line a land's and a status's answer start with when a verify is due; none when it is not. */
export const dueWarning = (since: MainSince, now: number): Option.Option<string> =>
  Option.liftPredicate(since, (each) => isDue(each, now)).pipe(
    Option.map(
      (due) =>
        `orchestrate: ${landsWords(due.lands)} on ${due.branch} since the last verify (${Option.match(due.last, {
          onNone: () => `none recorded; counted from ${due.base.slice(0, 7)}, the fifth merge back`,
          onSome: (last) => `${last.head.slice(0, 7)}, ${Math.floor(Math.max(0, now - last.at) / 3_600_000)} h ago`,
        })}): ${VERIFY_CALL}.`,
    ),
  )

// ── A unit's files ──

/** A unit's newest request and findings, as its dir holds them. */
export interface UnitFiles {
  readonly unit: string
  readonly dir: string
  readonly request: Option.Option<{ readonly round: number; readonly path: string; readonly head: Option.Option<string> }>
  readonly findings: Option.Option<{ readonly round: number; readonly path: string; readonly verdict: Option.Option<string> }>
}

/** The head commit a request names: `Head: <sha>`, or the right side of `<base>..<head>` (the skill's request.ts `headOf`). */
export const requestHeadOf = (request: string): Option.Option<string> =>
  Option.orElse(Option.fromNullishOr(/\bhead\b[^\n]*?\b([0-9a-f]{7,40})\b/i.exec(request)?.[1]), () =>
    Option.fromNullishOr(/\b[0-9a-f]{7,40}\.\.([0-9a-f]{7,40})\b/.exec(request)?.[1]),
  )

/** The verdict a findings file's first non-blank line states, lowercased (the skill's status.ts `verdictOf`). */
export const findingsVerdictOf = (text: string): Option.Option<string> =>
  Option.map(Option.fromNullishOr(/\b(pass|issues|accepted|changes|stuck)\b/i.exec(Option.getOrElse(Arr.findFirst(text.split("\n"), (line) => line.trim() !== ""), () => ""))?.[1]), (verdict) => SKILL_VERDICTS[verdict.toLowerCase()] ?? verdict.toLowerCase())

/** The skill's verifier words as the record's verdicts. */
const SKILL_VERDICTS: Readonly<Record<string, string>> = Object.freeze({ pass: "accepted", issues: "changes" })

/** Whether a verifier's findings hold a verdict line: `verifier <batch> r<N>: <verdict>`, `Verdict: <verdict>`, or the verdict alone. */
export const holdsVerdict = (text: string): boolean => /^[\s>*#`_-]*(?:verifier\s+\S+\s+r\d+:\s*|verdict:\s*)?[*`_]*(pass|issues|accepted|changes|stuck)\b/im.test(text)

/** The head a batch file names: its `Head: <sha>`, else the dotfiles commit of its `Heads:` line as the fleet reads it (fleet.ts `headsOf`). */
export const batchHeadOf = (text: string): Option.Option<string> =>
  Option.orElse(Option.fromNullishOr(/\bHead: ([0-9a-f]{7,40})\b/.exec(text)?.[1]), () => Option.map(Result.getSuccess(headsOf(text)), (heads) => heads.dotfiles))

/** The newest `round-N-<kind>.md` among a unit dir's file names: its round and name. */
export const newestRound = (names: ReadonlyArray<string>, kind: "request" | "findings"): Option.Option<{ readonly round: number; readonly name: string }> => {
  const pattern = new RegExp(`^round-(\\d+)-${kind}\\.md$`)
  return Arr.reduce(names, Option.none<{ readonly round: number; readonly name: string }>(), (found, name) =>
    Option.match(Option.fromNullishOr(pattern.exec(name)?.[1]), {
      onNone: () => found,
      onSome: (round) => Option.orElse(Option.filter(found, (each) => each.round >= Number(round)), () => Option.some({ round: Number(round), name })),
    }),
  )
}

/** Whether a file name is a batch file: `batch-*.md`, not its findings. */
export const isBatchFile = (name: string): boolean => /^batch-.+\.md$/.test(name) && !name.endsWith("-findings.md")

/**
 * Whether a path under a run dir (relative, `/`-separated) is where a batch file is written: `verify-*\/batch-*.md`, as a
 * verify of main writes it, or `batch-<k>.md` in the run dir itself, as the skill's batch mode writes it.
 */
export const isBatchPlace = (relative: string): boolean => {
  const parts = relative.split("/")
  const name = Option.getOrElse(Arr.last(parts), () => "")
  return isBatchFile(name) && (parts.length === 1 || (parts.length === 2 && Option.exists(Arr.head(parts), (dir) => dir.startsWith("verify-"))))
}

/** The findings file beside a batch file. */
export const findingsBeside = (batch: string): string => batch.replace(/\.md$/, "-findings.md")

/** The newest of the verifies, by when their verdict was written. */
export const newestVerified = (verifies: ReadonlyArray<Verified>): Option.Option<Verified> =>
  Arr.reduce(verifies, Option.none<Verified>(), (found, each) => Option.orElse(Option.filter(found, (best) => best.at >= each.at), () => Option.some(each)))

/** The `changes` verdict a land of the unit leaves open: its newest findings say `changes` and are not older than its newest request. */
export const openChanges = (files: UnitFiles): Option.Option<string> =>
  Option.flatMap(files.findings, (findings) =>
    Option.liftPredicate(
      findings.path,
      () => Option.contains(findings.verdict, "changes") && findings.round >= Option.getOrElse(Option.map(files.request, (request) => request.round), () => 0),
    ),
  )

/** The warning a land of a unit with a `changes` verdict open starts with; it lands. */
export const changesWarningOf = (unit: string, round: number, path: string): string =>
  `orchestrate: warning: ${unit} lands with r${round}'s changes verdict open (${path}).`

/** The land's warnings for the open `changes` verdicts of the units' files. */
export const changesWarnings = (files: ReadonlyArray<UnitFiles>): ReadonlyArray<string> =>
  files.flatMap((each) =>
    Option.toArray(
      Option.flatMap(openChanges(each), (path) => Option.map(each.findings, (findings) => changesWarningOf(each.unit, findings.round, path))),
    ),
  )

// ── A verify of main ──

/** The batch a verify of main at `head` is: `batch-main-<short head>`, its verifier `verifier batch-main-<short> r1`. */
export const mainVerifyName = (head: string): string => `batch-main-${head.slice(0, 7)}`

/** A unit a verify's range holds: its dir, the round of its request, its spec and its request. */
export interface RangeUnit {
  readonly unit: string
  readonly dir: string
  readonly round: number
  readonly spec: string
  readonly request: string
}

/** What a verify of main covers: its name, base and head (full), the merges between them, its units, and the fleet's heads when set. */
export interface MainBatch {
  readonly name: string
  readonly base: string
  readonly head: string
  /** How the base was chosen: the last verified head, or the fifth merge back with none recorded. */
  readonly last: Option.Option<Verified>
  readonly merges: ReadonlyArray<Merge>
  readonly units: ReadonlyArray<RangeUnit>
  readonly heads: Option.Option<{ readonly dotfiles: string; readonly fork: string }>
}

/**
 * The batch file a verify of main writes: `<run dir>/verify-main-<short>/batch-main-<short>.md`, the `<batch>.md` beside its
 * findings that git/fleet.ts `batchFileOf` reads when the verdict is accepted.
 */
export const mainBatchPathOf = (runDir: string, name: string): string => `${runDir.replace(/\/+$/, "")}/verify-${name.replace(/^batch-/, "")}/${name}.md`

/** The findings its verifier writes beside it. */
export const mainFindingsPathOf = (batchFile: string): string => batchFile.replace(/\.md$/, "-findings.md")

/** The batch file's text: `Base:` and `Head:` full, the fleet's `Heads:` line when set, the merges between them, and each unit in the range. */
export const mainBatchText = (batch: MainBatch): string =>
  [
    `# ${batch.name}`,
    "",
    `Base: ${batch.base}`,
    `Head: ${batch.head}`,
    ...Option.toArray(Option.map(batch.heads, (heads) => `Heads: dotfiles=${heads.dotfiles} fork=${heads.fork}`)),
    "",
    Option.match(batch.last, {
      onSome: (last) => `The base is the last verified head (${last.file}).`,
      onNone: () => "No verify is recorded in the run dirs: the base is the fifth first-parent merge before the head.",
    }),
    "",
    `## Merges (${batch.merges.length}, first parent, newest first)`,
    "",
    ...Arr.match(batch.merges, { onEmpty: () => ["- none"], onNonEmpty: (merges) => merges.map((merge) => `- ${merge.sha.slice(0, 10)} ${merge.subject}`) }),
    "",
    `## Units (${batch.units.length})`,
    "",
    ...Arr.match(batch.units, {
      onEmpty: () => ["- none: no unit's request head is in the range"],
      onNonEmpty: (units) => units.map((unit) => `- ${unit.unit} r${unit.round}: unit dir ${unit.dir}, spec ${unit.spec}, request ${unit.request}`),
    }),
    "",
  ].join("\n")

/**
 * The run dir a verify of main writes into: the one that holds a unit in its range; with none or several, the first
 * run kept outside a checkout's `tmp/orchestrate` (an `orchestrate.dir`), else the first run.
 */
export const mainRunDirOf = (runDirs: ReadonlyArray<string>, units: ReadonlyArray<RangeUnit>): Option.Option<string> => {
  const holding = runDirs.filter((dir) => units.some((unit) => unit.dir.startsWith(`${dir.replace(/\/+$/, "")}/`)))
  if (holding.length === 1) return Arr.head(holding)
  return Option.orElse(
    Arr.findFirst(runDirs, (dir) => !dir.includes("/tmp/orchestrate/")),
    () => Arr.head(runDirs),
  )
}

/** A verify of main's answer: what it covers, where its batch file is, its Rift, and the one subagent call last. */
export const mainVerifyAnswer = (batch: MainBatch, file: Option.Option<string>, lane: Lane, made: boolean, chosen: HeadChosen): string =>
  [
    `orchestrate: verify ${batch.name}: main ${batch.base.slice(0, 7)}..${batch.head.slice(0, 7)} (${Option.match(batch.last, {
      onSome: (last) => `since the last verified head, ${last.file}`,
      onNone: () => "no verify recorded: from the fifth first-parent merge before the head",
    })}), ${mergesWords(batch.merges.length)}, ${counted(batch.units.length, "unit")}.`,
    Option.match(file, {
      onSome: (path) => `Batch file written: ${path}.`,
      onNone: () => "No run dir is known, so no batch file was written; the verifier reads the range above.",
    }),
    `Its checkout: ${lane.path}, detached at ${lane.head} (${Match.value(chosen).pipe(
      Match.when("given", () => "the head you gave"),
      Match.orElse(() => "origin's default branch head, read now"),
    )})${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    `Start its verifier, in that checkout: subagent({ agent: "verifier", description: "verifier ${batch.name} r1", prompt: ${quote(
      Option.match(file, {
        onSome: (path) => `Verify ${batch.name}: the batch file ${path}. Write your findings beside it, ${mainFindingsPathOf(path)}. ${CLOSING}`,
        onNone: () => `Verify ${batch.name}: main ${batch.base}..${batch.head}. ${CLOSING}`,
      }),
    )}, background: true }).`,
  ].join("\n")

// ── Candidate verify & per-unit verdicts ──

/** One row of a findings file's verdict table: `| <unit> | r<N> | <verdict> |`. */
export interface FindingsRow {
  readonly unit: string
  readonly round: number
  readonly verdict: string
}

/** A findings file's verdict table, one row per unit: `| <unit> (…) | r<N> or <N> | <verdict> … |`. */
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

/** One unit entry in a candidate batch file: its name, round, and verified lane head. */
export interface BatchUnit {
  readonly unit: string
  readonly round: number
  readonly head: string
}

/** The units and heads a candidate batch file records (`- <unit> r<N>: head <sha>...`). */
export const batchUnitsOf = (text: string): ReadonlyArray<BatchUnit> =>
  text.split("\n").flatMap((line) =>
    Option.toArray(
      Option.map(Option.fromNullishOr(/^-\s+([a-z0-9][a-z0-9._-]*)\s+r(\d+):\s+head\s+([0-9a-f]{7,40})\b/i.exec(line.trim())), ([, unit = "", round = "1", head = ""]) => ({
        unit,
        round: Number(round),
        head: head.toLowerCase(),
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

/** An accepted verdict for one unit at its lane head, as recorded by a batch file and its findings. */
export interface AcceptedVerdict {
  readonly batch: string
  readonly batchFile: string
  readonly findingsFile: string
  readonly unit: string
  readonly head: string
  readonly at: number
}

/** One verdict observation for a unit (from a batch's findings or a unit's own findings file). */
export interface UnitVerdictSeen {
  readonly batch: string
  readonly batchFile: string
  readonly findingsFile: string
  readonly unit: string
  readonly head: Option.Option<string>
  readonly verdict: string
  readonly at: number
}

/** Extracts each unit's verdict observation from one (batch file, findings file) pair. */
export const verdictsInBatch = (batchFile: string, batchText: string, findingsFile: string, findingsText: string, at: number): ReadonlyArray<UnitVerdictSeen> => {
  const listed = batchUnitsOf(batchText)
  if (listed.length === 0) return []
  const batch = baseOf(batchFile).replace(/\.md$/, "")
  const rows = findingsRowsOf(findingsText)
  if (rows.length > 0) {
    return listed.flatMap((entry) =>
      Option.toArray(
        Option.map(
          Arr.findFirst(rows, (row) => row.unit === entry.unit),
          (row): UnitVerdictSeen => ({ batch, batchFile, findingsFile, unit: entry.unit, head: Option.some(entry.head), verdict: row.verdict, at }),
        ),
      ),
    )
  }
  return Option.match(findingsVerdictOf(findingsText), {
    onNone: (): ReadonlyArray<UnitVerdictSeen> => [],
    onSome: (verdict) => listed.map((entry): UnitVerdictSeen => ({ batch, batchFile, findingsFile, unit: entry.unit, head: Option.some(entry.head), verdict, at })),
  })
}

/**
 * The newest accepted verdict for `unit` matching `head`, when no newer `changes` or `stuck` verdict supersedes it.
 */
export const acceptedVerdictAt = (verdicts: ReadonlyArray<UnitVerdictSeen>, unit: string, head: string): Option.Option<AcceptedVerdict> => {
  const ours = verdicts.filter((each) => each.unit === unit)
  const newest = Arr.reduce(
    ours.filter((each) => each.verdict === "accepted" && Option.exists(each.head, (recorded) => headMatches(recorded, head))),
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
      batchFile: found.batchFile,
      findingsFile: found.findingsFile,
      unit: found.unit,
      head: recorded,
      at: found.at,
    }))
  })
}

/** A unit with its resolved lane for candidate verify. */
export interface VerifyUnit {
  readonly unit: string
  readonly lane: Lane
}

/** A unit in a candidate batch file: its round, lane head, and optional run files. */
export interface CandidateBatchUnit {
  readonly unit: string
  readonly round: number
  readonly head: string
  readonly dir: Option.Option<string>
  readonly spec: Option.Option<string>
  readonly request: Option.Option<string>
}

/** A candidate verify batch: base commit, merged candidate head, included units, and optional fleet heads. */
export interface CandidateBatch {
  readonly name: string
  readonly base: string
  readonly head: string
  readonly units: ReadonlyArray<CandidateBatchUnit>
  readonly heads: Option.Option<{ readonly dotfiles: string; readonly fork: string }>
}

/** FNV-1a 32-bit hash as 7 lowercase hex chars for deterministic multi-unit candidate batch names. */
const shortDigest = (text: string): string =>
  Arr.reduce(Array.from(text), 0x811c9dc5, (hash, char) => Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0)
    .toString(16)
    .padStart(8, "0")
    .slice(0, 7)

/** Deterministic batch name for a candidate verify: `batch-<unit>-<head[:7]>` for one unit, `batch-cand-<7hex>` for several. */
export const candidateBatchName = (units: ReadonlyArray<{ readonly unit: string; readonly lane: Lane }>, base: string): string => {
  const first = Arr.head(units)
  if (units.length === 1 && Option.isSome(first)) return `batch-${first.value.unit}-${first.value.lane.head.slice(0, 7)}`
  const key = [base, ...units.map((each) => `${each.unit}:${each.lane.head}`).toSorted()].join("\n")
  return `batch-cand-${shortDigest(key)}`
}

/** Normalized batch file name: always starts with `batch-` so `isBatchFile` / `isBatchPlace` always find it. */
const batchFileName = (name: string): string => {
  if (name.startsWith("batch-")) return name
  return `batch-${name}`
}

/** The candidate batch file path under `runDir`: `<runDir>/verify-<slug>/<batchFileName>.md`. */
export const candidateBatchPathOf = (runDir: string, name: string): string =>
  `${runDir.replace(/\/+$/, "")}/verify-${name.replace(/^batch-/, "")}/${batchFileName(name)}.md`

/** The findings file beside a candidate batch file. */
export const candidateFindingsPathOf = (batchFile: string): string => findingsBeside(batchFile)

/** The candidate batch file's markdown text: Base, Head, optional Heads, and each unit's verified lane head. */
export const candidateBatchText = (batch: CandidateBatch): string =>
  [
    `# ${batch.name}`,
    "",
    `Base: ${batch.base}`,
    `Head: ${batch.head}`,
    ...Option.toArray(Option.map(batch.heads, (heads) => `Heads: dotfiles=${heads.dotfiles} fork=${heads.fork}`)),
    "",
    `## Units (${batch.units.length})`,
    "",
    ...batch.units.map((unit) => {
      const parts = [
        `head ${unit.head}`,
        ...Option.toArray(Option.map(unit.dir, (dir) => `unit dir ${dir}`)),
        ...Option.toArray(Option.map(unit.spec, (spec) => `spec ${spec}`)),
        ...Option.toArray(Option.map(unit.request, (request) => `request ${request}`)),
      ]
      return `- ${unit.unit} r${unit.round}: ${parts.join(", ")}`
    }),
    "",
  ].join("\n")

/** The run dir a candidate batch writes into: the one holding its units, else the first run dir outside tmp/orchestrate, else the first. */
export const candidateRunDirOf = (runDirs: ReadonlyArray<string>, units: ReadonlyArray<CandidateBatchUnit>): Option.Option<string> => {
  const unitDirs = Arr.getSomes(units.map((unit) => unit.dir))
  const holding = runDirs.filter((dir) => unitDirs.some((unitDir) => unitDir.startsWith(`${dir.replace(/\/+$/, "")}/`)))
  if (holding.length === 1) return Arr.head(holding)
  return Option.orElse(
    Arr.findFirst(runDirs, (dir) => !dir.includes("/tmp/orchestrate/")),
    () => Arr.head(runDirs),
  )
}

/** A candidate verify's answer: base, units, candidate head, batch file, checkout, and verifier subagent call. */
export const candidateVerifyAnswer = (batch: CandidateBatch, file: Option.Option<string>, lane: Lane, made: boolean, chosen: HeadChosen): string =>
  [
    `orchestrate: verify ${batch.name}: candidate ${batch.base.slice(0, 7)} + ${counted(batch.units.length, "unit")} (${batch.units.map((u) => u.unit).join(", ")}) → ${batch.head.slice(0, 7)}.`,
    Option.match(file, {
      onSome: (path) => `Batch file written: ${path}.`,
      onNone: () => "No run dir is known, so no batch file was written; the verifier reads the candidate above.",
    }),
    `Its checkout: ${lane.path}, detached at ${lane.head} (${Match.value(chosen).pipe(
      Match.when("given", () => "base from the head you gave"),
      Match.orElse(() => "base from origin's default branch head, read now"),
    )})${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    `Start its verifier, in that checkout: subagent({ agent: "verifier", description: "verifier ${batch.name} r1", prompt: ${quote(
      Option.match(file, {
        onSome: (path) => `Verify ${batch.name}: the batch file ${path}. Write your findings beside it, ${candidateFindingsPathOf(path)}. ${CLOSING}`,
        onNone: () => `Verify ${batch.name}: candidate ${batch.head} (${batch.units.map((u) => `${u.unit} ${u.head.slice(0, 7)}`).join(", ")}). ${CLOSING}`,
      }),
    )}, background: true }).`,
  ].join("\n")

/** Units in `verify` (including legacy `ready`) with exactly one kept lane that do not yet have an accepted verdict at their lane head. */
export const awaitingVerifyWithLane = (
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
): ReadonlyArray<string> =>
  unitsIn(runs, "verify").filter((unit) => {
    const own = kept(lanesOf(unit, lanes, workrift))
    return own.length === 1 && !accepted.has(unit)
  })

/** What `resolveVerify` decides: candidate units to merge, a raw manual batch checkout, a refusal, or nothing awaiting verify. */
export type ResolvedVerify =
  | { readonly units: ReadonlyArray<VerifyUnit> }
  | { readonly rawBatch: string }
  | { readonly refused: string }
  | { readonly nothing: string }

/** Resolves the units for `orchestrate verify`: named units, else all awaiting-verify units with a lane. */
export const resolveVerify = (
  input: OrchestrateInput,
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
): ResolvedVerify => {
  const asked = Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.units), Arr.isReadonlyArrayNonEmpty), () => [])
  if (asked.length === 0) {
    const waiting = awaitingVerifyWithLane(runs, lanes, workrift, accepted)
    if (waiting.length === 0) {
      return Option.match(Option.fromUndefinedOr(input.batch), {
        onSome: (batch): ResolvedVerify => ({ rawBatch: batch }),
        onNone: (): ResolvedVerify => ({
          nothing: `orchestrate: no unit is awaiting verify with a lane, so no candidate was built. Name the units to verify: ${verifyUnitsCallOf(["<unit>"])}.`,
        }),
      })
    }
    const units = waiting.flatMap((unit) => kept(lanesOf(unit, lanes, workrift)).map((lane): VerifyUnit => ({ unit, lane })))
    return { units }
  }
  const units: Array<VerifyUnit> = []
  for (const each of asked) {
    if (!Predicate.isString(each)) {
      const found = Arr.findFirst(lanes, (lane) => samePath(lane.path, each.path))
      if (Option.isNone(found)) return { refused: `orchestrate: no workspace at ${each.path} reads for ${each.unit}.` }
      if (Option.isSome(reusedOf(found.value))) return { refused: reusedRefusal(each.unit, found.value) }
      units.push({ unit: each.unit, lane: found.value })
      continue
    }
    const found = lanesOf(each, lanes, workrift)
    const first = Arr.head(found)
    if (Option.isNone(first)) return { refused: `orchestrate: no workspace of the base reads as ${each}. Name its workspace: ${verifyUnitsCallOf([{ unit: each, path: "<its workspace>" }])}.` }
    const own = kept(found)
    const only = Arr.head(own)
    if (Option.isNone(only)) return { refused: reusedRefusal(each, first.value) }
    if (own.length > 1) return { refused: lanesRefusal(each, own) }
    units.push({ unit: each, lane: only.value })
  }
  return { units }
}

/** What a compacted root that runs units is told: its status, and to re-read the skill and its plan. */
export const compactedNote = (status: string): string =>
  [status, "Re-read ~/.claude/skills/orchestrate/SKILL.md and protocol.md, and your plan, before any other action."].join("\n\n")

/** The notice row the compaction note draws. */
export const COMPACTED_DESCRIPTION = "orchestrate: your run, after the compaction"
