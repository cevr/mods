// A hold lifted by hand over the pool's own hand protocol (cmd/pool/lift.ts's route), on a server that keeps running:
// the hold is listed, lifted, listed no more, and the subagent whose turn the hold ended is woken at once, long before
// the hold's own end, by the wake a hold's end takes. Two copies of the plugin: the one asked lifts and logs, the
// other folds the same lift. A sign-in is refused with why.
import { Array as Arr, Effect, Option, Schema } from "effect"
import { logAccount } from "@dotfiles/opencode-pool/log-account"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { MINUTE, WORK, POOL, HOLD_ROW, ANSWER } from "./pool-hold-wake.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-lift.sim.test.ts")

const OTHER = "/scratch/wake-other"
const HAND = "dotfiles-opencode.pool-hand"
const DAY = 24 * 60 * MINUTE
const ACCOUNT = logAccount("cred_first")

const Rows = Schema.decodeUnknownSync(Schema.Struct({ holds: Schema.Array(Schema.Struct({ pool: Schema.String, account: Schema.String, kind: Schema.String, until: Schema.Number })) }))
const Lifted = Schema.decodeUnknownSync(Schema.Struct({
  lifted: Schema.Array(Schema.Struct({ account: Schema.String, kind: Schema.String })),
  refused: Schema.Array(Schema.Struct({ reason: Schema.String })),
}))

seeded("a hold lifted by hand: listed, lifted, gone from the list, and the subagent it held is woken at once, with no restart", ({ seed, expect }) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first"])
    const sends: Array<number> = []
    const world: World.World = World.make({
      seed,
      sendRefusal: false,
      script: () => World.say(""),
      anthropic: {
        accounts,
        script: ({ body }) => {
          const tools = body["tools"]
          if (!Array.isArray(tools) || tools.length === 0) return { kind: "ok", text: "Title" }
          if (!line(body).includes("the held work")) return { kind: "ok", text: "parent heard" }
          sends.push(world.now())
          return { kind: "ok", text: ANSWER }
        },
      },
      integrations: { anthropic: Arr.map(Object.values(accounts), (account) => ({ id: "cred_first", label: "Anthropic 1", ...account, expires: World.START + 2 * DAY })) },
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* Effect.forEach([WORK, OTHER], (directory) =>
      world.load(Plugins.pool(), { directory, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } }), { discard: true })
    const until = world.now() + DAY
    Option.match(Option.fromUndefinedOr(world.storage.get(POOL)), { onNone: () => {}, onSome: (rows) => void rows.set(HOLD_ROW, { kind: "rate-limit", at: world.now(), until }) })
    const parent = yield* world.session(WORK, { title: "the parent" })
    const session = yield* world.session(WORK, { parentID: parent, title: "the held unit" })
    yield* world.prompt(session, "do the held work")
    yield* world.advance(MINUTE)
    const running = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(session)), (entry) => entry.running)
    expect(running()).toBe(false)
    expect(sends).toEqual([])
    const listed = Rows(yield* world.rpc(HAND, "holds", {}))
    expect(listed.holds.map((row) => [row.pool, row.account, row.kind, row.until])).toEqual([["anthropic", ACCOUNT, "rate-limit", until]])
    const lifted = Lifted(yield* world.rpc(HAND, "lift", { pool: "anthropic", account: ACCOUNT }))
    expect(lifted.lifted.map((row) => [row.account, row.kind])).toEqual([[ACCOUNT, "rate-limit"]])
    expect(Rows(yield* world.rpc(HAND, "holds", {})).holds).toEqual([])
    expect(Rows(yield* world.rpc(HAND, "holds", {}, OTHER)).holds).toEqual([])
    const liftedAt = world.now()
    yield* world.advance(MINUTE)
    yield* world.until(() => sends.length > 0 && !running(), 5 * MINUTE)
    expect(sends).toHaveLength(1)
    expect(Option.getOrThrow(Option.fromUndefinedOr(sends[0])) - liftedAt).toBeLessThan(5 * MINUTE)
    expect(world.messages(session).map(line).some((text) => text.includes(ANSWER))).toBe(true)
    // One log line says it, by hand, with the account's hash and never its id or label.
    const said = world.logs().filter((entry) => String(entry.message).includes("by hand: lifted"))
    expect(said).toHaveLength(1)
    expect(String(said[0]?.message)).toContain(ACCOUNT)
    expect(world.logs().some((entry) => String(entry.message).includes("cred_first") && String(entry.message).includes("by hand"))).toBe(false)
    // A sign-in is never lifted: the answer says why.
    Option.match(Option.fromUndefinedOr(world.storage.get(POOL)), { onNone: () => {}, onSome: (rows) => void rows.set(HOLD_ROW, { kind: "signin", at: world.now(), until: world.now() + 60 * MINUTE }) })
    const refused = Lifted(yield* world.rpc(HAND, "lift", { pool: "anthropic", account: ACCOUNT }))
    expect(refused.lifted).toEqual([])
    expect(refused.refused[0]?.reason).toContain("a lift proves nothing of a sign-in")
  }))
