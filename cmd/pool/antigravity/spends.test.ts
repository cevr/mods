// The agy workers' turns as the pool keeps them: each turn is one Spend of the
// login it ran on, kept once in the host's SQLite SpendStore however often it
// is pulled (live, again, or by a backfill of the same row), and what one start
// spends is learned from the sessions' turns.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Clock, Effect, FileSystem, Layer, Option, Path } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "effect-bun-test"
import { PROVIDER } from "@dotfiles/opencode-pool/antigravity/data"
import { type AgyTurn, startTokens, turnSpendId, turnSpends } from "@dotfiles/opencode-pool/antigravity/spends"
import * as HostSpends from "@dotfiles/opencode-pool/opencode/spend-store"
import { AccountId } from "@dotfiles/opencode-pool/provider/domain"
import { SpendStore } from "@dotfiles/opencode-pool/provider/service"
import { agySpends, AgentTurns } from "./host.ts"

/** Wednesday 2 December 2026, noon in Knowlton. */
const NOW = Date.parse("2026-12-02T17:00:00Z")

/** The fake agy's turn (scenarios/fake-agy.ts): 2000 in with 1500 of them cached, 100 out, 40 of thought. */
const turn = (sessionID: string, at: number, login: Option.Option<string> = Option.some("main"), model = "gemini-4-neon-high"): AgyTurn => ({
  at,
  sessionID,
  model,
  tokens: { input: 2000, output: 100, cacheRead: 1500, cacheWrite: 0, thought: 40 },
  ...Option.match(login, { onNone: () => ({}), onSome: (label) => ({ login: label }) }),
})

/** The host's SpendStore in a SQLite file of the test's own. */
const store = Layer.unwrap(
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "pool-agy-spends-" })
    return HostSpends.layer((yield* Path.Path).join(dir, HostSpends.FILE))
  }),
).pipe(Layer.orDie, Layer.provide(BunServices.layer))

describe("agy turns as spends", () => {
  it.effect("a turn is its login's spend under agy-turn:<sessionID>:<at>, its uncached input and its thinking as output; a turn with no login is nobody's", () =>
    Effect.sync(() => {
      const [one, ...rest] = turnSpends([turn("ses_a", 1_000), turn("ses_b", 2_000, Option.none())])
      expect(rest).toEqual([])
      expect(one).toEqual({ id: "agy-turn:ses_a:1000", provider: PROVIDER.id, account: AccountId.make("main"), family: "Gemini", at: 1_000, tokens: { input: 500, cacheWrite: 0, cacheRead: 1500, output: 140 } })
      expect(turnSpendId({ sessionID: "ses_a", at: 1_000 })).toBe("agy-turn:ses_a:1000")
    }),
  )

  it.effect("one start is worth the mean of the sessions' turns, by family; none known before a turn is kept", () =>
    Effect.sync(() => {
      expect(startTokens([])).toEqual({})
      const spends = turnSpends([turn("ses_a", 1), turn("ses_a", 2), turn("ses_b", 3)])
      expect(startTokens(spends)).toEqual({ Gemini: { input: 750, cacheWrite: 0, cacheRead: 2250, output: 210 } })
    }),
  )

  it.effect.layer(store)("a turn pulled again, by a replay or a backfill of the same row, is kept once in the host's SQLite store", () =>
    Effect.gen(function* () {
      const kept = yield* SpendStore
      yield* TestClock.setTime(NOW)
      const now = yield* Clock.currentTimeMillis
      const turns = [turn("ses_a", now - 60_000), turn("ses_a", now - 30_000), turn("ses_b", now - 10_000, Option.some("second"))]
      const source = { turns: Option.some(AgentTurns.of({ turns: Effect.succeed(turns) })), store: Option.some(kept) }
      const first = yield* agySpends(source)(now - 3_600_000)
      const again = yield* agySpends(source)(now - 3_600_000)
      // A backfill of the same rows keeps the same ids.
      yield* kept.record(turnSpends(turns))
      const stored = yield* kept.since(PROVIDER.id, 0)
      expect(stored.map((spend) => spend.id)).toEqual(turns.map(turnSpendId))
      expect([first.length, again.length]).toEqual([3, 3])
      expect(stored.map((spend) => spend.account)).toEqual(["main", "main", "second"].map((label) => AccountId.make(label)))
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.effect("with no store (or one that does not answer) the width counts the agent's turns alone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW)
      const now = yield* Clock.currentTimeMillis
      const turns = [turn("ses_a", now - 60_000)]
      const alone = yield* agySpends({ turns: Option.some(AgentTurns.of({ turns: Effect.succeed(turns) })), store: Option.none() })(now - 3_600_000)
      expect(alone.map((spend) => spend.id)).toEqual(turns.map(turnSpendId))
      expect(yield* agySpends({ turns: Option.none(), store: Option.none() })(0)).toEqual([])
    }),
  )
})
