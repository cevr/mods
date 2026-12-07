// The wakes' rows in OpenCode's automation store, through the plugin context's `experimental.automation` (fork
// a315cb00, packages/plugin/src/effect/plugin.ts: create, list, delete). `layer` works through a plain view of the
// store, so a test runs it over a stand-in; `fromContext` takes the view from the plugin context.
//
// Where each fact comes from, in the fork:
// - a row: a code action (packages/schema/src/automation.ts `CodeAction`) of the session that set the wake, whose
//   program calls one of the wakes' own tools (`ROW_TOOLS`) with the row's `args` (`{ wake, run }`), and logs its
//   answer, which the row keeps as `lastOutput`. The tool call carries the row's id (`context.automation`).
// - triggers: `at` an instant with an offset, never in the past; `every` a duration, at least 15 s for code
//   (packages/core/src/automation/code.ts `MIN_CODE_INTERVAL`), first due one period after the create.
// - the list holds every automation of the session (the owner's and other plugins' too); ours are the code rows whose
//   arguments name a wake and whose program calls a wake tool. A session that is gone fails its list (NotFound).
// - the scheduler is OpenCode's own: the rows run while a server runs, so `attach` has nothing to do.
import type { Plugin } from "@opencode/plugin/effect"
import type { Automation } from "@opencode/schema/automation"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import { Cause, DateTime, Effect, Layer, Option, Predicate, Schema } from "effect"
import { Automations, type Row, RowRefused, type RowSpec } from "../service.ts"
import { ROW_TOOLS, RowInput } from "../tools.ts"

/** The store as the wakes use it: the plugin context's `experimental.automation`. */
export type View = Plugin.Context["experimental"]["automation"]

/** The program a row runs: the wake tool for what it runs, with the row's arguments, its answer logged. */
export const programOf = (run: RowSpec["run"]) => `console.log(await tools.${ROW_TOOLS[run]}(args))`

const decodeArgs = Schema.decodeUnknownOption(RowInput)

// A plugin gets `@opencode/schema` for its types only (the server host serves no copy of it), so the ids are branded
// here as the host brands them (packages/schema/src/session-id.ts, automation.ts).
const SessionIDBrand = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const AutomationIDBrand = Schema.String.check(Schema.isStartingWith("aut_")).pipe(Schema.brand("Automation.ID"))
const sessionIDOf = (id: string): HostSessionID => SessionIDBrand.make(id)
const automationIDOf = (id: string): Automation.ID => AutomationIDBrand.make(id)

/** A row of ours, as the store lists it; none for anything else in the list. */
export const rowOf = (info: Automation.Info): Option.Option<Row> => {
  const action = info.action
  if (action.type !== "code") return Option.none()
  return decodeArgs(action.args).pipe(
    Option.filter((args) => action.code === programOf(args.run)),
    Option.map((args) => ({
      id: info.id,
      sessionID: info.sessionID ?? "",
      wake: args.wake,
      run: args.run,
      active: info.status === "active",
      dueAt: Option.map(Option.fromUndefinedOr(info.nextDueAt), DateTime.toEpochMillis),
    })),
  )
}

/** What a failure of the store says: its message, else the cause as printed. */
const said = (cause: Cause.Cause<unknown>) =>
  Option.match(Option.liftPredicate(Cause.squash(cause), Predicate.hasProperty("message")), {
    onNone: () => Cause.pretty(cause),
    onSome: (error) => String(error.message),
  })

/** A row's trigger as the store takes it. */
const triggerOf = (trigger: RowSpec["trigger"]) => {
  if (trigger.type === "at") return { type: "at" as const, at: DateTime.formatIso(DateTime.makeUnsafe(trigger.at)) }
  return { type: "every" as const, every: `${trigger.seconds} seconds` }
}

export const layer = (view: View) =>
  Layer.succeed(
    Automations,
    Automations.of({
      create: (spec) =>
        Effect.suspend(() =>
          view.create({
            sessionID: sessionIDOf(spec.sessionID),
            name: spec.name,
            trigger: triggerOf(spec.trigger),
            action: { type: "code", code: programOf(spec.run), args: { wake: spec.wake, run: spec.run } },
          }),
        ).pipe(
          Effect.map((info) => String(info.id)),
          Effect.catchCause((cause) => Effect.fail(new RowRefused({ message: said(cause) }))),
        ),
      list: (sessionID) =>
        Effect.suspend(() => view.list(Option.match(sessionID, { onNone: () => ({}), onSome: (id) => ({ sessionID: sessionIDOf(id) }) }))).pipe(
          Effect.map((infos) => infos.flatMap((info) => Option.toArray(rowOf(info)))),
          Effect.catchCause((cause) => Effect.fail(new RowRefused({ message: said(cause) }))),
        ),
      // A row already gone is no failure.
      remove: (id) => Effect.suspend(() => view.delete({ automationID: automationIDOf(id) })).pipe(Effect.ignoreCause),
      attach: () => Effect.void,
    }),
  )

/** The wakes' rows in the store of the plugin's host. */
export const fromContext = (ctx: Plugin.Context) => layer(ctx.experimental.automation)
