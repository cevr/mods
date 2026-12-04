// The kept tokens in memory: every spend under its id. The laws and the
// model's tests run on it.
import { Array as Arr, Effect, Layer, Option, Order } from "effect"
import { TOKEN_KINDS, USAGE_RETAIN_MS } from "../domain.ts"
import { SpendStore, UsageStoreUnavailable } from "../service.ts"
import type { Spend } from "../worth.ts"

export interface Memory {
  readonly spends: Map<string, Spend>
  /** Why the store cannot be read, while it cannot. */
  broken: Option.Option<string>
}

export const empty = (): Memory => ({ spends: new Map(), broken: Option.none() })

const total = (spend: Spend) => TOKEN_KINDS.reduce((sum, kind) => sum + spend.tokens[kind], 0)
/** Two copies of one spend: the one with more tokens, then the later, then by account and family, whichever came first. */
const byCopy = Order.combineAll([
  Order.mapInput(Order.Number, total),
  Order.mapInput(Order.Number, (spend: Spend) => spend.at),
  Order.mapInput(Order.String, (spend: Spend) => spend.account),
  Order.mapInput(Order.String, (spend: Spend) => spend.family),
])
const oldestFirst = Order.combine(Order.mapInput(Order.Number, (spend: Spend) => spend.at), Order.mapInput(Order.String, (spend: Spend) => spend.id))

export const layer = (memory: Memory) => {
  const open = <A>(read: () => A): Effect.Effect<A, UsageStoreUnavailable> =>
    Effect.suspend(() =>
      Option.match(memory.broken, {
        onNone: () => Effect.sync(read),
        onSome: (message) => Effect.fail(new UsageStoreUnavailable({ message })),
      }),
    )
  const newestOf = (spend: Spend) => Math.max(...[...memory.spends.values()].flatMap((each) => Option.toArray(Option.liftPredicate(each.at, () => each.provider === spend.provider && each.account === spend.account))))
  return Layer.succeed(SpendStore, SpendStore.of({
    record: (spends) =>
      open(() => {
        for (const spend of spends) memory.spends.set(spend.id, Option.match(Option.fromUndefinedOr(memory.spends.get(spend.id)), { onNone: () => spend, onSome: (before) => Order.max(byCopy)(before, spend) }))
        for (const spend of [...memory.spends.values()].filter((each) => each.at < newestOf(each) - USAGE_RETAIN_MS)) memory.spends.delete(spend.id)
      }),
    since: (provider, since) => open(() => Arr.sort([...memory.spends.values()].filter((spend) => spend.provider === provider && spend.at >= since), oldestFirst)),
  }))
}
