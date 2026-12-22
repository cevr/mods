/**
 * The repo tool as an OpenCode server plugin: the composition root of
 * `@dotfiles/opencode-repo`. It adds the `repo` tool, a direct tool (a
 * kernel cell reaches it as `tools.repo`), always registered, over the
 * installed okra binary: okra owns the cache (`~/.cache/repo`), its updates
 * and its prune, and the plugin installs nothing. A missing or old okra is the
 * call's failure, naming `bun add -g @cvr/okra`; the plugin still starts.
 *
 * Options (all optional): `okra`, the binary by path (default the one on
 * PATH, else ~/.bun/bin/okra).
 */
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Option, Schema, type Scope } from "effect"
import { explain, run } from "@dotfiles/opencode-repo/model"
import * as ProcessOkra from "@dotfiles/opencode-repo/process/okra"
import { Okra } from "@dotfiles/opencode-repo/service"
import { DESCRIPTION, NAME, RepoInput } from "@dotfiles/opencode-repo/tool"

export const ID = "dotfiles-opencode.repo"

export const Options = Schema.Struct({
  okra: Schema.optionalKey(Schema.String),
})
export type Options = typeof Options.Type

/** The okra binaries to try: the one the options name, else the one on PATH, then bun's global one. */
export const okraOf = (options: Options) =>
  Option.match(Option.fromNullishOr(options.okra), {
    onSome: (okra) => [okra],
    onNone: () => ["okra", `${TuiDirs.dirs().home}/.bun/bin/okra`],
  })

/** What OpenCode gives a server plugin to reach files and processes with; the plugin ships no platform of its own. */
type Host = Exclude<Plugin.Environment, Scope.Scope>

/** The live okra. */
export const live = (options: Options): Layer.Layer<Okra, never, Host> => ProcessOkra.layer({ binaries: okraOf(options) })

/** The plugin on `externals`: the installed okra in a server, the memory store in a seam test. */
export const make = <R = never>(externals: (options: Options) => Layer.Layer<Okra, never, R>) =>
  Plugin.define({
    id: ID,
    effect: Effect.fn("Repo.plugin")(function* (ctx) {
      const options = yield* Schema.decodeUnknownEffect(Options)(Option.getOrElse(Option.fromNullishOr(ctx.options), () => ({}))).pipe(
        Effect.catch((error) => Effect.die(`${ID}: invalid options: ${error.message}`)),
      )
      const okra = Context.get(yield* Layer.build(externals(options)), Okra)
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: NAME,
          description: DESCRIPTION,
          input: RepoInput,
          options: { codemode: false },
          execute: (input) =>
            run(input).pipe(
              Effect.provideService(Okra, okra),
              Effect.map((answer) => ({ content: [{ type: "text" as const, text: answer.text }], metadata: answer.metadata })),
              Effect.mapError((failure) => new Tool.Error({ message: explain(failure), error: failure })),
            ),
        })
      })
    }),
  })

export default make(live)
