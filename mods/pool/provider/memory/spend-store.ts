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

/** Each memory's writes by provider, whichever Layer over it wrote them. */
const revisions = new WeakMap<Memory, Map<string, number>>()
const revisionsOf = (memory: Memory) =>
  Option.getOrElse(Option.fromUndefinedOr(revisions.get(memory)), () => {
    const made = new Map<string, number>()
    revisions.set(memory, made)
    return made
  })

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
  const accountOf = (spend: Spend) => `${spend.provider}\u0000${spend.account}`
  return Layer.succeed(SpendStore, SpendStore.of({
    record: (spends) =>
      open(() => {
        for (const spend of spends) memory.spends.set(spend.id, Option.match(Option.fromUndefinedOr(memory.spends.get(spend.id)), { onNone: () => spend, onSome: (before) => Order.max(byCopy)(before, spend) }))
        const newest = new Map<string, number>()
        for (const each of memory.spends.values()) newest.set(accountOf(each), Math.max(each.at, Option.getOrElse(Option.fromUndefinedOr(newest.get(accountOf(each))), () => Number.NEGATIVE_INFINITY)))
        for (const spend of [...memory.spends.values()].filter((each) => each.at < Option.getOrElse(Option.fromUndefinedOr(newest.get(accountOf(each))), () => each.at) - USAGE_RETAIN_MS)) memory.spends.delete(spend.id)
        const written = revisionsOf(memory)
        for (const provider of new Set(spends.map((spend) => spend.provider))) written.set(provider, Option.getOrElse(Option.fromUndefinedOr(written.get(provider)), () => 0) + 1)
      }),
    revision: (provider) => open(() => String(Option.getOrElse(Option.fromUndefinedOr(revisionsOf(memory).get(provider)), () => 0))),
    since: (provider, since) => open(() => Arr.sort([...memory.spends.values()].filter((spend) => spend.provider === provider && spend.at >= since), oldestFirst)),
    byIds: (provider, ids, since) =>
      open(() => Arr.sort(Arr.dedupe(ids).flatMap((id) => Option.toArray(Option.filter(Option.fromUndefinedOr(memory.spends.get(id)), (spend) => spend.provider === provider && spend.at >= since))), oldestFirst)),
    accounts: (provider, since) =>
      open(() => Arr.sort(Arr.dedupe([...memory.spends.values()].flatMap((spend) => Option.toArray(Option.map(Option.liftPredicate(spend, (each) => each.provider === provider && each.at >= since), (each) => each.account)))), Order.String)),
  }))
}
