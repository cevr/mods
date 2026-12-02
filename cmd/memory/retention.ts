/**
 * Retention's wiring (@dotfiles/opencode-memory/retention, sweep): with the `retention` option on, a pass a minute
 * (`retentionEveryMs`) in the copy of the plugin holding the host's lease, each logging one summary line; off, no pass
 * runs and nothing is removed. Either way `sessions_retention`, a root session's direct tool, answers the dry run:
 * what a pass would remove now, counts and dates only. A tool rather than the status pane: the dry run is the
 * orchestrator's question before the switch goes on, asked from a session, and only the server reads every
 * location's sessions and the neighbours' markers.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Boolean as Bool, type Context, Duration, Effect, Option, Random, Schema } from "effect"
import * as Retention from "@dotfiles/opencode-memory/retention"
import type { RetentionHost, RetentionLedger } from "@dotfiles/opencode-memory/service"
import * as Sweep from "@dotfiles/opencode-memory/sweep"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type Services = Context.Context<RetentionHost | RetentionLedger>

/** A lease outlives this many missed passes before another copy takes over. */
export const LEASE_PASSES = 3

/**
 * The pass loop: one pass every `everyMs`, its summary logged; a failed pass is logged and the next one runs. Once
 * `closing` says the server began to shut down (`stopSignal`, or its location's `location.shutdown`), no pass starts and the loop
 * ends; a pass already running finishes, each remove awaited.
 */
export const loop = (settings: Sweep.Settings, everyMs: number, services: Services, closing: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const holder = `copy-${yield* Random.nextIntBetween(0, 2 ** 31)}`
    const pass = Sweep.pass(settings, holder).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (summary) => Effect.logInfo(Retention.summaryLine(summary)) })),
      Effect.catchCause((cause) => Effect.logWarning("memory retention: the pass failed", { cause })),
      Effect.provideContext(services),
    )
    /** One pass unless the server is closing; whether it is. */
    const once = Effect.flatMap(closing, (closed) => Bool.match(closed, { onTrue: () => Effect.succeed(true), onFalse: () => Effect.as(pass, false) }))
    return yield* Effect.repeat(Effect.andThen(Effect.sleep(Duration.millis(everyMs)), once), { until: (closed) => closed })
  })

/**
 * Resolves when the server process is told to stop (SIGTERM or SIGINT): the moment the host logs "shutdown started"
 * (cli shutdown-deadline.ts). The host tears its plugins down seconds later, the neighbours' RPCs first, so a loop that
 * waited for its own scope to close would run passes on a host already going.
 */
export const stopSignal = Effect.callback<void>((resume) => {
  const on = () => resume(Effect.void)
  process.once("SIGTERM", on)
  process.once("SIGINT", on)
  return Effect.sync(() => {
    process.off("SIGTERM", on)
    process.off("SIGINT", on)
  })
})

const RetentionInput = Schema.Struct({})

/** The dry-run tool, refused to a subagent. */
export const tool = (ctx: Plugin.Context, idOf: (sessionID: string) => SessionID, settings: Sweep.Settings, services: Services): Tool.Info => ({
  name: Retention.RETENTION,
  description: Retention.RETENTION_DESCRIPTION,
  input: RetentionInput,
  options: { codemode: false },
  execute: (_input: typeof RetentionInput.Type, context: Tool.Context) =>
    Effect.gen(function* () {
      const caller = yield* ctx.session.get({ sessionID: idOf(context.sessionID) }).pipe(Effect.mapError(() => new Tool.Error({ message: "Your own session could not be read." })))
      if (Option.isSome(Option.fromNullishOr(caller.parentID))) return yield* new Tool.Error({ message: "Only a root session runs the retention dry run; ask your orchestrator." })
      const preview = yield* Sweep.preview(settings).pipe(
        Effect.provideContext(services),
        Effect.mapError((failure) => new Tool.Error({ message: `The sessions could not be read: ${failure.message}` })),
      )
      return { content: [{ type: "text" as const, text: Retention.previewText(preview) }] }
    }),
})
