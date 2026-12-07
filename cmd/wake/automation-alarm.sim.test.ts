// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// R2 of the fold (mods/wake/SPEC.md): an alarm is an automation. On the simulated host (sim/world.ts), each test at
// 20 seeds; the plugin is `cmd/wake/server.ts`'s `make` on the world's context (sim/plugins.ts), set through the
// `wake` tool as a session's model calls it; the store is read as automation-laws.ts says.
//
// W1: one fire is one message, across a reload, an outage and a failed write at any point around the due time.
// W2: a fire the session refuses (it is archived) is written again as a row, never lost, and arrives once.
// W3: a fire late by an outage says how late, measured from the row's due time.
// None of them needs run-now: each row runs at its own time on the world's clock, or at the server's start.
import { Effect, Option } from "effect"
import { durationOf } from "@dotfiles/opencode-wake/message"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as Plugins from "../../sim/plugins.ts"
import { below, generator } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { active, fires, idOf, listedIds, naming, storeProbe } from "./automation-laws.ts"

const { seeded } = simulationRunner("cmd/wake/automation-alarm.sim.test.ts")

const WORK = "/scratch/project"
const SECOND = 1_000
const MINUTE = 60 * SECOND

/** One world with the wakes and the law's store reader loaded for the project, and a root session. */
const boot = (seed: number) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("Noted.") })
    const store = storeProbe()
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(store.plugin, { directory: WORK })
    const session = yield* world.session(WORK)
    const rest = world.until(() => world.sessions.get(session)?.running !== true, 10 * MINUTE)
    return { world, store, session, rest }
  })

/** The server down for `ms`, then up on the same storage and sessions. */
const outage = (world: World.World, ms: number) => world.down.pipe(Effect.andThen(world.advance(ms)), Effect.andThen(world.up))

seeded("an alarm is one row of the automation list until it fires, and one fire is one message across reloads, outages and failed writes", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, rest } = yield* boot(seed)
    const random = generator(`automation-alarm:${seed}`)
    const seconds = 60 + below(random, 600)
    const answer = yield* world.tool(session, "wake", { afterSeconds: seconds, note: "ALPHA: check that the build finished" })
    const id = idOf(answer.output)
    const dueAt = world.now() + seconds * SECOND
    expect(id).not.toBe("")

    // Until it fires the alarm is one active row of the session's automation list, run once at its time.
    expect(active(naming(yield* store.rows(session), id)).map((row) => row.trigger)).toEqual(["at"])

    // Around its due time, as the seed picks: writes of the plugin's storage that fail, a reload just before, a
    // reload or an outage across it, and a reload within the second after it.
    yield* world.advance(dueAt - world.now() - 1 - below(random, 2 * SECOND))
    world.faults.failWrites(WAKES.id, 1 + below(random, 2), below(random, 4))
    if (below(random, 2) === 0) yield* world.restart
    const across = below(random, 3)
    if (across === 0) yield* outage(world, 1 + below(random, 10 * MINUTE))
    if (across === 1) yield* world.advance(2 * SECOND).pipe(Effect.andThen(world.restart))
    if (across === 2) yield* world.advance(2 * SECOND)
    yield* world.advance(below(random, SECOND))
    yield* world.restart
    yield* world.advance(30 * MINUTE)
    yield* rest

    // One fire, one message: today's letter, with the note verbatim.
    const sent = fires(world, session)
    expect(sent.map((message) => [message.metadata["kind"], message.metadata["id"]])).toEqual([["alarm", id]])
    expect(sent[0]?.text).toContain(`⏰ Wake ${id} fired`)
    expect(sent[0]?.text).toContain("Note: ALPHA: check that the build finished")
    expect(Number(sent[0]?.metadata["firedAt"])).toBeGreaterThanOrEqual(dueAt)

    // Fired, it is marked once: no row of it still runs, wake_list lists nothing, and nothing fires again.
    expect(active(naming(yield* store.rows(session), id))).toEqual([])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([])
    yield* world.restart
    yield* world.advance(30 * MINUTE)
    expect(fires(world, session)).toHaveLength(1)
    expect(world.stale()).toEqual([])
  }),
)

seeded("a fire the session refuses is written again as a row, never lost, and arrives once when the session takes it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, rest } = yield* boot(seed)
    const seconds = 60 + (seed % 7) * 45
    const answer = yield* world.tool(session, "wake", { afterSeconds: seconds, note: "BETA: glance at the deploy" })
    const id = idOf(answer.output)
    expect(id).not.toBe("")

    // The session is archived over the due time: the host refuses the plugin's letter.
    yield* world.archive(session)
    yield* world.advance(seconds * SECOND + 5 * MINUTE)
    expect(fires(world, session)).toEqual([])

    // The refused fire is owed by a row of the automation list, due again later; the alarm keeps its id in wake_list.
    const owed = active(naming(yield* store.rows(session), id))
    expect(owed.map((row) => ({ trigger: row.trigger, later: Option.exists(row.dueAt, (at) => at > world.now()) }))).toEqual([{ trigger: "at", later: true }])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([id])

    // The session takes letters again: the fire arrives, once, and its row is done with.
    yield* world.unarchive(session)
    yield* world.until(() => fires(world, session).length > 0, 30 * MINUTE)
    yield* world.advance(30 * MINUTE)
    yield* rest
    const sent = fires(world, session)
    expect(sent.map((message) => [message.metadata["kind"], message.metadata["id"]])).toEqual([["alarm", id]])
    expect(sent[0]?.text).toContain("Note: BETA: glance at the deploy")
    expect(active(naming(yield* store.rows(session), id))).toEqual([])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([])
  }),
)

seeded("a fire late by an outage says how late, measured from the row's due time", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, rest } = yield* boot(seed)
    const seconds = 120 + (seed % 5) * 60
    const answer = yield* world.tool(session, "wake", { afterSeconds: seconds, note: "ZETA: look again after the outage" })
    const id = idOf(answer.output)
    const dueAt = world.now() + seconds * SECOND
    expect(id).not.toBe("")

    // The row's due time is the alarm's: what a late fire is measured from.
    expect(active(naming(yield* store.rows(session), id)).map((row) => Option.getOrElse(row.dueAt, () => 0))).toEqual([dueAt])

    // No server runs over the due time; the fire goes when one starts.
    yield* world.advance(30 * SECOND)
    yield* outage(world, seconds * SECOND + (2 + (seed % 9)) * MINUTE)
    yield* world.until(() => fires(world, session).length > 0, 5 * MINUTE)
    yield* rest
    const sent = fires(world, session)
    expect(sent).toHaveLength(1)
    const firedAt = Number(sent[0]?.metadata["firedAt"])
    expect(firedAt - dueAt).toBeGreaterThanOrEqual(MINUTE)
    expect(sent[0]?.metadata["lateMs"]).toBe(firedAt - dueAt)
    expect(sent[0]?.text).toContain(`It fired ${durationOf(firedAt - dueAt)} late: no OpenCode server was running at `)
    expect(sent[0]?.description).toContain(`${durationOf(firedAt - dueAt)} late`)
    expect(sent[0]?.text).toContain("Note: ZETA: look again after the outage")
    expect(active(naming(yield* store.rows(session), id))).toEqual([])
  }),
)
