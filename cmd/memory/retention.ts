/**
 * Retention's wiring (@dotfiles/opencode-memory/retention, sweep): with the `retention` option on, a pass a minute
 * (`retentionEveryMs`) in the copy of the plugin holding the host's lease, each logging one summary line; off, no pass
 * runs and nothing is removed. Either way `sessions_retention`, a root session's direct tool, answers the dry run:
 * what a pass would remove now, counts and dates only. A tool rather than the status pane: the dry run is the
 * orchestrator's question before the switch goes on, asked from a session, and only the server reads every
 * location's sessions and the neighbours' markers.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { type Context, Duration, Effect, Option, Random, Schema } from "effect"
import * as Retention from "@dotfiles/opencode-memory/retention"
import type { RetentionHost, RetentionLedger } from "@dotfiles/opencode-memory/service"
import * as Sweep from "@dotfiles/opencode-memory/sweep"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type Services = Context.Context<RetentionHost | RetentionLedger>

/** The server closing: `wait` completes when it begins, `now` says whether it has. */
export interface Closing {
  readonly wait: Effect.Effect<void>
  readonly now: Effect.Effect<boolean>
}

/** A lease outlives this many missed passes before another copy takes over. */
export const LEASE_PASSES = 3

/**
 * One pass as the loop runs it, under a lease holder of its own: its summary line logged (and answered) unless the
 * server is closing; a failed pass is logged and answers none.
 */
export const passOf = (settings: Sweep.Settings, services: Services, closing: Closing) =>
  Effect.gen(function* () {
    const holder = `copy-${yield* Random.nextIntBetween(0, 2 ** 31)}`
    // The line is written only while the server is not closing, checked just before: a pass that ends in the same
    // moment as the signal (its neighbours' calls fail at once when the teardown starts) never logs after it.
    const report = (summary: Retention.Summary) =>
      Effect.flatMap(closing.now, (closed) => Effect.as(Effect.when(Effect.logInfo(Retention.summaryLine(summary)), Effect.succeed(!closed)), Option.liftPredicate(Retention.summaryLine(summary), () => !closed)))
    return Sweep.pass(settings, holder).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.succeedNone, onSome: report })),
      Effect.catchCause((cause) => Effect.as(Effect.logWarning("memory retention: the pass failed", { cause }), Option.none<string>())),
      Effect.provideContext(services),
    )
  })

/**
 * The pass trigger, registered only with the test-only `retentionTrigger` option: `pass` runs one pass now (`passOf`)
 * and answers its summary line (`""` when it logged none). A scenario fires the pass it needs and awaits its answer
 * instead of waiting out a period.
 */
export const TRIGGER = {
  id: "dotfiles-opencode.memory.retention",
  methods: { pass: { input: { type: "object", properties: {}, required: [] }, output: { type: "object" } } },
  events: {},
} as const

/**
 * The pass loop: after `startQuietMs`, one pass every `everyMs`, its summary logged; a failed pass is logged and the
 * next one runs. When `closing` completes (the server began to shut down: `stopped`, or its location's
 * `location.shutdown`) the loop ends at once: no pass starts, and one running stops after the remove it is in (each
 * remove is awaited whole) without its line. A tree it removed is in the ledger already (`intend`), and the next
 * server's first pass marks its sessions gone.
 */
export const loop = (settings: Sweep.Settings, timing: { readonly everyMs: number; readonly startQuietMs: number }, services: Services, closing: Closing) =>
  Effect.gen(function* () {
    const pass = Effect.asVoid(yield* passOf(settings, services, closing))
    // No pass in the quiet after a start (`START_QUIET_MS`), then one each period, until closing.
    const passes = Effect.andThen(Effect.sleep(Duration.millis(timing.startQuietMs)), Effect.forever(Effect.andThen(Effect.sleep(Duration.millis(timing.everyMs)), pass)))
    return yield* Effect.race(passes, closing.wait)
  })

/**
 * Whether this process was told to stop (SIGTERM or SIGINT): the moment the host logs "shutdown started" (cli
 * shutdown-deadline.ts). The host tears its plugins down over seconds after it, and a request arriving meanwhile can
 * open a location again, whose plugins start anew; so the fact is the process's, kept in this module, never one
 * plugin instance's. A listener per instance (round 2) only heard a signal sent after its own start: an instance
 * started during the teardown ran passes on a host already going (8 after "shutdown started" in one verifier run).
 */
const PROCESS = { told: false, watching: false, waiting: new Set<() => void>() }

/** Starts listening for the stop signals, once per process; the listener marks the process told and wakes its waiters. */
export const watchStop = Effect.sync(() => {
  if (PROCESS.watching) return
  PROCESS.watching = true
  const told = () => {
    PROCESS.told = true
    for (const wake of PROCESS.waiting) wake()
  }
  // First of the listeners: the runtime's own listener interrupts the server at once, and the neighbours' calls fail
  // inside it, so a pass can end and log before a listener added after it runs (the scenario saw it, 3 ms after).
  process.prependOnceListener("SIGTERM", told)
  process.prependOnceListener("SIGINT", told)
})

/** Whether the process was told to stop. */
export const stopTold = Effect.sync(() => PROCESS.told)

/** Completes once the process is told to stop: at once when it was told already. */
export const stopped = Effect.callback<void>((resume) => {
  const wake = () => resume(Effect.void)
  PROCESS.waiting.add(wake)
  if (PROCESS.told) wake()
  return Effect.sync(() => void PROCESS.waiting.delete(wake))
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
