// Where a press on a reply link opens Leaf: a Rex pane split off beside the
// TUI's own (`REX_SESSION`/`REX_BLOCK`, the variables Rex gives the programs
// of a terminal it opens), running `leaf <argv>` in the target's folder. It
// goes through the Rex mod's `openBeside` (mods/rex/model.ts), the same split
// rex-show opens Leaf with (Rex's `session.new_split` by its CLI,
// `rex split -s -b --split=right -- …`), so the pane and Leaf run on the host
// the session's terminal is on, where the file and the repository are, wherever
// the owner's Rex client is. Outside a Rex pane it opens nothing and says so.
import { openBeside } from "@dotfiles/opencode-rex/model"
import { Rex } from "@dotfiles/opencode-rex/service"
import { paneOf } from "@dotfiles/opencode-rex/pane"
import * as ProcessRex from "@dotfiles/opencode-rex/process/rex"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Context, Effect, Layer, Option, Schema } from "effect"

/** No Rex pane holds this TUI: nothing opens. */
export class NoPane extends Schema.TaggedError<NoPane>()("NoPane", {}) {}

/** Rex refused the split; its own words. */
export class OpenFailed extends Schema.TaggedError<OpenFailed>()("OpenFailed", { message: Schema.String }) {}

/** Opens Leaf beside the TUI: `argv` after `leaf`, in `cwd`; the new pane's block id. */
export class LeafPane extends Context.Service<
  LeafPane,
  { readonly open: (argv: ReadonlyArray<string>, cwd: string) => Effect.Effect<string, NoPane | OpenFailed> }
>()("dotfiles-opencode/prime/LeafPane") {}

/** The program a pane runs: Leaf as the pane's host finds it on its PATH. */
export const LEAF = "leaf"

/** LeafPane over `Rex`, the TUI's pane read from `variable` at each press. */
export const layer = (variable: (name: string) => Option.Option<string>) =>
  Layer.effect(
    LeafPane,
    Effect.map(Effect.context<Rex>(), (rex) =>
      LeafPane.of({
        open: Effect.fn("LeafPane.open")(function* (argv, cwd) {
          const pane = yield* Option.match(paneOf({ REX_SESSION: Option.getOrUndefined(variable("REX_SESSION")), REX_BLOCK: Option.getOrUndefined(variable("REX_BLOCK")) }), {
            onNone: () => Effect.fail(new NoPane()),
            onSome: Effect.succeed,
          })
          return yield* openBeside(pane, LEAF, [LEAF, ...argv], cwd).pipe(
            Effect.provideContext(rex),
            Effect.mapError((failed) => new OpenFailed({ message: failed.message })),
          )
        }),
      }),
    ),
  )

/** Rex's tool beside the Rex that opened the terminal (`$REX_BIN_DIR/rex`), else `rex` on PATH. */
export const rexOf = (variable: (name: string) => Option.Option<string>) => Option.getOrElse(Option.map(variable("REX_BIN_DIR"), (dir) => `${dir}/rex`), () => "rex")

/** The live LeafPane: the TUI's environment (decider/tui-dirs.ts `variable`), Rex's tool where it says now. */
export const live = (variable: (name: string) => Option.Option<string> = TuiDirs.variable) => layer(variable).pipe(Layer.provide(ProcessRex.layer(rexOf(variable))))
