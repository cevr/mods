// The shared sign-in mark (sign-in.ts) over a memory provider that marks
// nothing from a usage itself, and the carry of the mark to a host whose
// status is recorded: the laws a live pool owes once it marks nothing itself.
import { Context, Effect, Layer, Option } from "effect"
import { Answer, keyOf, type Provider, ProviderId, rolling } from "../domain.ts"
import { CARRY_ACCOUNT, type CarryProbe, type RefusingProbe, signInCarryLaws, signInLaws, signInLimitLaws } from "../laws.ts"
import { PoolProvider, SignInStatus, signInTeller } from "../service.ts"
import { marking } from "../sign-in.ts"
import * as MemoryProvider from "./provider.ts"
import * as MemoryStatus from "./sign-in-status.ts"

const provider: Provider = { id: ProviderId.make("law-marked"), name: "Law", integrations: ["law-marked"], login: "oauth", windows: [keyOf(rolling(300))], resets: false, admission: { placement: "pool", gated: false } }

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

/** What the pool is in these laws: it tells the host what each read said, when it was read. */
const pool = (status: MemoryStatus.Memory): Effect.Effect<CarryProbe, never, SignInStatus> =>
  Effect.map(signInTeller, (tell) => ({
    takes: (said, at) => tell("law-marked", CARRY_ACCOUNT, said, at),
    shown: Effect.sync(() => Option.getOrElse(Option.fromUndefinedOr(status.shown.get("law-marked")), () => [])),
    writes: Effect.sync(() => status.writes),
  }))

const carried = (): Effect.Effect<CarryProbe> => {
  const status = MemoryStatus.empty()
  return Effect.provide(pool(status), MemoryStatus.layer(status))
}

signInCarryLaws("the pool's telling over a memory host", carried)
