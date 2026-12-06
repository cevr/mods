/**
 * The status mod's server half: an OpenCode server plugin answering the
 * status RPC (`@dotfiles/opencode-status/status`) the /pool pane reads. The
 * composition root: it decodes the options, builds the status model
 * (`@dotfiles/opencode-status/model`) on orchestrate's subagent calls as the
 * host's ledger holds them (its `ledger/` implementation, over orchestrate's
 * ledger client) and the runs as the host's ledger holds them (its `ledger/`
 * implementation, over `LedgerCalls`), and registers the RPC.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `ledgerStore`: the host's ledger store orchestrate's subagents are read from; absent, the `orchestrate` binary's default
 *   (one ledger per host). A test names a scratch store.
 * - `ledgerJournal`: the journal of the ledger's kept writes (orchestrate's `ledgerJournal`).
 * - `ledgerBinary`: the `orchestrate` binary, default `~/.local/bin/orchestrate`.
 * - `statusScript`: accepted and ignored (runs are read from the ledger).
 */
import { Plugin } from "@opencode/plugin/effect"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { join } from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import * as SessionEnds from "@dotfiles/opencode-orchestrate/session-ends"
import * as LedgerCallLog from "@dotfiles/opencode-status/ledger/call-log"
import * as LedgerRunTables from "@dotfiles/opencode-status/ledger/run-tables"
import * as Model from "@dotfiles/opencode-status/model"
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
  ledgerJournal: Schema.optionalKey(Schema.String),
  /** Test only: how soon a ledger that failed is tried again (orchestrate's `ledgerRetryMs`). */
  ledgerRetryMs: Schema.optionalKey(Schema.Number),
  ledgerBinary: Schema.String.pipe(withDefault(join(TuiDirs.dirs().home, ".local/bin/orchestrate"))),
  statusScript: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

/** A ledger row's session id as the host's API takes it. */
const sessionID = Schema.decodeUnknownOption(Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID")))

/** The outside systems the model runs on. */
export type Externals = CallLog | RunTables

/**
 * The live systems: the host's ledger, as the checkout at `directory` sees it (its project's sessions only), each open
 * row held to the host's record of its session (`runs`: a child the host does not run is never listed running), and
 * the runs of that project as the ledger holds them.
 */
export const live = (options: Options, directory: string, runs: LedgerCallLog.HostRuns) => {
  const ledger = ProcessLedgerStore.fromOptions(
    Option.fromUndefinedOr(options.ledgerStore),
    options.ledgerBinary,
    directory,
    Option.fromUndefinedOr(options.ledgerJournal),
    Option.fromUndefinedOr(options.ledgerRetryMs),
  )
  const calls = ProcessLedgerStore.callsLayer({
    binary: options.ledgerBinary,
    store: Option.fromUndefinedOr(options.ledgerStore),
    directory,
    journal: Option.fromUndefinedOr(options.ledgerJournal),
    retryMs: Option.fromUndefinedOr(options.ledgerRetryMs),
  })
  return Layer.merge(LedgerCallLog.layerWith(runs).pipe(Layer.provide(ledger)), LedgerRunTables.layer.pipe(Layer.provide(calls)))
}

/** The plugin on `externals`: the live systems in OpenCode, test layers in the seam tests. */
export const make = <R = never>(externals: (options: Options, directory: string, runs: LedgerCallLog.HostRuns) => Layer.Layer<Externals, never, R>) =>
  Plugin.define({
    id: "dotfiles-opencode.status",
    effect: Effect.fn("Status.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.status: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      // A session's run as this server process holds it (session-ends.ts): none for one the host does not have.
      const since = SessionEnds.processStart()
      const runs: LedgerCallLog.HostRuns = (id) =>
        Option.match(sessionID(id), {
          onNone: () => Effect.succeedNone,
          onSome: (each) => ctx.session.get({ sessionID: each }).pipe(Effect.map((session) => Option.some(SessionEnds.hostRunOfSession(session, since))), Effect.orElseSucceed(() => Option.none<SessionEnds.HostRun>())),
        })
      const services = yield* Layer.build(Model.layer.pipe(Layer.provide(externals(options, ctx.location.directory, runs))))
      const status = Context.get(services, Model.Status)
      // Each call reads afresh: the answer says what could not be read rather
      // than failing. An RPC that cannot be registered stops the plugin.
      yield* ctx.rpc.register(STATUS, { status: () => status.snapshot(ctx.location.directory) }).pipe(Effect.orDie)
    }),
  })

export default make(live)