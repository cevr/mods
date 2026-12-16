// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A login whose window is spent is held until that window's reset, and every place that says why (the start's pace,
// the request's pace, the hold row and the pool's status) names the window and its reset: a spent month is held
// some 25 days, past the 7-day bound on a refusal, yet its hold is never read back as an unreadable record, before
// or after a restart. A store an older build wrote, its long hold naming no window, opens with the window named
// from the login's stored reading.
import { Effect, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { rowText } from "./lift.ts"
import { DAY, decode, goWorld, HOUR, KEY, MODEL, POOL, retryOf } from "./pool-go.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go-spent-window.sim.test.ts")

const HAND = "dotfiles-opencode.pool-hand"
const HOLD_KEY = "opencode-go/hold/cred_go"
const Row = Schema.Struct({
  pool: Schema.String,
  account: Schema.String,
  model: Schema.optionalKey(Schema.String),
  kind: Schema.String,
  until: Schema.Number,
  learned: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.String),
  causeOnly: Schema.optionalKey(Schema.Boolean),
})
const Holds = Schema.decodeUnknownSync(Schema.Struct({ holds: Schema.Array(Row) }))

type Spent = { readonly meter: "rolling" | "weekly" | "monthly"; readonly words: string; readonly resetIn: number }
const SPENT: ReadonlyArray<Spent> = [
  { meter: "monthly", words: "month window", resetIn: 25 * DAY },
  { meter: "weekly", words: "weekly window", resetIn: 4 * DAY },
  { meter: "rolling", words: "5-hour window", resetIn: 3 * HOUR },
]

/** The three meters with `spent`'s at 100% until its reset, the others with room. */
const meters = (spent: Spent) => {
  const room = { rolling: Go.meter(0, World.START + 5 * 60_000), weekly: Go.meter(15, World.START + 4 * DAY), monthly: Go.meter(5, World.START + 25 * DAY) }
  return { ...room, [spent.meter]: Go.meter(100, World.START + spent.resetIn) }
}
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** What the start, the request, the row and the status say of the login, and when the start may go again. */
const said = (world: World.World, launch: () => Effect.Effect<ReturnType<typeof decode>, unknown>) =>
  Effect.gen(function* () {
    const start = yield* launch()
    const request = decode(yield* world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id, dispatch: true }))
    const holds = Holds(yield* world.rpc(HAND, "holds", {}))
    const row = Option.fromUndefinedOr(holds.holds.find((each) => !("model" in each)))
    const status = printed(yield* world.rpc(POOL, "status", {}))
    return {
      texts: { start: start.reason, request: request.reason, row: Option.getOrElse(Option.map(row, rowText), () => "no row"), status },
      retry: retryOf(start),
      until: Option.map(row, (each) => each.until),
    }
  })

const expectNamed = (expect: typeof import("bun:test").expect, seen: { readonly texts: Record<string, string>; readonly retry: Option.Option<number>; readonly until: Option.Option<number> }, spent: Spent) => {
  const reset = World.START + spent.resetIn
  for (const [where, text] of Object.entries(seen.texts)) {
    const named = text.includes(spent.words) && text.includes(formatNotificationTime(reset))
    expect({ where, text: Option.getOrElse(Option.liftPredicate(text, () => !named), () => "named") }).toEqual({ where, text: "named" })
    expect({ where, unreadable: text.includes("unreadable") || text.includes("could not be read") }).toEqual({ where, unreadable: false })
  }
  // The start asks again at the reset, rounded up to the second the pace names (pace.ts `nextRetryAt`).
  expect(Option.map(seen.retry, (at) => at >= reset && at <= reset + 1_000)).toEqual(Option.some(true))
  expect(seen.until).toEqual(Option.some(reset))
}

for (const spent of SPENT) {
  seeded(`a login at 100% of its ${spent.words} is held until its reset, named on the start, the request, the row and the status, across a restart`, ({ seed, expect }) =>
    Effect.gen(function* () {
      const { backend, world, launch } = yield* goWorld(seed)
      backend.accounts.set(KEY, meters(spent))
      expectNamed(expect, yield* said(world, launch), spent)
      yield* world.advance(60_000)
      expectNamed(expect, yield* said(world, launch), spent)
      yield* world.restart
      expectNamed(expect, yield* said(world, launch), spent)
    }))
}

seeded("a store an older build wrote, its spent month held past the 7-day bound and naming no window, opens with the month named", ({ seed, expect }) =>
  Effect.gen(function* () {
    const spent = SPENT[0]!
    const reset = World.START + spent.resetIn
    const { backend, world, launch } = yield* goWorld(seed)
    backend.accounts.set(KEY, meters(spent))
    yield* launch()
    const store = world.storage.get(POOL)!
    // The older build's own record: the refusal's cause, its end at the month's reset, no window.
    const legacy = { kind: "usage-limit", until: reset, at: World.START, refusedUntil: reset, cause: "the OpenCode Go usage meter reads a window at its limit" }
    store.set(HOLD_KEY, legacy)
    yield* world.restart
    expectNamed(expect, yield* said(world, launch), spent)
    // The older build's restore of it: an unreadable record that keeps the original as raw.
    store.set(HOLD_KEY, { kind: "record-unreadable", until: world.now() + 7 * DAY, at: world.now(), cause: "the stored hold record could not be read", rawKind: "usage-limit", raw: legacy })
    yield* world.restart
    expectNamed(expect, yield* said(world, launch), spent)
  }))
