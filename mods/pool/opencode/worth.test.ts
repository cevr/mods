// Worth over the host's live stores (the usage in the plugin's storage, the
// tokens in the host's SQLite file) keeps the Worth laws, and the pool keeps
// each step's tokens there beside the limit tally: under the step's message,
// on its login, as its provider reports them, once however often it is
// replayed; the limits' answer shows where each window stands beside the
// tally's line, which stays as it was. Nothing decides by it yet.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { PoolId } from "../account-pool.ts"
import * as MemoryLedger from "../memory/ledger.ts"
import * as Fleet from "../memory/fleet.ts"
import * as Logins from "../memory/logins.ts"
import * as Owner from "../memory/owner.ts"
import * as Peers from "../memory/peers.ts"
import * as Quota from "../memory/quota.ts"
import * as Resets from "../memory/resets.ts"
import * as Model from "../model.ts"
import { PROVIDERS } from "../provider/catalog.ts"
import { AccountId, ProviderId, recordsOf, rolling } from "../provider/domain.ts"
import { worthLaws } from "../provider/laws.ts"
import { SpendStore, UsageStore } from "../provider/service.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import * as LimitsLive from "./limits.ts"
import * as SpendStoreLive from "./spend-store.ts"
import * as UsageStoreLive from "./usage-store.ts"

/** A file of its own in a directory removed when the scope closes. */
const fresh = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped({ prefix: "pool-worth-" }), name)
  }).pipe(Effect.orDie)

/** The host's two stores, fresh and empty: the usage in a storage of its own, the tokens in a file of its own. */
const stores = () =>
  Layer.merge(
    UsageStoreLive.layer(MemoryLedger.storage(new Map<string, Schema.Json>())),
    Layer.unwrap(Effect.map(fresh(SpendStoreLive.FILE), SpendStoreLive.layer)),
  ).pipe(Layer.provide(BunServices.layer))

worthLaws("Worth over the host's live stores", (providers) => Layer.provideMerge(WorthLayer.layer(providers), stores()))

const HOUR = 3_600_000
const DAY = 24 * HOUR
const ANTHROPIC = PoolId.make("anthropic")
const OPENAI = PoolId.make("openai")
const GO = PoolId.make("opencode-go")
const OPUS = "claude-opus-5-5"
const SOL = "gpt-6.2-sol"
/** What the host's step carries for every provider: four kinds, whatever the provider stores. */
const STEP = { input: 100, cacheWrite: 500, cacheRead: 400, output: 10 }

/** The limit tally's file, of its own. */
const limitsFile = Effect.provide(fresh("limits.json"), BunServices.layer)

/** The pool over memory outside systems, with the host's live stores and Worth over them; and the stores. */
const boot = Effect.gen(function* () {
  const uses = new Map<string, Schema.Json>()
  const limits = LimitsLive.layer(MemoryLedger.storage(uses), yield* limitsFile)
  const worth = Layer.provideMerge(WorthLayer.layer(PROVIDERS), stores())
  const externals = Layer.mergeAll(
    limits,
    worth,
    Logins.layer({ connections: new Map([[ANTHROPIC, [{ type: "credential", method: "oauth", id: "a", label: "Claude" }]]]), marks: [] }),
    Quota.layer(new Map([[ANTHROPIC, new Map([["a", { at: HOUR, windows: [{ name: "5h", utilization: 0.1, resetAt: 5 * HOUR }, { name: "7d", utilization: 0.1, resetAt: 6 * DAY }] }]])]]), new Map()),
    MemoryLedger.layer(new Map()), Fleet.layer(new Map()), Resets.layer(), Owner.layer(Owner.empty()), Peers.layer(new Map()),
  )
  const context = yield* Layer.build(Layer.provideMerge(Model.layer({ cacheLifeMs: HOUR, providers: { anthropic: ANTHROPIC }, paced: { openai: OPENAI, "opencode-go": GO } }), externals))
  return { pool: Context.get(context, Model.Pool), spends: Context.get(context, SpendStore), usage: Context.get(context, UsageStore) }
})


describe("the pool keeps each step's tokens beside the limit tally", () => {
  it.effect("under the step's message and login, as its provider reports them, once however often the step is told; none without a login", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR)
      const { pool, spends } = yield* boot
      yield* pool.place({ providerID: "anthropic", model: OPUS, sessionID: "ses-a", kind: "primary" })
      yield* pool.stepEnded("ses-a", 0, "msg-a", { providerID: "anthropic", model: OPUS, tokens: STEP })
      // A retry, a replay or another copy telling the same step again.
      yield* pool.stepEnded("ses-a", 0, "msg-a", { providerID: "anthropic", model: OPUS, tokens: STEP })
      yield* pool.stepEnded("ses-o", 0, "msg-o", { providerID: "openai", model: SOL, tokens: STEP, credentialID: "cred_sol" })
      yield* pool.stepEnded("ses-o", 0, "msg-o", { providerID: "openai", model: SOL, tokens: STEP, credentialID: "cred_sol" })
      // A paced step the host named no login for is nobody's.
      yield* pool.stepEnded("ses-g", 0, "msg-g", { providerID: "opencode-go", model: "deepseek-v4.1-flash", tokens: STEP })
      const kept = yield* Effect.forEach(["anthropic", "chatgpt", "go"], (id) => spends.since(ProviderId.make(id), 0))
      expect(kept).toEqual([
        [{ id: "msg-a", provider: ProviderId.make("anthropic"), account: AccountId.make("a"), family: "Opus", at: HOUR, tokens: STEP }],
        [{ id: "msg-o", provider: ProviderId.make("chatgpt"), account: AccountId.make("cred_sol"), family: "sol", at: HOUR, tokens: { ...STEP, cacheWrite: 0 } }],
        [],
      ])
    }).pipe(Effect.scoped))
})

describe("the limits' answer shows where each window stands beside the tally's line", () => {
  it.effect("no spend kept yet, then one provider with kept tokens, then two; the tally's line is as it was", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(HOUR)
      const { pool, usage } = yield* boot
      const none = yield* pool.limits
      yield* pool.place({ providerID: "anthropic", model: OPUS, sessionID: "ses-a", kind: "primary" })
      yield* pool.stepEnded("ses-a", 0, "msg-a", { providerID: "anthropic", model: OPUS, tokens: STEP })
      // The login's meter read after the step: where it stands is the reading; a window never read is held.
      yield* TestClock.adjust(60_000)
      yield* usage.record(recordsOf(ProviderId.make("anthropic"), AccountId.make("a"), { at: HOUR + 60_000, windows: [{ span: rolling(300), used: 0.1, resetsAt: 5 * HOUR }, { span: rolling(10_080), used: 0.2, resetsAt: 6 * DAY }] }))
      const one = yield* pool.limits
      yield* pool.stepEnded("ses-o", 0, "msg-o", { providerID: "openai", model: SOL, tokens: STEP, credentialID: "cred_sol" })
      const two = yield* pool.limits
      expect([none, one, two].map((each) => each.worth)).toEqual([
        "worth: no spend kept yet",
        "worth: anthropic a 5h 10.0% (10.0–10.0), 7d 20.0% (20.0–20.0), 7d:Fable held unread",
        "worth: anthropic a 5h 10.0% (10.0–10.0), 7d 20.0% (20.0–20.0), 7d:Fable held unread; chatgpt cred_sol 5h held unread, 7d held unread",
      ])
    }).pipe(Effect.scoped))
})
