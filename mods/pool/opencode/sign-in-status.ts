// The host's sign-in status in OpenCode: a login that needs a sign-in reads
// "needs sign-in" on its integration's connection (`NEEDS_SIGN_IN`, the very
// status the pool's logins have always written), and the status is cleared once
// it no longer needs one. Only a change is written; a login the integration
// does not list is skipped, and a write that failed is not counted as shown,
// so the next list tries it again.
import { Effect, Layer, Option } from "effect"
import { PoolId } from "../account-pool.ts"
import type { AccountId } from "../provider/domain.ts"
import { SignInStatus } from "../provider/service.ts"
import { type Connection, type Integration, NEEDS_SIGN_IN } from "./logins.ts"

/** The status a login is shown with: `NEEDS_SIGN_IN` while it needs a sign-in, else none. */
const statusOf = (needed: boolean) => Option.getOrUndefined(Option.map(Option.liftPredicate(needed, (yes) => yes), () => NEEDS_SIGN_IN))

/** `SignInStatus` over the integration's connection status. */
export const layer = <C extends Connection>(integration: Integration<C>) =>
  Layer.sync(SignInStatus, () => {
    // What the host shows now, by integration: the logins whose status was written as needing a sign-in.
    const shown = new Map<string, Set<string>>()
    const shownOf = (integrationID: string) =>
      Option.getOrElse(Option.fromUndefinedOr(shown.get(integrationID)), () => {
        const fresh = new Set<string>()
        shown.set(integrationID, fresh)
        return fresh
      })
    return SignInStatus.of({
      show: (integrationID: string, needing: ReadonlyArray<AccountId>) =>
        Effect.gen(function* () {
          const now = shownOf(integrationID)
          const wanted = new Set<string>(needing)
          const changed = [...new Set([...wanted, ...now])].filter((id) => wanted.has(id) !== now.has(id))
          if (changed.length === 0) return
          const pool = PoolId.make(integrationID)
          const connections = yield* integration.connections(pool)
          yield* Effect.forEach(changed, (id) =>
            Effect.forEach(Option.toArray(Option.fromUndefinedOr(connections.find((connection) => connection.id === id))), (connection) =>
              integration.status(pool, connection, statusOf(wanted.has(id))).pipe(
                // Counted as shown only once the host took it.
                Effect.andThen(Effect.sync(() => {
                  now.delete(id)
                  if (wanted.has(id)) now.add(id)
                })),
                Effect.ignoreCause,
              ), { discard: true }), { discard: true })
        }).pipe(Effect.ignoreCause),
    })
  })
