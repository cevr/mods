// The `orchestrate` tool's domain, pure: its input (`OrchestrateInput`), its one description, which tells the
// loop `lane → implement → verify → land`, the input rule (which fields each action takes), the rule that
// names a unit's workspace, and the words of every answer. The plugin (cmd/orchestrate/server.ts) runs it and keeps no
// state of a run: every answer is computed at the call from the run tables (through the status plugin), the run's
// documents and verifications on the host's ledger (ledger/run-docs.ts), and the base's workspace list (the rift RPC), so a restart or another
// root session gets the same answer. `verify` builds a candidate checkout from main + lane heads; `land` refuses any
// unit without an accepted verdict at its current lane head, and otherwise merges and pushes.
import { Array as Arr, Match, Option, Predicate, Result, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { headsOf } from "./fleet.ts"
import { CLOSING } from "./heavy.ts"
import type { Run, RunUnit } from "./idle.ts"
import { normalizeState } from "./idle.ts"
import { REPOSITORY_RUN } from "./record.ts"
import { batchFindingsName, roundOf } from "./run-docs.ts"
import type { LaneBaseSync } from "./service.ts"

/** The tool's name: a direct tool, its policy in the plugin's hooks. */
export const ORCHESTRATE = "orchestrate"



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
        "status: the run tables, each open unit's lane and the one next call. lane: the unit's workspace (made, or answered when it exists). verify: a candidate checkout merging main with the named (default: awaiting-verify) units' lane heads and the subagent call that starts its verifier. land: merge and push the named (default: accepted-at-head) units; refuses any unit without an accepted verdict at its current lane head.",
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
        "verify / land: the units by name, or { unit, path }. For verify, default is every awaiting-verify unit with a lane; for land, default is every unit with an accepted verdict at its current lane head.",
    }),
    departs: Schema.optional(Schema.String).annotate({ description: "land: ignored; kept so an older call decodes." }),
    batch: Schema.optional(Schema.String).annotate({
      description: "verify: optional batch name (`batch-<k>` or a unit slug). Default: derived from the candidate units and lane heads.",
    }),
    head: Schema.optional(Schema.String).annotate({ description: "verify: the base commit to merge candidate lanes onto. Default: origin's default branch head, read then." }),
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

/** A unit's name: what a Rift's name and a role call's step can hold. A verify's name is one too. */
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
export const STEP_ORDER = ["lane", "implement", "verify", "land"] as const

export const ORCHESTRATE_DESCRIPTION = [
  "The steps of an orchestrate run, for the root session that runs its units, in this order: lane → implement → verify → land. Every answer is read at the call from the run tables, the run's records (each unit's moves, the run's documents, its batches and their verdicts) and the base's workspaces, so a restart or another root session gets the same answer; status names the one next call.",
  `lane: ${callOf("lane", [["unit", quote("billing")], ["run", quote("pc")], ["purpose", quote("Bill each seat once")]])} makes the unit's workspace (an isolated copy-on-write copy of the base), named for the unit, on branch \`branch\` (\`<prefix>/<unit>\`), else \`<run>/<unit>\`, else \`feat/<unit>\`, with its one-line purpose. A lane that exists is answered, never made again by hand. One lane is one unit's, on one branch, for its life: a lane it made that now holds another unit's branch is refused; an older one only warns. Name a unit for its outcome in words, with no round and no run prefix. Each answer ends with the subagent call that starts its implementor, its \`step\` filled in.`,
  'implement: a subagent call, not an action: subagent({ agent: "implementor", step: { run: "<run>", unit: "<unit>", round: 1 }, description: "<purpose> (lane: <path>)", prompt, background: true }). `step` says which unit of which run it works on and in which round, and an implementor or a verifier without it is refused; the description is free text for people. Its start moves the unit to implement and its hand-back moves the unit directly to verify; a planner stays outside the loop.',
  `verify: ${VERIFY_CALL} (or ${verifyUnitsCallOf(["billing"])}) builds a candidate checkout (\`verify-<batch>\`) by merging origin's default branch head (or \`head\`) with the named (default: all awaiting-verify) units' lane heads, records the batch, its brief listing each unit's verified lane head, and answers the subagent call that starts its verifier: subagent({ agent: "verifier", step: { run: "<run>", unit: "<batch>", round: 1 }, description: "verify <batch>", prompt, background: true }). A verifier's \`changes\` moves the unit back to implement at the next round; \`accepted\` records the verdict at that head.`,
  `land: land means merged to main and pushed. ${landCallOf([])} merges and pushes every unit with an accepted verdict at its current lane head; ${landCallOf(["billing", "auth"])} lands those named (\`{ unit, path }\` picks a workspace by path). Any unit without an accepted verdict at its current lane head (unverified, \`changes\`, or new commits after verify) is refused and pointed at verify. A land does not wait for the deep run or the post-land step: they run in the background and wake you only when one fails or needs action: no notice means green.`,
  `status: ${STATUS_CALL} answers the run tables, each open unit's lane, and one next: line naming the call to make. Call it after a compaction, or whenever the next step is unclear.`,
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

/** Why a call that passes the input rule names no unit: a lane's unit, or a verify's batch, that is no unit name. */
export const nameRefusal = (input: OrchestrateInput): Option.Option<string> => {
  if (input.action === "lane") return laneNameRefusal(input)
  if (input.action === "verify" && Option.exists(Option.fromUndefinedOr(input.batch), (batch) => !UNIT_NAME.test(batch)))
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

/** Units in `verify` (including legacy `ready`) with exactly one kept lane AND an accepted verdict at their current lane head. */
export const acceptedWithLane = (
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
): ReadonlyArray<string> =>
  unitsIn(runs, "verify").filter((unit) => {
    const own = kept(lanesOf(unit, lanes, workrift))
    const only = Arr.head(own)
    if (own.length !== 1 || Option.isNone(only)) return false
    const verdict = Option.fromUndefinedOr(accepted.get(unit))
    return Option.exists(verdict, (found) => headMatches(found.head, only.value.head))
  })

// ── The land ──

/** A land's Rifts, each with its unit, and the warnings its answer starts with; or why it does not run. */
export type Resolved =
  | { readonly rifts: ReadonlyArray<UnitRift>; readonly warnings: ReadonlyArray<string> }
  | { readonly refused: string }
  | { readonly unverified: ReadonlyArray<Unverified> }
  | { readonly nothing: string }

/** A unit a land refuses for want of an accepted verdict at its lane's head (none: the lane did not read). */
export interface Unverified {
  readonly unit: LandUnit
  readonly head: Option.Option<string>
}

/** A land refused because main moved since the unit's batch built its candidate: the candidate no longer fast-forwards. */
export const movedMainRefusal = (unit: string, batch: string, base: string, tip: Option.Option<string>): string =>
  `orchestrate: cannot land ${unit}: main moved since ${batch} was verified (built on ${base.slice(0, 7)}, main is ${Option.match(tip, { onNone: () => "unread", onSome: (head) => head.slice(0, 7) })}), so its candidate no longer fast-forwards. Verify again: ${verifyUnitsCallOf([unit])}.`

/** A land refused because the candidate its batch accepted is in no checkout any more, or the lane would not move to it. */
export const candidateGoneRefusal = (unit: string, batch: string, head: string): string =>
  `orchestrate: cannot land ${unit}: the candidate ${head.slice(0, 7)} that ${batch} accepted is in no verify checkout, or ${unit}'s lane does not fast-forward to it. Verify again: ${verifyUnitsCallOf([unit])}.`

/** The rift RPC gave no answer this plugin reads: the cause's own words, then where the work plugin should be. */
export const riftUnanswered = (cause: { readonly message: string }): string =>
  `orchestrate: the work plugin did not answer over the rift RPC (${cause.message}); it is loaded with this plugin in every location.`

/** A lane a land moved forward to its batch's candidate: the unit, the lane, and the heads it moved from and to. */
export interface LaneMoved {
  readonly unit: string
  readonly lane: string
  readonly from: string
  readonly to: string
  readonly batch: string
}

/** A move a land made, in words: what moved where, kept whatever comes after it. */
export const laneMovedLine = (moved: LaneMoved): string =>
  `orchestrate: moved ${moved.unit}'s lane ${moved.lane} from ${moved.from.slice(0, 7)} to ${moved.to.slice(0, 7)}, the candidate ${moved.batch} accepted.`

/** A lock file git found in a lane: its path, whether it is empty, and whether a running process has it open. */
export interface LockFound {
  readonly path: string
  readonly empty: boolean
  readonly held: "yes" | "no" | "unknown"
}

/** What to do about a lock git found in a lane: a stale one (empty, no process has it open) cleared by its one command. */
export const lockAdvice = (lock: LockFound, lane: string): string =>
  Match.value(lock).pipe(
    Match.when({ held: "yes" }, () => `A running process has ${lock.path} open: let it finish, then land again.`),
    Match.when({ held: "no", empty: true }, () => `${lock.path} is empty and no process has it open, so it is stale (left by a git that stopped). Clear it, then land again: rm '${lock.path}'`),
    Match.when({ held: "no" }, () => `${lock.path} holds a half-written index and no process has it open: a git stopped while writing it. Check ${lane} (git status), then clear it and land again: rm '${lock.path}'`),
    Match.orElse(() => `Whether a process has ${lock.path} open could not be read (lsof did not run). If no git runs in ${lane}, clear it, then land again: rm '${lock.path}'`),
  )

/** A land refused because a lane would not move to its candidate: git's step and its own words, and what to do about a lock in the way. */
export const laneStuckRefusal = (unit: string, batch: string, head: string, stuck: { readonly lane: string; readonly step: string; readonly said: string }, lock: Option.Option<LockFound>): string =>
  [
    `orchestrate: cannot land ${unit}: moving its lane ${stuck.lane} to the candidate ${head.slice(0, 7)} that ${batch} accepted stopped at \`${stuck.step}\`, which said:`,
    stuck.said,
    ...Option.toArray(Option.map(lock, (found) => lockAdvice(found, stuck.lane))),
    `The verdict stands: no verify is needed for this.`,
  ].join("\n")

/** What a land with no units answers when no unit is awaiting verify or accepted with a lane. */
export const nothingToLand = (runs: ReadonlyArray<Run>): string =>
  `orchestrate: no unit has an accepted verdict at its current lane head, so nothing landed. Verify units first: ${VERIFY_CALL}.${Arr.match(unitsIn(runs, "verify"), { onEmpty: () => "", onNonEmpty: (waiting) => ` In verify with no lane or two: ${waiting.join(", ")}.` })}`

/** Two paths name one workspace: the same, trailing slashes aside. */
const samePath = (one: string, other: string): boolean => one.replace(/\/+$/, "") === other.replace(/\/+$/, "")

/** Whether `unit` at `lane` holds an accepted verdict matching `lane.head`. */
const isAcceptedAtLane = (unit: string, lane: Option.Option<Lane>, accepted: ReadonlyMap<string, AcceptedVerdict>): boolean =>
  Option.exists(
    Option.all({ lane, verdict: Option.fromUndefinedOr(accepted.get(unit)) }),
    ({ lane: found, verdict }) => headMatches(verdict.head, found.head),
  )

/**
 * The Rifts a land takes: default lands every unit with an accepted verdict at its current lane head (refusing when
 * awaiting-verify units lack an accepted verdict); named units are refused whenever any lacks an accepted verdict at
 * its current lane head (unverified, `changes`, or new commits after verify). A lane `orchestrate lane` made that is
 * off its branch is refused with the fix; an unmarked one off its name's branch lands with a warning.
 */
export const resolveLand = (
  input: OrchestrateInput,
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict> = new Map(),
): Resolved => {
  const asked = Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.units), Arr.isReadonlyArrayNonEmpty), () => [])
  const strays = (rifts: ReadonlyArray<UnitRift>): ReadonlyArray<string> =>
    rifts.flatMap((rift) => Option.toArray(Option.flatMap(Arr.findFirst(lanes, (lane) => samePath(lane.path, rift.path)), (lane) => strayWarning(rift.unit, lane, workrift))))
  if (asked.length === 0) {
    const ready = acceptedWithLane(runs, lanes, workrift, accepted)
    if (ready.length === 0) {
      const awaiting = awaitingVerifyWithLane(runs, lanes, workrift, accepted)
      if (awaiting.length > 0) return { unverified: awaiting.map((unit) => ({ unit, head: Option.map(Arr.head(kept(lanesOf(unit, lanes, workrift))), (lane) => lane.head) })) }
      return { nothing: nothingToLand(runs) }
    }
    const rifts = ready.flatMap((unit) => kept(lanesOf(unit, lanes, workrift)).map((lane) => ({ unit, path: lane.path })))
    return { rifts, warnings: strays(rifts) }
  }
  const resolvedEach = resolveNamedLand(asked, lanes, workrift, accepted)
  if (!("rifts" in resolvedEach)) return resolvedEach
  return { rifts: resolvedEach.rifts, warnings: strays(resolvedEach.rifts) }
}

const resolveOneLand = (
  each: LandUnit,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
): { readonly rift: UnitRift; readonly verified: boolean; readonly head: Option.Option<string> } | { readonly refused: string } => {
  if (!Predicate.isString(each)) {
    const matched = Arr.findFirst(lanes, (lane) => samePath(lane.path, each.path))
    if (Option.exists(matched, (lane) => Option.isSome(reusedOf(lane)))) {
      return { refused: reusedRefusal(each.unit, Option.getOrThrow(matched)) }
    }
    return { rift: each, verified: isAcceptedAtLane(each.unit, matched, accepted), head: Option.map(matched, (lane) => lane.head) }
  }
  const found = lanesOf(each, lanes, workrift)
  const first = Arr.head(found)
  if (Option.isNone(first)) return { refused: `orchestrate: no workspace of the base reads as ${each}. Name its workspace: ${landCallOf([{ unit: each, path: "<its workspace>" }])}.` }
  const own = kept(found)
  const only = Arr.head(own)
  if (Option.isNone(only)) return { refused: reusedRefusal(each, first.value) }
  if (own.length > 1) return { refused: lanesRefusal(each, own) }
  return { rift: { unit: each, path: only.value.path }, verified: isAcceptedAtLane(each, only, accepted), head: Option.some(only.value.head) }
}

const resolveNamedLand = (
  asked: ReadonlyArray<LandUnit>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
): { readonly rifts: ReadonlyArray<UnitRift> } | { readonly refused: string } | { readonly unverified: ReadonlyArray<Unverified> } => {
  const rifts: Array<UnitRift> = []
  const unverified: Array<Unverified> = []
  for (const each of asked) {
    const one = resolveOneLand(each, lanes, workrift, accepted)
    if ("refused" in one) return one
    if (!one.verified) unverified.push({ unit: each, head: one.head })
    rifts.push(one.rift)
  }
  if (unverified.length > 0) return { unverified }
  return { rifts }
}

// ── The answers ──

/** A role call's `step` as the call writes it: the run, the unit and the round it works on. */
export const stepLiteral = (run: string, unit: string, round: number): string => `step: { run: ${quote(run)}, unit: ${quote(unit)}, round: ${round} }`

/** The description an implementor's call takes, for people: the lane's purpose (the unit's name when it has none), and its lane. */
export const implementorDescriptionOf = (unit: string, lane: Lane): string => `${Option.getOrElse(Option.fromUndefinedOr(lane.purpose), () => unit)} ${laneNote(lane.path)}`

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
 * The commit a land pushed, as the land's answer names it first (`Landed <n> workspace(s) as one push: <sha> …`, or
 * `Rift(s)` from a plugin before the words changed); none when it pushed nothing.
 */
export const pushedOf = (text: string): Option.Option<string> => Option.fromNullishOr(/^Landed \d+ (?:workspace|Rift)\(s\) as one push: ([0-9a-f]{7,40})\b/m.exec(text)?.[1])

/** The round the run tables show for `unit` (its log's, 1 when it shows none); none when no table holds it. */
export const roundIn = (unit: string, runs: ReadonlyArray<Run>): Option.Option<number> =>
  Arr.findFirst(runs, (run) =>
    Option.map(Arr.findFirst(run.units, (each) => each.unit === unit), (each) => Option.getOrElse(Option.filter(Option.map(Option.fromUndefinedOr(each.round), Number), (n) => Number.isInteger(n) && n > 0), () => 1)),
  )

/** A land's answer: its warnings and the work tool's land text (no post-land verify prompt). */
export const landAnswer = (warnings: ReadonlyArray<string>, text: string): string => [...warnings, text].join("\n")

/** How a verify's head was chosen. */
export type HeadChosen = "given" | "origin"

/** A verify's answer: its Rift at the commit, how the commit was chosen, and the subagent call to make last. */
export const verifyAnswer = (run: string, batch: string, lane: Lane, made: boolean, chosen: HeadChosen): string =>
  [
    `orchestrate: verify ${batch}: ${lane.path}, detached at ${lane.head} (${Match.value(chosen).pipe(
      Match.when("given", () => "the head you gave"),
      Match.orElse(() => "origin's default branch head, read now"),
    )})${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    `Start its verifier, in that checkout: subagent({ agent: "verifier", ${stepLiteral(run, batch, 1)}, description: "verify ${batch}", prompt, background: true }).`,
  ].join("\n")

/** A repository whose run tables hold no unit, as status answers it. */
export const NO_UNITS = `orchestrate: no run of this repository holds a unit; ${laneCallOf("<unit>")} starts one.`

/** The one next step: its line, and the call it names when it names one. */
export interface Next {
  readonly line: string
  readonly input: Option.Option<OrchestrateInput>
}

/**
 * The one next step, from the derived run tables, the lanes, and accepted verdicts: land accepted units; else verify
 * units awaiting verify; else wait for units implementing; else none.
 */
export const nextOf = (
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict> = new Map(),
): Next => {
  const landable = acceptedWithLane(runs, lanes, workrift, accepted)
  if (landable.length > 0) return { line: `next: ${landCallOf([])} (accepted at head: ${landable.join(", ")}).`, input: Option.some({ action: "land" }) }
  const waiting = awaitingVerifyWithLane(runs, lanes, workrift, accepted)
  if (waiting.length > 0)
    return {
      line: `next: ${verifyUnitsCallOf(waiting)} (awaiting verify: ${waiting.join(", ")}).`,
      input: Option.some({ action: "verify", units: waiting }),
    }
  const implementing = unitsIn(runs, "implement")
  if (implementing.length > 0) return { line: `next: wait for the hand-backs of ${implementing.join(", ")} (implementing).`, input: Option.none() }
  return { line: "next: none (no unit is accepted, awaiting verify, or implementing).", input: Option.none() }
}

/** The one next line (`nextOf`'s). */
export const nextLine = (
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict> = new Map(),
): string => nextOf(runs, lanes, workrift, accepted).line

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

/** Status: each run's units with their states (legacy `ready` shown as `verify`) and, for an open one, its lane; then the one next call. */
export const statusAnswer = (
  runs: ReadonlyArray<Run>,
  lanes: ReadonlyArray<Lane>,
  workrift: boolean,
  accepted: ReadonlyMap<string, AcceptedVerdict> = new Map(),
): string => {
  const held = runs.filter((run) => run.units.length > 0)
  if (held.length === 0) return NO_UNITS
  const stateLabel = (unit: RunUnit): string => {
    const state = normalizeState(unit.state)
    if (state === "verify" && accepted.has(unit.unit)) return "verify (accepted)"
    return state
  }
  return [
    ...held.flatMap((run) => [
      `orchestrate: run ${run.name}:`,
      ...run.units.map((unit) => [`- ${unit.unit}: ${stateLabel(unit)}`, ...Arr.filter([unit], isOpen).map((open) => laneText(lanesOf(open.unit, lanes, workrift), workrift))].join(" · ")),
    ]),
    nextLine(held, lanes, workrift, accepted),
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

/** A verify batch with a verdict, as the ledger holds it: its run and id, each unit's verified head, and when its verdict was recorded. */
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

/** `count` and its noun, singular for one. */
const counted = (count: number, noun: string): string => `${count} ${noun}${"s".repeat(Number(count !== 1))}`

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

/** The newest of the verifies, by when their verdict was recorded. */
export const newestVerified = (verifies: ReadonlyArray<Verified>): Option.Option<Verified> =>
  Arr.reduce(verifies, Option.none<Verified>(), (found, each) => Option.orElse(Option.filter(found, (best) => best.at >= each.at), () => Option.some(each)))

// ── Candidate verify & per-unit verdicts ──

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

/** One unit entry in a candidate batch's brief: its name, round, and verified lane head. */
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

/** An accepted verdict for one unit at its lane head, as its verify batch on the ledger recorded it. */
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

/** One verdict on a unit: a verify batch's (at the head it verified) or the unit's own findings' (no head). */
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
 * Each unit's verdict in a decided batch: the batch's own, as its verifier's hand-back gave it, at the head the batch
 * verified the unit at. The findings' words never change it. An undecided batch gives none.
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

/** A unit with its resolved lane for candidate verify. */
export interface VerifyUnit {
  readonly unit: string
  readonly lane: Lane
}

/** A unit in a candidate batch: its run (none when the ledger has no row of it), round, lane head, and its newest request's name. */
export interface CandidateBatchUnit {
  readonly unit: string
  readonly run: Option.Option<string>
  readonly round: number
  readonly head: string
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

/** The candidate batch's brief: Base, Head, optional Heads, and each unit's verified lane head. */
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
        ...Option.toArray(Option.map(unit.run, (run) => `run ${run}`)),
        ...Option.toArray(Option.map(unit.request, (request) => `request ${request}`)),
      ]
      return `- ${unit.unit} r${unit.round}: ${parts.join(", ")}`
    }),
    "",
  ].join("\n")

/** The run a candidate batch is opened in: its first unit's that has one. */
export const candidateRunOf = (units: ReadonlyArray<CandidateBatchUnit>): Option.Option<string> => Arr.findFirst(units, (unit) => Option.isSome(unit.run)).pipe(Option.flatMap((unit) => unit.run))

/** A candidate verify's answer: base, units, candidate head, the batch on the ledger (its run), checkout, and verifier subagent call. */
export const candidateVerifyAnswer = (batch: CandidateBatch, run: Option.Option<string>, lane: Lane, made: boolean, chosen: HeadChosen): string =>
  [
    `orchestrate: verify ${batch.name}: candidate ${batch.base.slice(0, 7)} + ${counted(batch.units.length, "unit")} (${batch.units.map((u) => u.unit).join(", ")}) → ${batch.head.slice(0, 7)}.`,
    Option.match(run, {
      onSome: (name) => `Batch opened on the ledger: run ${name}, batch ${batch.name}.`,
      onNone: () => "No unit of it is in a run on the ledger, so no batch was opened; the verifier reads the candidate above.",
    }),
    `Its checkout: ${lane.path}, detached at ${lane.head} (${Match.value(chosen).pipe(
      Match.when("given", () => "base from the head you gave"),
      Match.orElse(() => "base from origin's default branch head, read now"),
    )})${Match.value(made).pipe(
      Match.when(true, () => "; made now."),
      Match.orElse(() => "; it existed, so nothing was made."),
    )}`,
    `Start its verifier, in that checkout: subagent({ agent: "verifier", ${stepLiteral(Option.getOrElse(run, () => REPOSITORY_RUN), batch.name, 1)}, description: "verify ${batch.name}", prompt: ${quote(
      Option.match(run, {
        onSome: (name) =>
          `Verify ${batch.name}: its brief is the ledger's document \`orchestrate doc-get -run ${name} -name ${batch.name}\`. Put your findings as the document ${batchFindingsName(batch.name)} of run ${name} (\`orchestrate doc-put -run ${name} -name ${batchFindingsName(batch.name)}\`, the body on stdin). Only your answer's own lines record the verdict: \`verifier ${batch.name} r1: <pass, issues or blocked> <findings>\`, then \`Head: ${batch.head}\`. ${CLOSING}`,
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

/** The compaction note's last line: what the root does first. */
export const REREAD = 'Re-read your plan (plan.md in the run dir) and run `orchestrate({ action: "status" })` before any other action.'

/** What a compacted root that runs units is told: its status, and to re-read its plan and run status. Its rules are its agent's own. */
export const compactedNote = (status: string): string => [status, REREAD].join("\n\n")

/** The notice row the compaction note draws. */
export const COMPACTED_DESCRIPTION = "orchestrate: your run, after the compaction"
