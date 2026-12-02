// The two tools' inputs as a model sends them: the public wire contract. A
// change source names its case with `kind` (the spec's public contract), apart
// from the domain's own tag (`ChangeSource`, service.ts), so the domain may
// rename its cases without changing what a model sends. A field the contract does not
// name is dropped at decoding: it never reaches the domain.
import { Match, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { ChangeSource } from "./service.ts"

const REVISES = Schema.optional(Schema.String).annotate({
  description: "The id of this session's previous review of the same plan or changes, when this submission revises it after its verdict",
})

/** A change source on the wire: `{ kind, … }`. */
export const WireSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("working") }),
  Schema.Struct({ kind: Schema.Literal("staged") }),
  Schema.Struct({ kind: Schema.Literal("branch"), base: Schema.optional(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal("range"), from: Schema.String, to: Schema.String, mergeBase: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ kind: Schema.Literal("patch"), path: Schema.String }),
])
export type WireSource = typeof WireSource.Type

export const PlanInput = toolInput(
  Schema.Struct({
    path: Schema.String.annotate({ description: "The plan's Markdown file, relative to the session's directory, inside its worktree" }),
    revises: REVISES,
  }),
)

export const ChangesInput = toolInput(
  Schema.Struct({
    source: Schema.optional(WireSource).annotate({
      description:
        'Which changes: {"kind":"working"} (default: tracked, unstaged), {"kind":"staged"} (the index), {"kind":"branch","base"?} (commits since the merge-base with base, default origin/HEAD), {"kind":"range","from","to","mergeBase"?}, or {"kind":"patch","path"} (a unified .diff or .patch file)',
    }),
    revises: REVISES,
  }),
)

/** The domain's change source for a wire one. */
export const sourceOf = (wire: WireSource): ChangeSource =>
  Match.value(wire).pipe(
    Match.when({ kind: "working" }, () => ChangeSource.cases.working.make({})),
    Match.when({ kind: "staged" }, () => ChangeSource.cases.staged.make({})),
    Match.when({ kind: "branch" }, (branch) => ChangeSource.cases.branch.make({ base: branch.base })),
    Match.when({ kind: "range" }, (range) => ChangeSource.cases.range.make({ from: range.from, to: range.to, mergeBase: range.mergeBase })),
    Match.orElse((patch) => ChangeSource.cases.patch.make({ path: patch.path })),
  )
