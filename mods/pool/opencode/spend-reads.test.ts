// What the launch forecast's pricing of completed agents (worthCosts) reads of the host's spend store: the agents' own
// messages, by id, never the week of spends around them; the same rows at 2,000 spends kept as at 20,000.
import { Database } from "bun:sqlite"
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { it } from "effect-bun-test"
import { PoolId } from "../account-pool.ts"
import { AccountId, ProviderId } from "../provider/domain.ts"
import { SpendStore, Worth } from "../provider/service.ts"
import type { Learned } from "../provider/worth.ts"
import { worthCosts } from "./limits.ts"
import * as HostSpends from "./spend-store.ts"

const NOW = Date.parse("2026-12-06T20:00:00Z")
const DAY = 24 * 3_600_000
const FAMILY = "claude-opus-5-5"

const kind = (n: number) => ({ rate: n, low: n * 0.9, high: n * 1.1, tokens: 100_000 })
const learned: Learned = {
  rates: [{ family: FAMILY, regime: "kinds", free: [], rows: 4, rates: { input: kind(1), cacheWrite: kind(1.25), cacheRead: kind(0.05), output: kind(5) } }],
  unseen: [],
}
const rated = Worth.of({
  learned: () => Effect.succeed(learned),
  standing: () => Effect.die("unused"),
  standings: () => Effect.die("unused"),
  width: () => Effect.die("unused"),
})

/** The host's store in a scratch file holding `size` spends over 34 days, every 30th one of the last day an agent's. */
const filled = (size: number) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "pool-spend-reads-" })
    const path = (yield* Path.Path).join(dir, HostSpends.FILE)
    const store = Context.get(yield* Layer.build(HostSpends.layer(path)), SpendStore)
    // The first read makes the file and its tables.
    yield* store.since(ProviderId.make("anthropic"), 0)
    const db = new Database(path)
    const insert = db.prepare("INSERT INTO spends VALUES (?, 'anthropic', ?, ?, ?, 1000, 200, 50000, 300, 51500)")
    db.transaction(() => {
      for (let i = 0; i < size; i++) insert.run(`msg_${String(i).padStart(9, "0")}`, `store:acct-${i % 6}`, FAMILY, NOW - Math.floor((i / size) * 34 * DAY))
    })()
    db.close()
    return store
  })

/** The rows the store hands its caller (each one decoded), counted. */
const counted = (inner: SpendStore["Service"]) => {
  const read = { rows: 0 }
  const tally = <A extends ReadonlyArray<unknown>>(rows: A) => {
    read.rows += rows.length
    return rows
  }
  const store = SpendStore.of({
    ...inner,
    since: (provider, since) => Effect.map(inner.since(provider, since), tally),
    byIds: (provider, ids, since) => Effect.map(inner.byIds(provider, ids, since), tally),
    accounts: (provider, since) => Effect.map(inner.accounts(provider, since), tally),
  })
  return { read, store }
}

/** Ten agents of the last day, two messages each. */
const groups = Array.from({ length: 10 }, (_, g) => ({ sessionID: `ses-${g}`, messageIDs: [`msg_${String(g * 2).padStart(9, "0")}`, `msg_${String(g * 2 + 1).padStart(9, "0")}`] }))

const priced = (size: number) =>
  Effect.gen(function* () {
    const { read, store } = counted(yield* filled(size))
    const costs = yield* worthCosts(store, rated, PoolId.make("anthropic"), groups, NOW)
    return { rows: read.rows, costs }
  })

describe("the spend store's reads are bounded", () => {
  it.live("pricing ten agents reads their twenty spends, at 2,000 spends kept and at 20,000", () =>
    Effect.gen(function* () {
      const small = yield* priced(2_000)
      const large = yield* priced(20_000)
      expect(Object.keys(large.costs)).toHaveLength(10)
      expect(large.costs).toEqual(small.costs)
      expect(small.rows).toBe(20)
      expect(large.rows).toBe(20)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

  it.live("the accounts of a span are read without their spends", () =>
    Effect.gen(function* () {
      const { read, store } = counted(yield* filled(20_000))
      const accounts = yield* store.accounts(ProviderId.make("anthropic"), NOW - 35 * DAY)
      expect(accounts).toEqual(Array.from({ length: 6 }, (_, i) => AccountId.make(`store:acct-${i}`)))
      expect(read.rows).toBe(6)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})
