// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A usage reading is a set of windows, each REPORTED, ABSENT or UNKNOWN
// (mods/pool/quota.ts `WindowReading`), through the whole plugin stack: the
// usage endpoint's answer in each layout, the pace, the request it admits or
// holds, and the status a person reads.
// Split with pool-usage-windows-mixed.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-usage-windows.fixture.ts).
import { Effect, Option, Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { fixture, fleet, HOUR, POOL, quota, refunds, type UsageLayout } from "./pool-reset-backed-pace.fixture.ts"
import { WEEK_ONLY, FULL } from "./pool-usage-windows.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-usage-windows.sim.test.ts")

const NO_WEEK: UsageLayout = { five_hour: "window", seven_day: "absent", extra: false }
const NONE: UsageLayout = { five_hour: "absent", seven_day: "absent", extra: false }
const CHANGED: UsageLayout = { five_hour: "unrecognised", seven_day: "window", extra: true }

/** The anthropic pool's accounts as the status method answers, as far as these checks read them. */
const statusOf = Schema.decodeUnknownSync(Schema.Struct({
  anthropic: Schema.Struct({
    accounts: Schema.Array(Schema.Struct({
      credentialID: Schema.String,
      noRoom: Schema.Boolean,
      hold: Schema.optionalKey(Schema.Struct({ kind: Schema.String, until: Schema.Number })),
      reading: Schema.optionalKey(Schema.Struct({
        windows: Schema.Array(Schema.Struct({ name: Schema.String, utilization: Schema.Number })),
        absent: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
        unrecognised: Schema.optionalKey(Schema.Array(Schema.String)),
      })),
    })),
  }),
}))

const sends = (layout: UsageLayout, week = 0.2) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(week, 0.1) }, refunds)
    made.layouts.a = layout
    const { world, session, pace, primary } = yield* fleet(made)
    const id = yield* session("windows")
    const answer = yield* pace(id)
    yield* world.prompt(id, "go out on the account's reported windows")
    yield* world.until(() => primary().length > 0, HOUR)
    const status = statusOf(yield* world.rpc(POOL, "status", {}))
    return { answer, sent: primary().map((request) => request.account), status }
  })

seeded("every window a usage read reports is kept in the usage store, a record each under the provider, the login and the window", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(0.2, 0.1) }, refunds)
    made.layouts.a = FULL
    const { world, session, pace, primary } = yield* fleet(made)
    const id = yield* session("usage kept")
    yield* pace(id)
    yield* world.prompt(id, "go out once the account was read")
    yield* world.until(() => primary().length > 0, HOUR)
    const status = statusOf(yield* world.rpc(POOL, "status", {}))
    const read = (status.anthropic.accounts[0]?.reading?.windows ?? []).map((window) => window.name)
    const kept = [...Option.getOrElse(Option.fromUndefinedOr(world.storage.get("dotfiles-opencode.pool")), () => new Map<string, unknown>()).keys()]
      .flatMap((key) => Option.toArray(Option.fromNullishOr(/^usage\/anthropic\/a\/([^/]+)\//.exec(key))).map((found) => decodeURIComponent(found[1] ?? "")))
    expect(read.length).toBeGreaterThan(0)
    expect([...new Set(kept)].sort()).toEqual([...new Set(read)].sort())
  }),
)

seeded("an account whose five-hour limit is removed (Ultra) is admitted on its week, and its status says the window is absent", ({ expect }) =>
  Effect.gen(function* () {
    const { answer, sent, status } = yield* sends(WEEK_ONLY)
    expect(answer).toMatchObject({ ok: true, admission: "ordinary", eligible: ["a"] })
    expect(sent).toEqual(["a"])
    expect(status.anthropic.accounts[0]?.reading).toMatchObject({ absent: [{ name: "5h" }] })
  }),
)

seeded("an account with no weekly window is admitted with nothing to pace, its 5-hour window still read", ({ expect }) =>
  Effect.gen(function* () {
    const { answer, sent, status } = yield* sends(NO_WEEK, 0.9)
    expect(answer).toMatchObject({ ok: true, measured: true, eligible: ["a"] })
    expect(answer.reason).toContain("no weekly window to pace")
    expect(sent).toEqual(["a"])
    expect(status.anthropic.accounts[0]?.reading).toMatchObject({ absent: [{ name: "7d" }], windows: expect.arrayContaining([expect.objectContaining({ name: "5h" })]) })
  }),
)

seeded("an account that reports no usage window at all is admitted, and says so", ({ expect }) =>
  Effect.gen(function* () {
    const { answer, sent } = yield* sends(NONE)
    expect(answer).toMatchObject({ ok: true, measured: true })
    expect(answer.reason).toContain("no usage windows at all")
    expect(sent).toEqual(["a"])
  }),
)

seeded("an unrecognised five-hour shape and a spent window the pool does not know: the week binds, the shape change is named, nothing holds forever", ({ expect }) =>
  Effect.gen(function* () {
    const { answer, sent, status } = yield* sends(CHANGED)
    expect(answer).toMatchObject({ ok: true, eligible: ["a"] })
    expect(sent).toEqual(["a"])
    const account = status.anthropic.accounts[0]
    expect(account?.hold).toBeUndefined()
    expect(account?.noRoom).toBe(false)
    expect(account?.reading).toMatchObject({ unrecognised: ["five_hour"], windows: expect.arrayContaining([{ name: "seven_day_newcomer", utilization: 1 }]) })
    expect(account?.reading?.absent).toBeUndefined()
  }),
)

seeded("the shape changes mid-run with a stored hold: a removed limit ends the hold at that read; a limit that returns spent holds at that read", ({ expect }) =>
  Effect.gen(function* () {
    const spent = { ...quota(0.2, 0.1), fiveHour: { utilization: 1, resetAt: World.START + 3 * HOUR } }
    const made = fixture({ a: spent }, refunds)
    made.layouts.a = FULL
    const { world, session, pace, primary } = yield* fleet(made)
    const id = yield* session("shape_change")
    const held = yield* pace(id)
    expect(held).toMatchObject({ ok: false })
    expect(statusOf(yield* world.rpc(POOL, "status", {})).anthropic.accounts[0]?.hold).toMatchObject({ kind: "usage-limit", until: World.START + 3 * HOUR })
    // The provider removes the account's five-hour limit: the next read ends the stored hold.
    made.layouts.a = WEEK_ONLY
    yield* world.advance(20_000)
    expect(statusOf(yield* world.rpc(POOL, "status", {})).anthropic.accounts[0]?.hold).toBeUndefined()
    expect(yield* pace(id)).toMatchObject({ ok: true, eligible: ["a"] })
    yield* world.prompt(id, "the removed limit holds nothing")
    yield* world.until(() => primary().length > 0, HOUR)
    // The limit comes back spent: it binds at the read that reports it, until its own reset.
    made.layouts.a = FULL
    yield* world.advance(20_000)
    expect(yield* pace(id)).toMatchObject({ ok: false, retryAt: World.START + 3 * HOUR })
    expect(statusOf(yield* world.rpc(POOL, "status", {})).anthropic.accounts[0]?.hold).toMatchObject({ kind: "usage-limit", until: World.START + 3 * HOUR })
  }),
)
