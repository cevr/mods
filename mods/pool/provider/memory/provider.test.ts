// The memory provider keeps the laws every provider's Layer owes, in each shape
// a provider's data takes: paced by its client with no resets, placed by the
// pool with resets, and gated.
import { Effect, Layer, Option, Queue } from "effect"
import { type AccountId, Answer, keyOf, MONTH, type Provider, ProviderId, rolling, type Window, windowOfKey } from "../domain.ts"
import { gateLaws, type GateProbe, type ProbeWindow, providerLaws, unreadableLaws } from "../laws.ts"
import * as MemoryProvider from "./provider.ts"

const SECRET = "memory-secret-0001"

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
  held: Option.Option<MemoryProvider.World>
}

const probeOf = (provider: Provider) => (): GateProbe => {
  const slot: Slot = { held: Option.none() }
  const held = Effect.sync(() => Option.getOrThrow(slot.held))
  return {
    layer: Layer.unwrap(Effect.map(MemoryProvider.world(provider), (made) => {
      slot.held = Option.some(made)
      return MemoryProvider.layer(made)
    })),
    secret: SECRET,
    signIn: (account: AccountId, windows) =>
      Effect.map(held, (world) => {
        world.accounts.set(account, { provider: provider.id, id: account, label: `${account}@example.test` })
        world.windows.set(account, windows.flatMap(windowOf))
      }),
    signOut: (account) => Effect.map(held, (world) => void world.accounts.set(account, { provider: provider.id, id: account, signIn: true })),
    fail: Effect.map(held, (world) => void (world.failing = Option.some("network"))),
    mend: Effect.map(held, (world) => void (world.failing = Option.none())),
    saturate: Effect.map(held, (world) => void (world.full = true)),
    drain: Effect.map(held, (world) => void (world.full = false)),
    carry: (account, windows) =>
      Effect.flatMap(held, (world) => Queue.offer(world.carried, { account, usage: { at: 0, windows: windows.flatMap(windowOf) } })),
    limited: (until) => Answer.Http({
      status: 429,
      header: (name) => Option.map(Option.liftPredicate(name, (asked) => asked === MemoryProvider.RESET_HEADER), () => String(until)),
      body: Option.some(`limited; bearer ${SECRET}`),
      model: Option.some("law-model"),
    }),
    ordinary: Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("{}"), model: Option.some("law-model") }),
  }
}

const FIVE = keyOf(rolling(300))
const WEEK = keyOf(rolling(10_080))

providerLaws("a memory provider paced by its client, a key, no resets", probeOf({
  id: ProviderId.make("memory-paced"),
  name: "Memory Paced",
  integrations: ["memory-paced"],
  login: "key",
  windows: [FIVE, WEEK, keyOf(MONTH)],
  resets: false,
  admission: { placement: "client", gated: false },
}))

providerLaws("a memory provider placed by the pool, with resets and a model's window", probeOf({
  id: ProviderId.make("memory-placed"),
  name: "Memory Placed",
  integrations: ["memory-placed", "memory-placed-legacy"],
  login: "oauth",
  windows: [FIVE, WEEK, keyOf(rolling(10_080), Option.some("Model"))],
  resets: true,
  admission: { placement: "pool", gated: false },
}))

const gated = probeOf({
  id: ProviderId.make("memory-gated"),
  name: "Memory Gated",
  integrations: ["memory-gated"],
  login: "app",
  windows: [FIVE, WEEK],
  resets: false,
  admission: { placement: "client", gated: true },
})

providerLaws("a memory provider its own app signs in, gated", gated)
gateLaws("a memory provider its own app signs in, gated", gated)
unreadableLaws("a memory provider its own app signs in, gated", gated)
