// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The BATCH law of the fold (mods/wake/SPEC.md, mods/wake/Batch.tla): rows due together arrive at the session as
// ONE message. On the simulated host (sim/world.ts), each test at 20 seeds; the plugin is `cmd/wake/server.ts`'s
// `make` on the world's context (sim/plugins.ts), alarms set through the `wake` tool; the store is read as
// automation-laws.ts says.
//
// - Alarms due at one instant: one message naming each, one turn, each marked fired once.
// - Alarms that came due while no server ran: one message at its start, naming each in due order with how late
//   it is, and none again after a reload.
// - A run with a reload in the second after the first due time, failed writes of the plugin's storage, or an
//   outage over one or both due times is a behaviour of Batch.tla (tests/spec-trace.ts): so no row is named twice,
//   none is lost, and rows due together share a message, also across a stop between the delivery and the mark.
// None of them needs run-now: "due together" is one due instant, or due times all past when a server starts.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect } from "effect"
import { durationOf } from "@dotfiles/opencode-wake/message"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as Plugins from "../../sim/plugins.ts"
import { below, generator } from "../../sim/runtime.ts"
import { type Seeded, simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { conformTo } from "../../tests/spec-trace.ts"
import { active, type BatchEvent, type BatchRow, batchTrace, fires, idOf, listedIds, naming, storeProbe, turns } from "./automation-laws.ts"

const { seeded } = simulationRunner("cmd/wake/automation-batch.sim.test.ts")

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
    /** An alarm set as the session's model would: its id, note and due time. */
    const alarm = (seconds: number, note: string) =>
      world.tool(session, "wake", { afterSeconds: seconds, note }).pipe(Effect.map((answer) => ({ id: idOf(answer.output), note, dueAt: world.now() + seconds * SECOND })))
    return { world, store, session, rest, alarm }
  })

seeded("alarms due at one instant arrive as one message naming each, start one turn, and each is marked fired once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, rest, alarm } = yield* boot(seed)
    const seconds = 60 + (seed % 9) * 30
    const count = 2 + (seed % 3)
    const alarms = yield* Effect.forEach(Array.from({ length: count }, (_, index) => `N${index}: check part ${index}`), (note) => alarm(seconds, note))
    expect(alarms.filter((each) => each.id === "")).toEqual([])
    const before = turns(world, session)

    yield* world.advance(seconds * SECOND + MINUTE)
    yield* rest

    // One message for the rows due together, naming each alarm and carrying each note verbatim; one turn for it.
    const sent = fires(world, session)
    expect(sent).toHaveLength(1)
    expect(alarms.filter((each) => !(sent[0]?.text ?? "").includes(each.id))).toEqual([])
    expect(alarms.filter((each) => !(sent[0]?.text ?? "").includes(each.note))).toEqual([])
    expect(turns(world, session) - before).toBe(1)

    // Each is marked fired once: no row of them still runs, wake_list lists nothing, and a reload fires nothing again.
    const rows = yield* store.rows(session)
    expect(alarms.flatMap((each) => active(naming(rows, each.id)))).toEqual([])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([])
    yield* world.restart
    yield* world.advance(30 * MINUTE)
    expect(fires(world, session)).toHaveLength(1)
    expect(world.stale()).toEqual([])
  }),
)

seeded("alarms that came due while no server ran arrive at its start as one message, in due order, each with how late it is", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const random = generator(`automation-batch:${seed}`)
    // Three alarms set out of due order, minutes apart.
    const third = yield* alarm(20 * MINUTE / SECOND + below(random, 300), "THIRD: the last one due")
    const first = yield* alarm(2 * MINUTE / SECOND + below(random, 120), "FIRST: the first one due")
    const second = yield* alarm(8 * MINUTE / SECOND + below(random, 300), "SECOND: the one between")
    const due = [first, second, third]
    expect(due.filter((each) => each.id === "")).toEqual([])

    yield* world.advance(30 * SECOND)
    yield* world.down
    yield* world.advance(40 * MINUTE + below(random, 20 * MINUTE))
    yield* world.up
    yield* world.until(() => fires(world, session).length > 0, 5 * MINUTE)
    yield* rest
    yield* world.advance(10 * MINUTE)

    // One message for the three, each named in the order they were due.
    const sent = fires(world, session)
    expect(sent).toHaveLength(1)
    const said = sent[0]?.text ?? ""
    const places = due.map((each) => said.indexOf(each.note))
    expect(places.filter((at) => at < 0)).toEqual([])
    expect(places).toEqual(places.toSorted((left, right) => left - right))
    expect(due.filter((each) => !said.includes(each.id))).toEqual([])
    // Each says how late it is, by its own due time.
    const firedAt = sent[0]?.created ?? 0
    expect(due.filter((each) => !said.includes(`${durationOf(firedAt - each.dueAt)} late`))).toEqual([])

    yield* world.restart
    yield* world.advance(30 * MINUTE)
    expect(fires(world, session)).toHaveLength(1)
  }),
)

/** The row, when `text` names its alarm. */
const named = (text: string, row: BatchRow, id: string) => {
  if (!text.includes(id)) return []
  return [row]
}

/** The conformance law's run on one seed; it reads the spec's files. */
const conforms = ({ seed, expect }: Seeded) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const random = generator(`automation-batch-crash:${seed}`)
    // Batch.tla's rows: a and b due together, c twenty minutes later.
    const together = 2 * MINUTE / SECOND + below(random, 120)
    const a = yield* alarm(together, "ROW-A: due with b")
    const b = yield* alarm(together, "ROW-B: due with a")
    const c = yield* alarm(together + 20 * MINUTE / SECOND, "ROW-C: due later")
    const rowOf: ReadonlyArray<readonly [BatchRow, typeof a]> = [["a", a], ["b", b], ["c", c]]
    expect(rowOf.filter(([, each]) => each.id === "")).toEqual([])

    const events: Array<BatchEvent> = []
    const seen = { messages: 0 }
    /** The wake messages that reached the inbox since the last look, each with the rows it names. */
    const look = () => {
      const sent = fires(world, session)
      for (const message of sent.slice(seen.messages))
        events.push({
          type: "message",
          rows: rowOf.flatMap(([row, each]) => named(message.text, row, each.id)),
          ticks: [a.dueAt, c.dueAt].filter((dueAt) => message.created >= dueAt).length,
        })
      seen.messages = sent.length
    }
    const step = (effect: Effect.Effect<void, World.SimError>) => effect.pipe(Effect.andThen(Effect.sync(look)))
    const stop = Effect.sync(() => void events.push({ type: "stop" }))
    const start = Effect.sync(() => void events.push({ type: "start" }))
    const reload = stop.pipe(Effect.andThen(start), Effect.andThen(step(world.restart)))
    const outage = (ms: number) => stop.pipe(Effect.andThen(step(world.down)), Effect.andThen(step(world.advance(ms))), Effect.andThen(start), Effect.andThen(step(world.up)))

    // As the seed picks: nothing, a reload in the second after a and b are due (between their delivery and their
    // marks, where the plugin's writes may also fail), an outage over their due time, or one over all three.
    const fault = below(random, 4)
    yield* step(world.advance(a.dueAt - world.now() - 10 * SECOND))
    if (fault === 1) world.faults.failWrites(WAKES.id, 1 + below(random, 2), below(random, 6))
    if (fault === 2) yield* outage(5 * MINUTE)
    if (fault === 3) yield* outage(40 * MINUTE)
    yield* step(world.advance(Math.max(0, a.dueAt - world.now()) + below(random, SECOND)))
    if (fault === 1) yield* reload
    yield* step(world.advance(60 * MINUTE))
    yield* step(rest)

    // Every row was named, each in one message.
    const sent = fires(world, session)
    expect(rowOf.map(([, each]) => sent.filter((message) => message.text.includes(each.id)).length)).toEqual([1, 1, 1])
    // And the run is a behaviour of the spec: rows due together share a message, also across the stop.
    const conformed = yield* conformTo("mods/wake/Batch.tla", "mods/wake/Batch.cfg", batchTrace(events))
    expect([conformed.status, conformed.message].filter((part) => part !== "").join(": ")).toBe("conforms")
  })

seeded("a run with a reload after the first fires, failed writes or an outage over the due times is a behaviour of Batch.tla", (run) => Effect.provide(conforms(run), BunServices.layer))
