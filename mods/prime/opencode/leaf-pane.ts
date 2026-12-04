// Where a press on a reply link opens Leaf: a Rex pane split off beside the
// TUI's own (`REX_BLOCK`, which Rex gives the programs of a terminal it
// opens, told to Rex's tool with `REX_SESSION` as its session where an older
// Rex gives that too, else with the block itself, as Rex 1.0 takes it), running `leaf <argv>` in the target's folder. It
// goes through the Rex mod's `openBeside` (mods/rex/model.ts), the same split
// rex-show opens Leaf with (Rex's `session.new_split` by its CLI,
// `rex split -s -b --split=right -- …`), so the pane and Leaf run on the host
// the session's terminal is on, where the file and the repository are, wherever
// the owner's Rex client is. Outside a Rex pane, or on a host with no `leaf`
// on the TUI's PATH, it asks Rex for nothing and says so.
import { openBeside } from "@dotfiles/opencode-rex/model"
import { Rex } from "@dotfiles/opencode-rex/service"
import { targetOf } from "@dotfiles/opencode-rex/pane"
import * as ProcessRex from "@dotfiles/opencode-rex/process/rex"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Context, Effect, Layer, Option, Schema } from "effect"

/** No Rex pane holds this TUI: nothing opens. */
export class NoPane extends Schema.TaggedError<NoPane>()("NoPane", {}) {}

/** No `leaf` on the TUI's PATH: Leaf is not installed on this host, so nothing opens. */
export class NoLeaf extends Schema.TaggedError<NoLeaf>()("NoLeaf", {}) {}

/** Rex refused the split; its own words. */
export class OpenFailed extends Schema.TaggedError<OpenFailed>()("OpenFailed", { message: Schema.String }) {}

/** Opens Leaf beside the TUI: `argv` after `leaf`, in `cwd`; the new pane's block id. */
export class LeafPane extends Context.Service<
  LeafPane,
  { readonly open: (argv: ReadonlyArray<string>, cwd: string) => Effect.Effect<string, NoPane | NoLeaf | OpenFailed> }
>()("dotfiles-opencode/prime/LeafPane") {}

/** The program a pane runs: Leaf as the pane's host finds it on its PATH. */
export const LEAF = "leaf"

/** LeafPane over `Rex`, the TUI's pane read from `variable` and `leafOnPath()` asked at each press, the pane first. */
export const layer = (variable: (name: string) => Option.Option<string>, leafOnPath: () => boolean = () => true) =>
  Layer.effect(
    LeafPane,
    Effect.map(Effect.context<Rex>(), (rex) =>
      LeafPane.of({
        open: Effect.fn("LeafPane.open")(function* (argv, cwd) {
          const pane = yield* Option.match(targetOf({ REX_SESSION: Option.getOrUndefined(variable("REX_SESSION")), REX_BLOCK: Option.getOrUndefined(variable("REX_BLOCK")) }), {
            onNone: () => Effect.fail(new NoPane()),
            onSome: Effect.succeed,
          })
          if (!leafOnPath()) return yield* new NoLeaf()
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

/**
 * Whether a program named Leaf is on the TUI's PATH. A TUI whose environment
 * names no PATH tells nothing either way, so then the split goes ahead and the
 * pane's login shell finds Leaf or does not.
 */
export const leafOn = (variable: (name: string) => Option.Option<string>) => () =>
  Option.match(variable("PATH"), { onNone: () => true, onSome: (PATH) => Option.isSome(Option.fromNullishOr(Bun.which(LEAF, { PATH }))) })

/** The live LeafPane: the TUI's environment (decider/tui-dirs.ts `variable`), Rex's tool where it says now. */
export const live = (variable: (name: string) => Option.Option<string> = TuiDirs.variable) => layer(variable, leafOn(variable)).pipe(Layer.provide(ProcessRex.layer(rexOf(variable))))
