// The pool on memory layers lifting a hold by hand: a model refused on every login, listed; the report holding a
// variant with its model; a lift on every login that the ledger forgets, so a waiter's
// next recheck is admitted with no restart and a restored pool has no such hold; the lifted login held again by the
// next refusal; a login's own hold lifted by its log hash, a sign-in refused with why.
import { describe, expect, it } from "effect-bun-test"
import { Context, Effect, Layer, Logger, Option, Schema } from "effect"
import { PoolId } from "../account-pool.ts"
import { CACHE_LIFE_MS } from "../accounts.ts"
import { logAccount } from "../log-account.ts"
import * as Model from "../model.ts"
import type { QuotaReading } from "../quota.ts"
import * as FleetTest from "./fleet.ts"
import * as LedgerTest from "./ledger.ts"
import * as LoginsTest from "./logins.ts"
import * as OwnerTest from "./owner.ts"
import * as PeersTest from "./peers.ts"
import * as QuotaTest from "./quota.ts"
import * as ResetsTest from "./resets.ts"
import { TestClock } from "effect/testing"

const HOUR = 3_600_000
const T0 = 1_800_000_000_000
const ANTHROPIC = PoolId.make("anthropic")
const LOGINS = ["cred_a", "cred_b"]
const MODEL = "claude-haiku-4-5"
const open = (now: number): QuotaReading => ({ at: now, windows: [{ name: "5h", utilization: 0.1, resetAt: now + 2 * HOUR }, { name: "7d", utilization: 0.1, resetAt: now + 72 * HOUR }] })

/** The pool on memory layers over the ledger `stored`, each login read open. */
const world = (stored: Map<string, Schema.Json>, now: number) => {
  const integration: LoginsTest.Integration = {
    connections: new Map([[ANTHROPIC, LOGINS.map((id) => ({ type: "credential" as const, method: "oauth" as const, id, label: id }))]]),
    marks: [],
  }
  const externals = Layer.mergeAll(
    LoginsTest.layer(integration),
    QuotaTest.layer(new Map([[ANTHROPIC, new Map(LOGINS.map((id) => [id, open(now)]))]])),
    LedgerTest.layer(stored),
    PeersTest.layer(new Map()),
    FleetTest.layer(),
    ResetsTest.layer(new Map()),
    OwnerTest.layer(OwnerTest.empty()),
  )
  return Effect.map(Layer.build(Model.layer({ providers: { anthropic: ANTHROPIC }, cacheLifeMs: CACHE_LIFE_MS }).pipe(Layer.provide(externals))), (services) => Context.get(services, Model.Pool))
}

/** The pool's log lines, as text. */
const logged = () => {
  const lines: Array<string> = []
  const logger = Logger.make(({ message }) => void lines.push([message].flat().map(String).join(" ")))
  return { lines, logger }
}

const refused = (credentialID: string, errorType: string) =>
  ({ providerID: "anthropic", sessionID: "ses_x", kind: "primary" as const, status: 403, credentialID, model: MODEL, errorType })

describe("the pool lifts a hold by hand", () => {
  it.effect("a model refused on every login: listed and held in the report, variant too; lifted, the ledger forgets it, a waiter is admitted, a restore has none, the next refusal holds again", () => {
    const { lines, logger } = logged()
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const stored = new Map<string, Schema.Json>()
      const pool = yield* world(stored, T0)
      yield* Effect.forEach(LOGINS, (credentialID) => pool.responded(refused(credentialID, "permission_error")), { discard: true })
      expect((yield* pool.holds).map((row) => [row.account, row.model, row.kind])).toEqual(LOGINS.map((id) => [logAccount(id), MODEL, "unauthorized"]))
      expect((yield* pool.pace("anthropic", MODEL, "ses_waiter")).ok).toBe(false)
      // The report holds the variant with its model.
      const report = yield* pool.available([{ providerID: "anthropic", model: MODEL }, { providerID: "anthropic", model: `${MODEL}#high` }], new Set(), "ses_waiter")
      expect(report.flatMap((each) => each.models.map((model) => [model.name, model.verdict._tag]))).toEqual([[`anthropic/${MODEL}`, "Held"], [`anthropic/${MODEL}#high`, "Held"]])
      // Lifted on every login of the pool, one log line each.
      const answer = yield* pool.lift({ pool: "anthropic", model: MODEL })
      expect(answer.refused).toEqual([])
      expect(answer.lifted.map((row) => [row.account, row.model])).toEqual(LOGINS.map((id) => [logAccount(id), MODEL]))
      expect(lines.filter((line) => line.startsWith("pool: by hand: lifted"))).toHaveLength(2)
      expect(yield* pool.holds).toEqual([])
      expect([...stored.keys()].filter((key) => key.includes("model-hold"))).toEqual([])
      // A waiter's next recheck is admitted, and a request goes out, with no restart.
      expect((yield* pool.pace("anthropic", MODEL, "ses_waiter")).ok).toBe(true)
      const placed = yield* pool.place({ providerID: "anthropic", model: MODEL, sessionID: "ses_waiter", kind: "primary" })
      expect(LOGINS.some((id) => Option.exists(Option.fromUndefinedOr(placed), (on) => on.credentialID === id))).toBe(true)
      // A pool restored from the same ledger has no such hold.
      expect(yield* (yield* world(stored, T0)).holds).toEqual([])
      // Not trusted: the next refusal holds the login again at once.
      yield* pool.responded(refused("cred_a", "permission_error"))
      expect((yield* pool.holds).map((row) => [row.account, row.model])).toEqual([[logAccount("cred_a"), MODEL]])
      // No log line names a login's id or label.
      expect(lines.some((line) => LOGINS.some((id) => line.includes(id)))).toBe(false)
    }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
  })

  it.effect("a login's own hold is lifted by its log hash; a sign-in is refused with why; an unknown account or pool is refused", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const stored = new Map<string, Schema.Json>([
        ["anthropic/hold/cred_a", { kind: "rate-limit", at: T0, until: T0 + 4 * HOUR, refusedUntil: T0 + 4 * HOUR }],
        ["anthropic/hold/cred_b", { kind: "signin", at: T0, until: T0 + HOUR }],
      ])
      const pool = yield* world(stored, T0)
      expect((yield* pool.holds).map((row) => [row.account, row.kind])).toEqual([[logAccount("cred_a"), "rate-limit"], [logAccount("cred_b"), "signin"]])
      const lifted = yield* pool.lift({ pool: "anthropic", account: logAccount("cred_a") })
      expect(lifted.lifted.map((row) => [row.account, row.kind])).toEqual([[logAccount("cred_a"), "rate-limit"]])
      expect(stored.has("anthropic/hold/cred_a")).toBe(false)
      const signin = yield* pool.lift({ pool: "anthropic", account: logAccount("cred_b") })
      expect(signin.lifted).toEqual([])
      expect(signin.refused.map((each) => each.reason.includes("a lift proves nothing of a sign-in"))).toEqual([true])
      expect(stored.has("anthropic/hold/cred_b")).toBe(true)
      expect((yield* pool.lift({ pool: "anthropic", account: "acct:000000000000" })).refused.map((each) => each.reason)).toEqual(["no login of the pool is that account"])
      expect((yield* pool.lift({ pool: "nowhere", account: logAccount("cred_a") })).refused.map((each) => each.reason)).toEqual(["no such pool on this server"])
      expect((yield* (yield* world(stored, T0)).holds).map((row) => row.account)).toEqual([logAccount("cred_b")])
    }))
})
