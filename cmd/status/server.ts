/**
 * The status mod's server half: an OpenCode server plugin answering the
 * status RPC (`@dotfiles/opencode-status/status`) the /pool pane reads. The
 * composition root: it decodes the options, builds the status model
 * (`@dotfiles/opencode-status/model`) on orchestrate's subagent calls as the
 * host's ledger holds them (its `ledger/` implementation, over orchestrate's
 * ledger client) and the runs (its `process/` implementation), and registers
 * the RPC.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `ledgerStore`: the host's ledger store orchestrate's subagents are read from; absent, the `orchestrate` binary's default
 *   (one ledger per host). A test names a scratch store.
 * - `ledgerBinary`: the `orchestrate` binary, default `~/.local/bin/orchestrate`.
 * - `statusScript`: the orchestrate skill's status script, default
 *   `~/.claude/skills/orchestrate/scripts/status.ts`.
 */
import { Plugin } from "@opencode/plugin/effect"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { join } from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import * as LedgerCallLog from "@dotfiles/opencode-status/ledger/call-log"
import * as Model from "@dotfiles/opencode-status/model"
import * as RunScript from "@dotfiles/opencode-status/process/run-tables"
import type { CallLog, RunTables } from "@dotfiles/opencode-status/service"
import { STATUS } from "@dotfiles/opencode-status/status"

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

export const Options = Schema.Struct({
  ledgerStore: Schema.optionalKey(Schema.String),
  ledgerBinary: Schema.String.pipe(withDefault(join(TuiDirs.dirs().home, ".local/bin/orchestrate"))),
  statusScript: Schema.String.pipe(withDefault(join(TuiDirs.dirs().home, ".claude/skills/orchestrate/scripts/status.ts"))),
})
export type Options = typeof Options.Type

/** The outside systems the model runs on. */
export type Externals = CallLog | RunTables

/** The live systems: the host's ledger, as the checkout at `directory` sees it (its project's sessions only), and the status script. */
export const live = (options: Options, directory: string) =>
  Layer.merge(LedgerCallLog.layer.pipe(Layer.provide(ProcessLedgerStore.fromOptions(Option.fromUndefinedOr(options.ledgerStore), options.ledgerBinary, directory))), RunScript.layer(options.statusScript))

/** The plugin on `externals`: the live systems in OpenCode, test layers in the seam tests. */
export const make = <R = never>(externals: (options: Options, directory: string) => Layer.Layer<Externals, never, R>) =>
  Plugin.define({
    id: "dotfiles-opencode.status",
    effect: Effect.fn("Status.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.status: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      const services = yield* Layer.build(Model.layer.pipe(Layer.provide(externals(options, ctx.location.directory))))
      const status = Context.get(services, Model.Status)
      // Each call reads afresh: the answer says what could not be read rather
      // than failing. An RPC that cannot be registered stops the plugin.
      yield* ctx.rpc.register(STATUS, { status: () => status.snapshot(ctx.location.directory) }).pipe(Effect.orDie)
    }),
  })

export default make(live)
