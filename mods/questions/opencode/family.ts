// Who a session is, through OpenCode's plugin context. `layer` reads through
// a plain view of the host's `session.get`, so a test runs it over a stand-in;
// `fromContext` takes the view from the plugin context.
//
// Where each fact comes from, in the fork: `ctx.session.get` returns the
// session's `Session.Info` (packages/schema/src/session.ts `Info`): its
// `parentID` for a subagent, its `title` (a subagent's is the description it
// was started with, packages/core/src/tool/plugin/subagent.ts `title:
// input.description`) and its `agent`, and `time.archived` once it is
// archived, and whether its turn runs (`time.busy` later than `time.idle`).
// A session it does not have fails.
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Layer, Option } from "effect"
import { Family, type SessionInfo } from "../service.ts"

/** The host's sessions, as far as the questions read them. */
export interface Host {
  readonly get: (
    sessionID: string,
  ) => Effect.Effect<
    {
      readonly id: string
      readonly parentID?: string
      readonly title?: string
      readonly agent?: string
      readonly time?: { readonly archived?: unknown; readonly busy?: unknown; readonly idle?: unknown }
    },
    unknown
  >
}

/** A host time as epoch ms: a `DateTime` (the fork's) or a number; none for anything else. */
const millisOf = (time: unknown): Option.Option<number> => {
  if (typeof time === "number") return Option.some(time)
  if (DateTime.isDateTime(time)) return Option.some(DateTime.toEpochMillis(time))
  return Option.none()
}

/** Its turn runs while `busy` is later than `idle` (schema session.ts); none when it never ran. */
const runningOf = (time: { readonly busy?: unknown; readonly idle?: unknown } | undefined): Option.Option<boolean> =>
  Option.map(millisOf(time?.busy), (busy) => Option.match(millisOf(time?.idle), { onNone: () => true, onSome: (idle) => busy > idle }))

export const layer = (host: Host) =>
  Layer.succeed(Family, {
    info: (sessionID) =>
      host.get(sessionID).pipe(
        Effect.map(
          (session): SessionInfo => ({
            id: session.id,
            ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
            ...(session.title === undefined ? {} : { title: session.title }),
            ...(session.agent === undefined ? {} : { agent: session.agent }),
            ...Option.match(Option.fromUndefinedOr(session.time?.archived), { onNone: () => ({}), onSome: () => ({ archived: true }) }),
            ...Option.match(runningOf(session.time), { onNone: () => ({}), onSome: (running) => ({ running }) }),
          }),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
  })

type Input = Parameters<Plugin.Context["session"]["get"]>[0]

/** The host's sessions through the plugin context. */
export const fromContext = (ctx: Plugin.Context) => layer({ get: (sessionID) => ctx.session.get({ sessionID: sessionID as Input["sessionID"] }) })
