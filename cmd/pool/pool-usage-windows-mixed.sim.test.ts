// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A usage reading is a set of windows, each REPORTED, ABSENT or UNKNOWN
// (mods/pool/quota.ts `WindowReading`), through the whole plugin stack: the
// usage endpoint's answer in each layout, the pace, the request it admits or
// holds, and the status a person reads.
// Split with pool-usage-windows.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-usage-windows.fixture.ts).
import { Effect, Option, Schema } from "effect"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { spentAccount } from "../../tests/fake-chatgpt.ts"
import { decodePace, fixture, fleet, HOUR, POOL, quota, refunds, type UsageLayout } from "./pool-reset-backed-pace.fixture.ts"
import { WEEK_ONLY, FULL } from "./pool-usage-windows.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-usage-windows-mixed.sim.test.ts")

const MINUTE = 60_000

const NULL = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Null))("null")
/** The ChatGPT usage answer, as far as a weekly-only plan rewrites it. */
const decodeUsage = Schema.decodeUnknownSync(Schema.StructWithRest(
  Schema.Struct({ rate_limit: Schema.StructWithRest(Schema.Struct({ secondary_window: Schema.Json }), [Schema.Record(Schema.String, Schema.Json)]) }),
  [Schema.Record(Schema.String, Schema.Json)],
))

seeded("a mixed pool: the weekly-only account takes the work while the other's five-hour window is spent", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ a: quota(0.2, 0.1), b: { ...quota(0.2, 0.1), fiveHour: { utilization: 1, resetAt: World.START + 3 * HOUR } } }, refunds)
    made.layouts.a = WEEK_ONLY
    const { world, session, pace, primary } = yield* fleet(made)
    const id = yield* session("mixed")
    expect(yield* pace(id)).toMatchObject({ ok: true, eligible: ["a"] })
    yield* world.prompt(id, "go where there is room")
    yield* world.until(() => primary().length > 0, HOUR)
    expect(primary().map((request) => request.account)).toEqual(["a"])
  }),
)

seeded("an OpenAI account whose usage answer has no five-hour window reads it ABSENT, not unread, and is paced on its week", ({ seed, expect }) =>
  Effect.gen(function* () {
    const account = Provider.accounts(seed, ["sol"]).sol
    const quotaOf = ChatGPT.make()
    quotaOf.accounts.set("fixture", { ...spentAccount(account.access, "never-claim", World.START, 20), fiveHour: 0, credits: [] })
    const world = World.make({
      seed, model: { providerID: "openai", id: "gpt-6.2-fixture" }, script: () => World.say("unused"),
      provider: { id: "openai", baseURL: "http://127.0.0.1:11", handle: () => Effect.succeed(new Response("data: {\"type\":\"message_stop\"}\n\n")) },
      integrations: { openai: [{ id: "cred_sol", label: "Sol", ...account, expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }] },
    })
    // A weekly-only plan, as measured on 2026-11-05: the week in the first slot, the second `null`.
    const weekOnly = (request: Request) =>
      Effect.gen(function* () {
        const response = yield* quotaOf.handle(request)
        const body = decodeUsage(yield* Effect.promise(() => response.json()))
        return Response.json({ ...body, rate_limit: { ...body.rate_limit, primary_window: body.rate_limit.secondary_window, secondary_window: NULL } })
      })
    const chatgpt = { ...quotaOf, handle: (request: Request) => Option.match(Option.liftPredicate(request, (each) => each.url === ChatGPT.USAGE_URL), { onNone: () => quotaOf.handle(request), onSome: weekOnly }) }
    const network = Provider.make({ seed, accounts: {}, chatgpt }, world.runtime)
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: "/scratch/openai-windows",
      options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0.1, resets: false, usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    yield* world.advance(20_000)
    const status = Schema.decodeUnknownSync(Schema.Struct({ openai: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ reading: Schema.optionalKey(Schema.Unknown) })) }) }))(yield* world.rpc(POOL, "status", {}))
    expect(status.openai.accounts[0]?.reading).toMatchObject({ windows: [{ name: "7d", utilization: 0.2 }], absent: [{ name: "5h" }], unrecognised: [] })
    const answer = decodePace(yield* world.rpc(POOL, "pace", { providerID: "openai", model: "gpt-6.2-fixture" }))
    expect(answer).toMatchObject({ ok: true, measured: true })
  }),
)

const STALE_AFTER_CHANGE: ReadonlyArray<readonly [string, UsageLayout]> = [
  ["unchanged control", FULL],
  ["seven_day unrecognised", { five_hour: "window", seven_day: "unrecognised", extra: false }],
  ["seven_day missing", { five_hour: "window", seven_day: "missing", extra: false }],
  ["five_hour missing", { five_hour: "missing", seven_day: "window", extra: false }],
  ["five_hour unrecognised", { five_hour: "unrecognised", seven_day: "window", extra: false }],
]

for (const [label, changed] of STALE_AFTER_CHANGE) {
  seeded(`a previously reported window turning UNKNOWN (${label}) does not hold after 40 min idle`, ({ expect }) =>
    Effect.gen(function* () {
      const made = fixture({ a: quota(0.2, 0.1) }, refunds)
      made.layouts.a = FULL
      const { world, session, pace, primary } = yield* fleet(made, { sweepMinutes: 10 })
      const id = yield* session("stale_unknown")
      expect(yield* pace(id)).toMatchObject({ ok: true })
      yield* world.prompt(id, "first request on reported windows")
      yield* world.until(() => primary().length > 0, HOUR)
      const first = primary().length
      made.layouts.a = changed
      yield* world.advance(40 * MINUTE)
      expect(yield* pace(id)).toMatchObject({ ok: true })
      yield* world.prompt(id, "second request after 40 min idle under changed layout")
      const sent = yield* world.until(() => primary().length > first, 2 * HOUR).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
      expect(sent).toBe(true)
    }),
  )
}
