// The fold's migration (auto-r1 brief): the wakes and monitors pending in a store the wakes of a60a3276 wrote become rows
// of OpenCode's automation store once, at the first start, none lost and none doubled. On the simulated host
// (sim/world.ts), at 20 seeds: the plugin's storage is the one cmd/wake/fixtures/a60a3276-store.json holds, written by
// a60a3276's own `cmd/wake/server.ts` on the world a minute after it set two alarms, a notice, a repeat, a newSession
// alarm, a monitor every 5 s and a repeating monitor (the fixture's `said` keeps what each answered).
//
// - At the first start each becomes one running row naming it (the monitor at 5 s set to the 15 s floor), and
//   wake_list lists every one; reloads and an outage add no row.
// - Then each comes due once: each alarm's letter once, the notice once, the newSession alarm's session once, the
//   monitor's give-up once.
import { Effect, Option, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { active, fires, idOf, listedIds, naming, storeProbe } from "./automation-laws.ts"
import fixture from "./fixtures/a60a3276-store.json" with { type: "json" }

const { seeded } = simulationRunner("cmd/wake/automation-migration.sim.test.ts")

const WORK = "/scratch/project"
const SECOND = 1_000
const MINUTE = 60 * SECOND
const PROBE = "probe-ready"
const processes = (command: string) => {
  if (command === PROBE) return { exitCode: 0, stdout: "waiting\n", ms: 20 }
  return World.PROCESSES(command)
}

const Fixture = Schema.Struct({ session: Schema.String, at: Schema.Number, said: Schema.Array(Schema.String), store: Schema.Array(Schema.Tuple([Schema.String, Schema.Json])) })
const kept = Schema.decodeUnknownSync(Fixture)(fixture)
/** The ids the a60a3276 wakes answered with, in the order they were set: A, B (notify), C (repeat), D (newSession), E, F (monitors). */
const ids = kept.said.map(idOf)
const [alarmA, noticeB, repeatC, freshD, monitorE, monitorF] = ids

/** A wake's letters the session holds, or has waiting for its next turn. */
const heard = (world: World.World, sessionID: string, id: string) =>
  [...fires(world, sessionID), ...(world.sessions.get(sessionID)?.inbox ?? []).flatMap((item) => {
    if (item.type === "synthetic" && item.metadata["source"] === "wake") return [item]
    return []
  })].filter((message) => message.text.includes(id))

seeded("the wakes an a60a3276 store holds become one row each at the first start, none doubled by reloads, and each comes due once", ({ seed, expect }) =>
  Effect.gen(function* () {
    expect(ids.filter((id) => id === "")).toEqual([])
    const world = World.make({ seed, script: () => World.say("Noted."), processes })
    world.storage.set("dotfiles-opencode.wake", new Map(kept.store))
    const session = yield* world.session(WORK, { id: kept.session })
    yield* world.advance(kept.at - world.now())
    const store = storeProbe()
    yield* world.load(store.plugin, { directory: WORK })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.advance(SECOND)

    const perId = Effect.map(store.rows(session), (rows) => ids.map((id) => active(naming(rows, id)).length))
    expect(yield* perId).toEqual(ids.map(() => 1))
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output).toSorted()).toEqual(ids.toSorted())
    const fiveSeconds = active(naming(yield* store.rows(session), monitorE ?? ""))
    expect(fiveSeconds.map((row) => row.said.includes('"every":"15 seconds"'))).toEqual([true])

    // Reloads and an outage add no row.
    yield* world.restart
    // Between the two restarts, a wait of 0 to 20 seconds drawn from the seed: the reload lands anywhere in a check's interval.
    const between = (seed % 21) * SECOND
    yield* world.advance(between)
    yield* world.restart
    if (seed % 2 === 0) {
      yield* world.down
      yield* world.advance(MINUTE)
      yield* world.up
    }
    yield* world.advance(SECOND)
    expect(yield* perId).toEqual(ids.map(() => 1))

    // Each comes due once.
    const sessions = world.sessions.size
    yield* world.advance(45 * MINUTE)
    expect([alarmA, noticeB, repeatC].map((id) => heard(world, session, id ?? "").length)).toEqual([1, 1, 1])
    expect(world.sessions.size - sessions).toBe(1)
    expect(heard(world, session, freshD ?? "")).toEqual([])
    yield* world.advance(2 * 60 * MINUTE)
    expect(heard(world, session, monitorE ?? "").length).toBe(1)
    expect(Option.isSome(Option.fromUndefinedOr(monitorF))).toBe(true)
    expect(world.stale()).toEqual([])
  }),
)
