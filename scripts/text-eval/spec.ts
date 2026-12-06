// The text eval's files: what a caller writes (the input, the inventory, the scores, the rule) and what each step
// writes for the next (a replicate's record, its audit, the blinding key). Every step reads and writes only these,
// so a caller can run the steps apart, on another host, in any order the files allow.
import { Schema } from "effect"

/** A plugin as OpenCode's config takes it: a path, or a path with options. A `{home}` in an option's text is the replicate's scratch home. */
export const PluginEntry = Schema.Union([Schema.String, Schema.Struct({ package: Schema.String, options: Schema.Record(Schema.String, Schema.Json) })])
export type PluginEntry = typeof PluginEntry.Type

/** One task: a base, the conditions (name to commit), one prompt, and how the work is checked. */
export const Task = Schema.Struct({
  id: Schema.String,
  base: Schema.String,
  conditions: Schema.Record(Schema.String, Schema.String),
  prompt: Schema.String,
  /** Run in the replicate's clone before the session, and in the acceptance checkout before the acceptance. */
  setup: Schema.optional(Schema.String),
  acceptance: Schema.String,
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** An argv prefix for the server, the setup and the acceptance (a systemd-run scope on Linux). */
  wrapper: Schema.optional(Schema.Array(Schema.String)),
  /** A folder of the condition's tree whose files seed the scratch home (a CLAUDE.md, a skills folder). */
  home: Schema.optional(Schema.String),
  wallMinutes: Schema.Number.check(Schema.isGreaterThan(0)),
  turns: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type Task = typeof Task.Type

/** The run's whole input: the runner knows no repository but this. */
export const Input = Schema.Struct({
  repository: Schema.String,
  /** The fork's checkout, run from source. */
  fork: Schema.String,
  /** provider/model, as OpenCode's `--model` takes it (a `#variant` after it picks the effort). */
  model: Schema.String,
  /** The agent the prompt goes to (`--agent`): an implementor's role for implementor tasks; else OpenCode's default. */
  agent: Schema.optional(Schema.String),
  /** OpenCode's `providers` block, as is. */
  providers: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  /** The provider whose requests go through the runner's recorder, and where the recorder sends them on. */
  relay: Schema.Struct({ provider: Schema.String, upstream: Schema.String }),
  plugins: Schema.Array(PluginEntry),
  replicates: Schema.Int.check(Schema.isGreaterThan(0)),
  out: Schema.String,
  tasks: Schema.Array(Task),
})
export type Input = typeof Input.Type

/** What `run` records of one replicate, in `record.json` beside its files. */
export const Record = Schema.Struct({
  task: Schema.String,
  condition: Schema.String,
  replicate: Schema.Int,
  base: Schema.String,
  commit: Schema.String,
  /** The base and the condition as the input named them (a branch name, a short hash): the blinding takes them out. */
  refs: Schema.Array(Schema.String),
  /** The scratch places the model saw, for the audit's path search and the blinding's scrub. */
  work: Schema.String,
  home: Schema.String,
  /** The run's out folder and the folder of every replicate's scratch root: a path under either outside `work` and `home` is another replicate's or the runner's. */
  out: Schema.String,
  scratch: Schema.String,
  /** The input's repository, as written: the audit's network search names it. */
  repository: Schema.String,
  /** The files the condition put there: its tree, and `~/` and the path of each home file. */
  files: Schema.Array(Schema.String),
  /** The files the condition's commit changes against the base: the text under test. */
  text: Schema.Array(Schema.String),
  sessions: Schema.Array(Schema.String),
  requests: Schema.Int,
  turns: Schema.Int,
  capped: Schema.Boolean,
  timedOut: Schema.Boolean,
  runExit: Schema.Int,
  setupExit: Schema.Int,
  acceptanceExit: Schema.Int,
  applied: Schema.Boolean,
  /** Plugins the server failed to load (its log's "failed to load plugin" lines): a replicate with any ran another set. */
  pluginErrors: Schema.Int,
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
})
export type Record = typeof Record.Type

/** One inventory row: a text file, and a line in it that occurs in no other file. */
export const InventoryRow = Schema.Struct({ path: Schema.String, unique: Schema.String })
export type InventoryRow = typeof InventoryRow.Type

/** Where a file's text went in one replicate. */
export const Seen = Schema.Struct({
  path: Schema.String,
  inCondition: Schema.Boolean,
  inSystem: Schema.Boolean,
  opened: Schema.Boolean,
  /** What showed it: `system`, `result <tool>`, `input <tool>`. */
  evidence: Schema.Array(Schema.String),
})
export type Seen = typeof Seen.Type

/** A replicate's audit, in `audit.json` beside its record. */
export const Audit = Schema.Struct({
  run: Schema.String,
  void: Schema.Boolean,
  /** The files from outside the condition the replicate saw. */
  leaks: Schema.Array(Schema.String),
  /** The tool calls that reached past the replicate's checkout: the run's out folder outside it, a permission change there, or either repository from outside. */
  reasons: Schema.Array(Schema.String),
  files: Schema.Array(Seen),
})
export type Audit = typeof Audit.Type

/** The blinding key: which replicate each shuffled id is. The judge never reads it. */
export const KeyEntry = Schema.Struct({ id: Schema.String, task: Schema.String, condition: Schema.String, replicate: Schema.Int, run: Schema.String })
export type KeyEntry = typeof KeyEntry.Type
export const Key = Schema.Struct({ seed: Schema.String, entries: Schema.Array(KeyEntry) })
export type Key = typeof Key.Type

/** A score file, `<id>.json`: the replicate's total (other fields are the caller's). */
export const Score = Schema.Struct({ total: Schema.Number })

/** The pre-registered prune rule. */
export const Rule = Schema.Struct({
  replicates: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The larger set is kept only if its median beats the smaller's by at least this much on some task. */
  margin: Schema.Number,
  /** …and, when set, is lower on no task. */
  notLower: Schema.Boolean,
  /** When both sets' totals on a task spread more than this, the comparison asks for more replicates. */
  noise: Schema.optional(Schema.Number),
  comparisons: Schema.Array(Schema.Struct({ larger: Schema.String, smaller: Schema.String })),
})
export type Rule = typeof Rule.Type
