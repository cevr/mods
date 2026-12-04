// OpenCode Go keeps the laws every provider's Layer owes: its three meters
// (the `5h`, `7d` and `1mo` windows), a key, no resets. Its backend here is a
// pool of in-memory logins and quota readings, the shapes the host serves it;
// no test reaches the usage endpoint.
import { Clock, Effect, Layer, Option, Queue, Result, Stream } from "effect"
import { PoolId } from "../account-pool.ts"
import * as MemoryLogins from "../memory/logins.ts"
import type { Connection } from "../opencode/logins.ts"
import { type UnreadCause, type UsageRead, UsageUnread as Unread } from "../quota.ts"
import { Quota, type PublishedReading } from "../service.ts"
import { quotaWindowOf } from "../provider/adapt.ts"
import { type AccountId, AccountId as Id, Answer, type Window, windowOfKey } from "../provider/domain.ts"
import { T0, type ProbeWindow, type RefusingProbe, providerLaws, signInLaws, signInLimitLaws } from "../provider/laws.ts"
import * as Go from "./provider.ts"

/** The key a backend holds for every account it signs in: no answer may hold it. */
const SECRET = "go-key-secret-0001"

/** One signed-in key as the fake backend keeps it. */
interface Login {
  readonly key: string
  readonly windows: ReadonlyArray<Window>
  readonly refused: boolean
  readonly refusing: boolean
}

/** What the fake backend holds. A probe changes it between calls. */
interface World {
  /** The host's connections, in sign-in order. */
  readonly connections: Array<Connection>
  /** The signed-in keys, in sign-in order. */
  readonly accounts: Map<AccountId, Login>
  /** The backend's failure, while it has one. */
  failing: Option.Option<UnreadCause>
  /** The readings the quota publishes as they come (what the pool observes unasked). */
  readonly carried: Queue.Queue<PublishedReading>
}

const world: Effect.Effect<World> = Effect.map(Queue.unbounded<PublishedReading>(), (carried) => ({
  connections: [],
  accounts: new Map(),
  failing: Option.none(),
  carried,
}))

/** The backend's read of one key: its three meters, its refusal, or its failure. */
const read = (held: World, credentialID: string): Effect.Effect<UsageRead> =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    const login = Option.fromUndefinedOr(held.accounts.get(Id.make(credentialID)))
    if (Option.isNone(login) || login.value.refused) return Result.fail(Unread.make({ cause: "signed-out" }))
    if (Option.isSome(held.failing)) return Result.fail(Unread.make({ cause: held.failing.value }))
    return Result.succeed({
      at,
      windows: login.value.windows.map(quotaWindowOf),
      ...Option.match(Option.liftPredicate(login.value, (each) => each.refusing), {
        onNone: () => ({}),
        onSome: () => ({ refusal: { kind: "signin" as const } }),
      }),
    })
  })

/** The pool's quota as the backend answers it: the key's usage, its published readings, no reset to claim. */
const quota = (held: World) =>
  Layer.succeed(
    Quota,
    Quota.of({
      reading: (_pool, credentialID) => Effect.map(read(held, credentialID), Result.getOrUndefined),
      usage: (_pool, credentialID) => read(held, credentialID),
      readings: () => Stream.fromQueue(held.carried),
      claim: () => Effect.succeed({ outcome: "failed", message: "OpenCode Go has no resets to claim" }),
    }),
  )

/** A probing window as the pool's window; a key no span has is dropped. */
const windowOf = (window: ProbeWindow): ReadonlyArray<Window> =>
  Option.toArray(
    Option.map(windowOfKey(window.key), (found) => ({
      span: found.span,
      ...Option.match(found.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
      used: window.used,
      resetsAt: window.resetsAt,
    })),
  )

/** The world of one probe, once its Layer is built. */
interface Slot {
  held: Option.Option<World>
}

const probe = (): RefusingProbe => {
  const pool = PoolId.make(Go.provider.integrations[0])
  const slot: Slot = { held: Option.none() }
  const held = Effect.sync(() => Option.getOrThrow(slot.held))
  return {
    layer: Layer.unwrap(
      Effect.map(world, (made) => {
        slot.held = Option.some(made)
        const integration: MemoryLogins.Integration = { connections: new Map([[pool, made.connections]]), marks: [] }
        return Layer.provide(Go.layer, Layer.merge(MemoryLogins.layer(integration, () => [], () => "key"), quota(made)))
      }),
    ),
    secret: SECRET,
    signIn: (account, windows) =>
      Effect.map(held, (backend) => {
        if (!backend.accounts.has(account)) backend.connections.push({ type: "credential", method: "key", id: account })
        backend.accounts.set(account, { key: SECRET, windows: windows.flatMap(windowOf), refused: false, refusing: false })
      }),
    signOut: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refused: true })),
        }),
      ),
    refuses: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refusing: true })),
        }),
      ),
    accepts: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refusing: false })),
        }),
      ),
    fail: Effect.map(held, (backend) => void (backend.failing = Option.some("network"))),
    mend: Effect.map(held, (backend) => void (backend.failing = Option.none())),
    carry: (account, windows) =>
      Effect.flatMap(held, (backend) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          Queue.offer(backend.carried, { credentialID: String(account), reading: { at, windows: windows.flatMap(windowOf).map(quotaWindowOf) } }),
        ),
      ),
    // A 429 naming its end in `retry-after` seconds, as the key's own endpoint would.
    limited: (until) =>
      Answer.Http({
        status: 429,
        header: (name) => Option.map(Option.liftPredicate(name, (asked) => asked === "retry-after"), () => String((until - T0) / 1000)),
        body: Option.some(`limited; bearer ${SECRET}`),
        model: Option.some("law-model"),
      }),
    ordinary: Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("{}"), model: Option.some("law-model") }),
  }
}

const go = (): RefusingProbe => probe()

providerLaws("OpenCode Go, placed by its client, a key, no resets", go)
signInLaws("OpenCode Go, placed by its client, a key, no resets", go)
signInLimitLaws("OpenCode Go, placed by its client, a key, no resets", go)
