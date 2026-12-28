// What the host says of whose work is open (awaited.ts `Standing`), read from `ctx.session.awaited`. An older host has no
// such read, so it is probed for: there nothing is known, and what a restart lost wakes its session as it always did.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Predicate, Schema } from "effect"
import { Standing } from "../awaited.ts"

type Read = (input: { readonly sessionID: string }) => Effect.Effect<unknown, unknown>
const isRead = (value: unknown): value is Read => Predicate.isFunction(value)
const hasRead = Predicate.hasProperty("awaited")
const decode = Schema.decodeUnknownEffect(Standing)

/** The read of a session's standing: none on a host without it, or when it fails. */
export const fromContext = (ctx: Plugin.Context) => {
  const read = Option.flatMap(Option.liftPredicate(ctx.session, hasRead), ({ awaited }) => Option.liftPredicate(awaited, isRead))
  return (session: string): Effect.Effect<Option.Option<Standing>> =>
    Option.match(read, {
      onNone: () => Effect.succeedNone,
      onSome: (ask) =>
        Effect.suspend(() => ask({ sessionID: session })).pipe(
          Effect.flatMap(decode),
          Effect.asSome,
          Effect.catchCause((cause) => Effect.logWarning("wake: the host did not say whether a session's work is open", { session, cause }).pipe(Effect.as(Option.none()))),
        ),
    })
}
export type ReadStanding = ReturnType<typeof fromContext>
