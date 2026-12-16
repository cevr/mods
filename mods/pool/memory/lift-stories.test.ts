// Lifting a hold by hand (the aggregate's `LiftHold`): the stories.
// The pool on memory layers is lift.test.ts beside it; the server's route, cmd/pool/pool-lift.sim.test.ts.
import { describe, expect, it } from "effect-bun-test"
import { Effect, Match } from "effect"
import * as Story from "@dotfiles/decider/story"
import {
  AccountPool,
  HoldLifted,
  LiftHold,
  LoginsListed,
  ModelRefused,
  RefuseRequest,
  RequestRefused,
  type AccountPoolState,
} from "../account-pool.ts"
import { DEFAULT_HOLD_MS, DEFAULT_RULES } from "../accounts.ts"
import type { Hold } from "../hold.ts"
import { MODEL_REFUSAL_MS } from "../quota.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T0 = 1_800_000_000_000

const pool = AccountPool(DEFAULT_RULES)
const story = Story.make(pool)
const recorded = Story.then
const accounts = (...credentials: ReadonlyArray<string>) => Story.given(LoginsListed.make({ credentials }))
const refusedHold: Hold = { kind: "unauthorized", until: T0 + MODEL_REFUSAL_MS, at: T0, refusedUntil: T0 + MODEL_REFUSAL_MS, cause: "the provider refused the model on this login" }
const refuseModel = (credentialID: string, model = "m") => RefuseRequest.make({ credentialID, kind: "unauthorized", model, scope: "model", retryAfterMs: MODEL_REFUSAL_MS })
const rateHold = (at: number): Hold => ({ kind: "rate-limit", until: at + DEFAULT_HOLD_MS, at, refusedUntil: at + DEFAULT_HOLD_MS, cause: "the provider refused the request" })

describe("a hold is lifted by hand", () => {
  it.effect("a login's own hold goes, and the next refusing answer holds the login again at once", () =>
    story(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "rate-limit" })),
      recorded(RequestRefused.make({ credentialID: "a", hold: rateHold(T0) })),
      Story.clock(T0 + MINUTE),
      Story.when(LiftHold.make({ credentialID: "a" })),
      recorded(HoldLifted.make({ credentialID: "a", hold: rateHold(T0) })),
      Story.state<AccountPoolState>({ ...pool.initial, credentials: ["a", "b"] }),
      // Not trusted: the next refusal holds it again, as for a login never held.
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "rate-limit" })),
      recorded(RequestRefused.make({ credentialID: "a", hold: rateHold(T0 + MINUTE) })),
    ))

  it.effect("a model's hold on a login goes, the login's other model holds stay, and the next refusal of it holds it again", () =>
    story(
      accounts("a"),
      Story.clock(T0),
      Story.when(refuseModel("a")),
      recorded(ModelRefused.make({ credentialID: "a", model: "m", hold: refusedHold })),
      Story.when(refuseModel("a", "n")),
      recorded(ModelRefused.make({ credentialID: "a", model: "n", hold: refusedHold })),
      Story.when(LiftHold.make({ credentialID: "a", model: "m" })),
      recorded(HoldLifted.make({ credentialID: "a", model: "m", hold: refusedHold })),
      Story.state<AccountPoolState>({ ...pool.initial, credentials: ["a"], modelHolds: { a: { n: refusedHold } } }),
      Story.when(refuseModel("a")),
      recorded(ModelRefused.make({ credentialID: "a", model: "m", hold: refusedHold })),
    ))

  it.effect("a sign-in or an unreadable record is never lifted, and the refusal says why; nor is a hold that is not there", () =>
    Effect.gen(function* () {
      const refusal = (holds: AccountPoolState["holds"], command: LiftHold) =>
        Effect.flip(pool.decide({ ...pool.initial, credentials: ["a"], holds }, command, T0)).pipe(
          Effect.map((rejection) => Match.value(rejection).pipe(Match.tag("NotLifted", (notLifted) => notLifted.reason), Match.orElse((other) => other._tag))))
      const signin = yield* refusal({ a: { kind: "signin", until: T0 + HOUR, at: T0 } }, LiftHold.make({ credentialID: "a" }))
      const unreadable = yield* refusal({ a: { kind: "record-unreadable", until: T0 + MINUTE, at: T0 } }, LiftHold.make({ credentialID: "a" }))
      const none = yield* refusal({}, LiftHold.make({ credentialID: "a" }))
      const noModel = yield* refusal({}, LiftHold.make({ credentialID: "a", model: "m" }))
      expect(signin).toContain("a lift proves nothing of a sign-in")
      expect(signin).toContain("signing in again")
      expect(unreadable).toContain("could not be read")
      expect([none, noModel]).toEqual(["the login holds no hold of its own", "the login holds no hold of m"])
    }))
})
