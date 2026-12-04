// The shared sign-in mark (sign-in.ts) over a memory provider that marks
// nothing from a usage itself, and the carry of the mark to a host whose
// status is recorded: the laws a live pool owes once it marks nothing itself.
import { Context, Effect, Layer, Option } from "effect"
import { Answer, keyOf, type Provider, ProviderId, rolling } from "../domain.ts"
import { CARRY_ACCOUNT, type CarryProbe, type RefusingProbe, type Said, signInCarryLaws, signInLaws, signInLimitLaws } from "../laws.ts"
import { PoolProvider, Providers, SignInStatus, signInCarrier } from "../service.ts"
import { marking } from "../sign-in.ts"
import * as MemoryProvider from "./provider.ts"
import * as MemoryProviders from "./providers.ts"
import * as MemoryStatus from "./sign-in-status.ts"

const provider: Provider = { id: ProviderId.make("law-marked"), name: "Law", integrations: ["law-marked"], login: "oauth", windows: [keyOf(rolling(300))], resets: false, admission: { placement: "pool", gated: false } }
const WINDOWS = [{ span: rolling(300), used: 0.2 }]

/** The memory provider with the shared mark over it. */
const marked = (world: MemoryProvider.World) => Layer.effect(PoolProvider, Effect.flatMap(Layer.build(MemoryProvider.layer(world)), (context) => marking(Context.get(context, PoolProvider))))

interface Slot {
  held: Option.Option<MemoryProvider.World>
}

const probe = (): RefusingProbe => {
  const slot: Slot = { held: Option.none() }
  const held = Effect.sync(() => Option.getOrThrow(slot.held))
  return {
    layer: Layer.unwrap(Effect.map(MemoryProvider.world(provider), (made) => {
      slot.held = Option.some(made)
      return marked(made)
    })),
    secret: "law-secret",
    signIn: (account, windows) =>
      Effect.map(held, (world) => {
        world.accounts.set(account, { provider: provider.id, id: account })
        world.windows.set(account, windows.map((window) => ({ span: rolling(300), used: window.used, resetsAt: window.resetsAt })))
      }),
    signOut: (account) => Effect.map(held, (world) => void world.accounts.set(account, { provider: provider.id, id: account, signIn: true })),
    fail: Effect.map(held, (world) => void (world.failing = Option.some("network"))),
    mend: Effect.map(held, (world) => void (world.failing = Option.none())),
    carry: () => Effect.void,
    limited: () => Answer.Line({ text: "limit until 0", model: Option.none() }),
    ordinary: Answer.Line({ text: "ok", model: Option.none() }),
    refuses: (account) => Effect.map(held, (world) => void world.refusing.add(account)),
    accepts: (account) => Effect.map(held, (world) => void world.refusing.delete(account)),
  }
}

signInLaws("the shared mark over a memory provider", probe)
signInLimitLaws("the shared mark over a memory provider", probe)

/** What the pool is in these laws: it asks the account's usage of the bound provider, then carries the marks to the host. */
const pool = (world: () => MemoryProvider.World, status: MemoryStatus.Memory): Effect.Effect<CarryProbe, never, Providers | SignInStatus> =>
  Effect.gen(function* () {
    const bound = Option.getOrThrow((yield* Providers).ofIntegration("law-marked"))
    const carry = yield* signInCarrier
    const said = (what: Said): void => {
      const held = world()
      held.accounts.set(CARRY_ACCOUNT, { provider: provider.id, id: CARRY_ACCOUNT, ...Option.match(Option.liftPredicate(what, (each) => each === "signed-out"), { onNone: () => ({}), onSome: () => ({ signIn: true as const }) }) })
      held.windows.set(CARRY_ACCOUNT, WINDOWS)
      held.failing = Option.map(Option.liftPredicate(what, (each) => each === "unreadable"), () => "network" as const)
      if (what === "signin") held.refusing.add(CARRY_ACCOUNT)
      if (what === "ordinary") held.refusing.delete(CARRY_ACCOUNT)
    }
    return {
      takes: (what) => Effect.sync(() => said(what)).pipe(Effect.andThen(Effect.ignore(bound.usage(CARRY_ACCOUNT))), Effect.andThen(carry("law-marked"))),
      shown: Effect.sync(() => Option.getOrElse(Option.fromUndefinedOr(status.shown.get("law-marked")), () => [])),
      writes: Effect.sync(() => status.writes),
    }
  })

const carried = (): Effect.Effect<CarryProbe> => {
  const slot: Slot = { held: Option.none() }
  const status = MemoryStatus.empty()
  const folder = { provider, layerOf: () => Layer.unwrap(Effect.map(MemoryProvider.world(provider), (made) => {
    slot.held = Option.some(made)
    return marked(made)
  })) }
  return Effect.orDie(Effect.provide(pool(() => Option.getOrThrow(slot.held), status), Layer.merge(MemoryProviders.layer([folder]), MemoryStatus.layer(status))))
}

signInCarryLaws("the carry over a memory provider and a memory host", carried)
