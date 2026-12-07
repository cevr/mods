// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// R1 of the fold (mods/wake/SPEC.md): a monitor is an automation. On the simulated host (sim/world.ts), each test
// at 20 seeds; the plugin is `cmd/wake/server.ts`'s `make` on the world's context (sim/plugins.ts), set through the
// `monitor` tool as a session's model calls it; the store is read as automation-laws.ts says.
//
// M1: a quiet check asks the model nothing and sends nothing; the met condition is exactly one message and one
// turn; meanwhile the monitor is one row of the session's automation list, the same row from check to check, that
// keeps its last check's output. An interval under 15 s is set at 15 s, and the answer says so.
// Neither law needs run-now: the row runs at its own interval on the world's clock.
import { Effect } from "effect"
import { durationOf } from "@dotfiles/opencode-wake/message"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { active, fires, idOf, listedIds, naming, storeProbe, turns } from "./automation-laws.ts"

const { seeded } = simulationRunner("cmd/wake/automation-monitor.sim.test.ts")

const WORK = "/scratch/project"
const MINUTE = 60_000
/** The interval floor of a code automation on the pin (`MIN_CODE_INTERVAL`), seconds. */
const FLOOR_SECONDS = 15
/** The monitor's command: it prints READY once the clock reaches the run's ready time, else waiting. */
const PROBE = "probe-ready"

const probe = (ready: { at: number }) => (command: string, now: number) => {
  if (command !== PROBE) return World.PROCESSES(command)
  if (now >= ready.at) return { exitCode: 0, stdout: "READY\n", ms: 20 }
  return { exitCode: 0, stdout: "waiting\n", ms: 20 }
}

/** One world with the wakes and the law's store reader loaded for the project, and a root session. */
const boot = (seed: number, ready: { at: number }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("Noted."), processes: probe(ready) })
    const store = storeProbe()
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(store.plugin, { directory: WORK })
    const session = yield* world.session(WORK)
    return { world, store, session }
  })

/** When each check of the probe ran, ms since the world's start, read off the world's trace. */
const checkTimes = (world: World.World) =>
  world
    .trace()
    .split("\n")
    .filter((line) => line.includes('"kind":"check"') && line.includes(PROBE))
    .map((line) => Number(/"t":(\d+)/.exec(line)?.[1] ?? Number.NaN))

seeded("a monitor is one row of the automation list that keeps its last output; quiet checks ask the model nothing, and the met condition is exactly one message", ({ seed, expect }) =>
  Effect.gen(function* () {
    const ready = { at: Number.POSITIVE_INFINITY }
    const { world, store, session } = yield* boot(seed, ready)
    const answer = yield* world.tool(session, "monitor", { command: PROBE, intervalSeconds: FLOOR_SECONDS + (seed % 3) * 15, until: "^READY$", note: "GAMMA: the service is up" })
    const id = idOf(answer.output)
    expect(id).not.toBe("")
    const before = turns(world, session)

    // Two minutes of checks that do not match: nothing asked of the model, nothing sent.
    yield* world.advance(2 * MINUTE)
    expect(checkTimes(world).length).toBeGreaterThan(1)
    expect(turns(world, session) - before).toBe(0)
    expect(fires(world, session)).toEqual([])

    // The monitor is one active row of the session's automation list, run at its interval, and it keeps the last
    // check's output itself.
    const early = active(naming(yield* store.rows(session), id))
    expect(early.map((row) => ({ trigger: row.trigger, ran: row.runs > 1, keeps: row.kept.includes("waiting") }))).toEqual([{ trigger: "every", ran: true, keeps: true }])

    // Three more quiet minutes: still nothing asked or sent, and the same row, run again.
    yield* world.advance(3 * MINUTE)
    expect(turns(world, session) - before).toBe(0)
    expect(fires(world, session)).toEqual([])
    const quiet = active(naming(yield* store.rows(session), id))
    expect(quiet.map((row) => ({ same: row.id === early[0]?.id, ran: row.runs > (early[0]?.runs ?? 0), keeps: row.kept.includes("waiting") }))).toEqual([{ same: true, ran: true, keeps: true }])

    // The condition is met: exactly one message, today's letter, and one turn for it.
    ready.at = world.now()
    yield* world.until(() => fires(world, session).length > 0 && world.sessions.get(session)?.running !== true, 5 * MINUTE)
    yield* world.advance(5 * MINUTE)
    const sent = fires(world, session)
    expect(sent.map((message) => [message.metadata["kind"], message.metadata["id"], message.metadata["outcome"]])).toEqual([["monitor", id, "matched"]])
    expect(sent[0]?.text).toContain(`⏰ Monitor ${id} matched: \`${PROBE}\` printed a match for /^READY$/`)
    expect(sent[0]?.text).toContain("Note: GAMMA: the service is up")
    expect(sent[0]?.text).toContain("READY")
    expect(turns(world, session) - before).toBe(1)

    // The row ended with its monitor: nothing of it still runs, and wake_list lists nothing.
    expect(active(naming(yield* store.rows(session), id))).toEqual([])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([])
    expect(world.stale()).toEqual([])
  }),
)

seeded("an interval under 15 s is set at 15 s: the answer says so, and no two checks are closer", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session } = yield* boot(seed, { at: Number.POSITIVE_INFINITY })
    const asked = 1 + (seed % 14)
    const exact = yield* world.tool(session, "monitor", { command: "true-never", intervalSeconds: FLOOR_SECONDS, until: "^NEVER$", note: "EXACT" })
    const clamped = yield* world.tool(session, "monitor", { command: PROBE, intervalSeconds: asked, until: "^READY$", note: "CLAMPED" })
    const id = idOf(clamped.output)
    expect(id).not.toBe("")

    // The answer names the period it runs at, 15 s, not the one asked for.
    expect(clamped.output).toContain(`every ${durationOf(FLOOR_SECONDS * 1_000)}`)
    // And it says the interval was raised: more than the answer of a monitor asked at 15 s says.
    const plain = (answer: string, own: string, note: string, command: string) => answer.replaceAll(own, "ID").replaceAll(note, "NOTE").replaceAll(command, "COMMAND")
    expect(plain(clamped.output, id, "CLAMPED", PROBE)).not.toBe(plain(exact.output, idOf(exact.output), "EXACT", "true-never"))
    expect(clamped.output).toContain(`${FLOOR_SECONDS}`)

    // The checks themselves: none closer than 15 s to the one before.
    yield* world.advance(3 * MINUTE)
    const times = checkTimes(world)
    const gaps = times.slice(1).map((at, index) => at - (times[index] ?? 0))
    expect(times.length).toBeGreaterThan(3)
    expect(gaps.filter((gap) => gap < FLOOR_SECONDS * 1_000)).toEqual([])

    // wake_list shows the period it runs at.
    const list = yield* world.tool(session, "wake_list", {})
    expect(list.output.split("\n").filter((line) => line.startsWith(`- ${id}:`)).map((line) => line.includes(`every ${durationOf(FLOOR_SECONDS * 1_000)}`))).toEqual([true])
  }),
)
