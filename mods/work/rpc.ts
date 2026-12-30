// The rift mod's RPC: what another plugin (orchestrate's `orchestrate` tool) asks the rift plugin, on the one
// model its `rift` tool runs on, so a land asked over it is the tool's land (its integration Rift, its
// background accept check, the wake of the asking session). Each method answers what the `rift` tool answers
// for the same input, as `text`, with the Rifts it read as data; or `failed` with the words the tool's failure
// gives. The definition literals stay byte for byte here (ARCHITECTURE.md, the composition root); a reader
// imports this file alone and decodes an answer with its schemas.
import { Schema } from "effect"
import { workspaceName } from "./rift.ts"

const object = { type: "object" } as const

/**
 * `create(CreateAsk)` → `Created`, `list(ListAsk)` → `Listed`, `inspect(InspectAsk)` → `Inspected`,
 * `describe(DescribeAsk)` → `Inspected` (the Rift with its new purpose), `attempt(AttemptAsk)` → `Attempted` (one
 * attempt of a merge queue's run, run.ts); any of them `Failed`. `sessionID` is the session the call is for: its
 * directory finds the warm source, and a run's post-land step wakes it.
 */
export const RIFT_RPC = {
  id: "dotfiles-opencode.rift",
  methods: {
    create: { input: object, output: object },
    list: { input: object, output: object },
    inspect: { input: object, output: object },
    describe: { input: object, output: object },
    attempt: { input: object, output: object },
  },
  events: {},
} as const

/**
 * The `rift` tool's create, and what its input lacks: `at`, a commit (or `origin/HEAD`) to detach the new Rift at, and
 * `purpose`, the lane's one line, set as its branch's description once it is made; `mark`, whether to mark it as an
 * `orchestrate lane`'s, made on its branch (`Rifts.mark`).
 */
export const CreateAsk = Schema.Struct({
  sessionID: Schema.String,
  branch: Schema.String,
  name: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  purpose: Schema.optionalKey(Schema.String),
  mark: Schema.optionalKey(Schema.Boolean),
})
export type CreateAsk = typeof CreateAsk.Type

/** A Rift's purpose set: its checked-out branch's description becomes `purpose`. */
export const DescribeAsk = Schema.Struct({ sessionID: Schema.String, path: Schema.String, purpose: Schema.String })
export type DescribeAsk = typeof DescribeAsk.Type

export const ListAsk = Schema.Struct({ sessionID: Schema.String, source: Schema.optionalKey(Schema.String) })
export type ListAsk = typeof ListAsk.Type

export const InspectAsk = Schema.Struct({ sessionID: Schema.String, path: Schema.String })
export type InspectAsk = typeof InspectAsk.Type

/**
 * A Rift as an answer carries it: its directory, its branch (none when detached), its head, its unsaved work in words
 * (`clean`, `2 uncommitted`), its purpose (its branch's description; none when unset), and the branch it was marked
 * made on (`madeOn`; none for a lane `orchestrate lane` did not make).
 */
export const Lane = Schema.Struct({
  path: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  head: Schema.String,
  state: Schema.String,
  purpose: Schema.optionalKey(Schema.String),
  madeOn: Schema.optionalKey(Schema.String),
})
export type Lane = typeof Lane.Type

/** The call did not act: what the `rift` tool's failure says. */
export const Failed = Schema.Struct({ outcome: Schema.Literal("failed"), message: Schema.String })
export type Failed = typeof Failed.Type

export const Created = Schema.Union([Schema.Struct({ outcome: Schema.Literal("answered"), text: Schema.String, rift: Lane }), Failed])
export type Created = typeof Created.Type

/** The warm source's Rifts, and whether its Rifts are workrift's (the workbox: a Rift is named after its branch). */
export const Listed = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("answered"), text: Schema.String, source: Schema.String, workrift: Schema.Boolean, rifts: Schema.Array(Lane) }),
  Failed,
])
export type Listed = typeof Listed.Type

/** One Rift: `text` is its line in the tool's list answer. */
export const Inspected = Schema.Union([Schema.Struct({ outcome: Schema.Literal("answered"), text: Schema.String, rift: Lane }), Failed])
export type Inspected = typeof Inspected.Type

/** A unit of a run: its lane, the head it was handed back at, and its own law's command as its hand-back's `law` field gave it (none: it has no line of its own). */
export const RunUnit = Schema.Struct({ unit: Schema.String, path: Schema.String, head: Schema.String, law: Schema.optionalKey(Schema.String) })
export type RunUnit = typeof RunUnit.Type

/** Why a unit left the batch: the line's name, what it said (the conflict's files, the paths the line reads), and its log. */
export const Fallen = Schema.Struct({ unit: Schema.String, line: Schema.String, detail: Schema.String, log: Schema.optionalKey(Schema.String) })
export type Fallen = typeof Fallen.Type

/**
 * How one attempt ended. `landed`: the units main holds now, at `pushed` (absent when the repository's land pushes
 * nothing: they are green, their branches wait for their pull requests). `fallen`: the units that left the batch, the
 * same unit once for each line that blames it. `moved`: main moved under the attempt, so nothing was pushed. Whatever
 * is in none of them runs again. `lines`: every line that ran, on `head`: its name and the words of its record.
 */
export const Attempt = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  pushed: Schema.optionalKey(Schema.String),
  text: Schema.String,
  landed: Schema.Array(Schema.Struct({ unit: Schema.String, path: Schema.String, head: Schema.String })),
  fallen: Schema.Array(Fallen),
  moved: Schema.Boolean,
  lines: Schema.Array(Schema.Struct({ name: Schema.String, said: Schema.String })),
})
export type Attempt = typeof Attempt.Type

/**
 * One attempt of the batch `batch` in the repository of the base `source`: `units` merged and checked as run.ts says.
 * `sessionID` is a root of the batch, told of the repository's own step after a push. `apart`: the attempt has an
 * integration workspace of its own and takes no turn on the host, for a host that runs each batch in its own box.
 */
export const AttemptAsk = Schema.Struct({
  sessionID: Schema.String,
  source: Schema.String,
  batch: Schema.String,
  units: Schema.Array(RunUnit),
  apart: Schema.optionalKey(Schema.Boolean),
})
export type AttemptAsk = typeof AttemptAsk.Type

/** How the attempt ended; `busy`: another land has the integration workspace, so ask again. */
export const Attempted = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("ran"), attempt: Attempt }),
  Schema.Struct({ outcome: Schema.Literal("busy"), message: Schema.String }),
  Failed,
])
export type Attempted = typeof Attempted.Type

/** The directory name `workrift create <branch>` gives the branch's Rift on the workbox. */
export const workriftName = (branch: string): string => workspaceName(branch)
