// The rulings of the fold (auto-r1 brief, Q1 to Q15) and laws M2 and M3 (automations-one plan), on the simulated host
// (sim/world.ts), each at 20 seeds: the wakes plugin is `cmd/wake/server.ts`'s `make` on the world's context
// (sim/plugins.ts); the automation store is read through a plugin of the test's own, as automation-laws.ts reads it.
//
// - Q1, Q8, Q10: alarms due together are one message: its first line counts them, each follows in due order with its
//   note verbatim and its lateness, its description counts them, its metadata is the first one's with `count` and
//   `rows`; each wake's one row names its id, and a fired wake's row is deleted. One alarm alone keeps its letter.
// - Q12: a batch with a wake-mode alarm starts one turn; an all-notify batch starts none.
// - Q13: a newSession alarm due with another goes alone. Q15: one message per session.
// - Q11: an alarm and a monitor whose condition was met while no server ran share the message at the start; a job's
//   end at the same start has its own.
// - Q2, Q3: an interval under 1 s is refused; 1 to 14 s is set to 15 s and the answer, and the set RPC, say so; the
//   tool's description names the floor. Q6: wake_list shows a monitor's last output in one line, across a restart.
// - Q7: a deleted session's rows are deleted. A row deleted in OpenCode's list cancels its wake. Q9: a refused fire
//   gets a new row due 30 s later.
// - M2: a check past the check timeout is told once (its give-up), and no run of a row of ours lasts a second.
// - M3: a check that ends while the server is down is told once, after the start.
import { Plugin } from "@opencode/plugin/effect"
import { Automation } from "@opencode/schema/automation"
import { Effect, Option, Schema } from "effect"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import { MONITOR_DESCRIPTION } from "@dotfiles/opencode-wake/tools"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { active, fires, idOf, listedIds, naming, storeProbe, turns } from "./automation-laws.ts"

const { seeded } = simulationRunner("cmd/wake/automation-rulings.sim.test.ts")

const WORK = "/scratch/project"
const SECOND = 1_000
const MINUTE = 60 * SECOND
/** The monitor's command: it prints READY once the clock reaches the run's ready time, else waiting; each check takes `ms`. */
const PROBE = "probe-ready"

const probe = (ready: { at: number; ms: number }) => (command: string, now: number) => {
  if (command !== PROBE) return World.PROCESSES(command)
  if (now >= ready.at) return { exitCode: 0, stdout: "READY\n", ms: ready.ms }
  return { exitCode: 0, stdout: "waiting\n", ms: ready.ms }
}

const asText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A plugin of the test's own that reads, and deletes in, every session's rows of the store. */
const storeHand = () => {
  const seen = { ctx: Option.none<Plugin.Context>() }
  const plugin = Plugin.define({ id: "dotfiles-opencode.automation-hand", effect: (ctx) => Effect.sync(() => void (seen.ctx = Option.some(ctx))) })
  const ctx = Effect.suspend(() => Option.match(seen.ctx, { onNone: () => Effect.die("the hand is not loaded"), onSome: Effect.succeed }))
  /** Every row of the store, any session's, as text. */
  const all = ctx.pipe(Effect.flatMap((each) => each.experimental.automation.list({})), Effect.map((rows) => rows.map((row) => ({ id: row.id, sessionID: row.sessionID, said: asText(row) }))), Effect.orDie)
  const remove = (id: string) => ctx.pipe(Effect.flatMap((each) => each.experimental.automation.delete({ automationID: Automation.ID.make(id) })), Effect.orDie)
  return { plugin, all, remove }
}

/** One world with the wakes, the law's store reader and the test's hand loaded for the project, and a root session. */
const boot = (seed: number, ready = { at: Number.POSITIVE_INFINITY, ms: 20 }, runner = MemoryRunner.empty()) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("Noted."), processes: probe(ready) })
    const store = storeProbe()
    const hand = storeHand()
    yield* world.load(Plugins.wake(world, runner), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(store.plugin, { directory: WORK })
    yield* world.load(hand.plugin, { directory: WORK })
    const session = yield* world.session(WORK)
    const rest = (sessionID = session) => world.until(() => world.sessions.get(sessionID)?.running !== true, 10 * MINUTE)
    /** An alarm set as the session's model would: its id, note and due time. */
    const alarm = (seconds: number, note: string, more: Record<string, Schema.Json> = {}, sessionID = session) =>
      world.tool(sessionID, "wake", { afterSeconds: seconds, note, ...more }).pipe(Effect.map((answer) => ({ id: idOf(answer.output), note, dueAt: world.now() + seconds * SECOND })))
    return { world, store, hand, session, rest, alarm, runner }
  })

/** A wake's letters (an alarm's, a monitor's or a batch's), never a job's. */
const wakeLetters = (world: World.World, sessionID: string) => fires(world, sessionID).filter((message) => message.metadata["kind"] !== "job")

/** A wake's letters the session holds or has waiting in its inbox (a notice waits for the next turn). */
const heard = (world: World.World, sessionID: string) => [
  ...wakeLetters(world, sessionID),
  ...(world.sessions.get(sessionID)?.inbox ?? []).flatMap((item) => {
    if (item.type === "synthetic" && item.metadata["source"] === "wake") return [item]
    return []
  }),
]

const Rows = Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, mode: Schema.String, firedAt: Schema.Number, lateMs: Schema.Number }))

seeded("Q1 Q8 Q10: alarms due together are one message that counts them, names each in due order with its note and lateness, and keeps the first one's metadata with each row; each had one row naming it, deleted once fired", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, rest, alarm } = yield* boot(seed)
    const seconds = 60 + (seed % 5) * 30
    const first = yield* alarm(seconds, `ONE: the first set ${seed}`)
    yield* world.advance(SECOND)
    const second = yield* alarm(seconds - 1, `TWO: the second set ${seed}`)
    expect([first.id, second.id].filter((id) => id === "")).toEqual([])
    // Q1: each wake keeps its own id, and its one row names it.
    const rows = yield* store.rows(session)
    expect([first, second].map((each) => active(naming(rows, each.id)).length)).toEqual([1, 1])
    expect([first, second].map((each) => naming(rows, each.id)[0]?.name.includes(each.id))).toEqual([true, true])

    yield* world.advance(seconds * SECOND + MINUTE)
    yield* rest()
    const sent = wakeLetters(world, session)
    expect(sent).toHaveLength(1)
    const letter = sent[0]
    const lines = (letter?.text ?? "").split("\n")
    expect(lines[0]).toBe("⏰ 2 wakes came due together; each follows in the order it was due.")
    // Each in due order (by due time, then by creation), its note verbatim and its lateness.
    const text = letter?.text ?? ""
    expect(text.indexOf(`1 of 2: alarm ${first.id}, `)).toBeGreaterThan(0)
    expect(text.indexOf(`2 of 2: alarm ${second.id}, `)).toBeGreaterThan(text.indexOf(`1 of 2: alarm ${first.id}, `))
    expect(text.indexOf(first.note)).toBeGreaterThan(text.indexOf(`1 of 2:`))
    expect(text.indexOf(second.note)).toBeGreaterThan(text.indexOf(`2 of 2:`))
    expect(lines.filter((line) => /^\d of 2: alarm \S+, (on time|.+ late)\.$/.test(line))).toHaveLength(2)
    expect(letter?.description).toContain("2 wakes due together")
    // The metadata: the first row's own fields, the count, and each row's id, kind, mode, firedAt and lateness.
    const metadata = letter?.metadata ?? {}
    expect([metadata["source"], metadata["kind"], metadata["id"], metadata["count"]]).toEqual(["wake", "alarm", first.id, 2])
    const listed = Schema.decodeUnknownSync(Rows)(metadata["rows"])
    expect(listed.map((row) => [row.id, row.kind, row.mode])).toEqual([[first.id, "alarm", "wake"], [second.id, "alarm", "wake"]])
    expect(listed.every((row) => row.firedAt === letter?.created || Math.abs(row.firedAt - (letter?.created ?? 0)) < SECOND)).toBe(true)
    expect(listed.every((row) => row.lateMs >= 0 && row.lateMs < SECOND)).toBe(true)
    // Q8: a fired wake's row is deleted, not kept done.
    const after = yield* store.rows(session)
    expect([...naming(after, first.id), ...naming(after, second.id)]).toEqual([])
  }),
)

seeded("Q10: one alarm alone keeps its own letter: no count, no rows, its first line its own", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const one = yield* alarm(60 + (seed % 4) * 20, "ALONE: just me")
    yield* world.advance(5 * MINUTE)
    yield* rest()
    const sent = wakeLetters(world, session)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.text.split("\n")[0]).toStartWith(`⏰ Wake ${one.id} fired: the alarm you set at `)
    expect([Object.hasOwn(sent[0]?.metadata ?? {}, "count"), Object.hasOwn(sent[0]?.metadata ?? {}, "rows"), sent[0]?.metadata["id"]]).toEqual([false, false, one.id])
  }),
)

seeded("Q12: a batch with any wake-mode alarm starts one turn; an all-notify batch starts none", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const seconds = 60 + (seed % 3) * 30
    yield* alarm(seconds, "QUIET-1", { mode: "notify" })
    yield* alarm(seconds, "QUIET-2", { mode: "notify" })
    const before = turns(world, session)
    yield* world.advance(seconds * SECOND + MINUTE)
    yield* rest()
    expect(heard(world, session).map((letter) => letter.metadata["count"])).toEqual([2])
    expect(turns(world, session) - before).toBe(0)

    yield* alarm(seconds, "LOUD-1", { mode: "notify" })
    yield* alarm(seconds, "LOUD-2", { mode: "wake" })
    const loud = turns(world, session)
    yield* world.advance(seconds * SECOND + MINUTE)
    yield* rest()
    expect(heard(world, session).map((letter) => letter.metadata["count"])).toEqual([2, 2])
    expect(turns(world, session) - loud).toBe(1)
  }),
)

seeded("Q13 Q15: a newSession alarm goes alone, and each session gets its own one message", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const other = yield* world.session(WORK)
    const seconds = 90 + (seed % 3) * 30
    const fresh = yield* alarm(seconds, "FRESH: start over", { newSession: { prompt: "Start the fresh work." } })
    const mine = yield* alarm(seconds, "MINE: in this session")
    const mineToo = yield* alarm(seconds, "MINE-TOO: in this session")
    const theirs = yield* alarm(seconds, "THEIRS: in the other", {}, other)
    const theirsToo = yield* alarm(seconds, "THEIRS-TOO: in the other", {}, other)
    expect([fresh, mine, mineToo, theirs, theirsToo].filter((each) => each.id === "")).toEqual([])
    const sessions = world.sessions.size
    yield* world.advance(seconds * SECOND + MINUTE)
    yield* rest()
    yield* rest(other)
    // The newSession alarm started a session of its own, and no batch names it.
    expect(world.sessions.size - sessions).toBe(1)
    const here = wakeLetters(world, session)
    const there = wakeLetters(world, other)
    expect([here.length, there.length]).toEqual([1, 1])
    expect(here[0]?.text.includes(fresh.id)).toBe(false)
    expect([mine, mineToo].every((each) => here[0]?.text.includes(each.id))).toBe(true)
    expect([theirs, theirsToo].every((each) => there[0]?.text.includes(each.id))).toBe(true)
    expect([theirs, theirsToo].some((each) => here[0]?.text.includes(each.id))).toBe(false)
  }),
)

seeded("Q11: an alarm and a monitor met while no server ran share the message at the start; a job's end at that start has its own", ({ seed, expect }) =>
  Effect.gen(function* () {
    const ready = { at: Number.POSITIVE_INFINITY, ms: 20 }
    const { world, session, rest, alarm, runner } = yield* boot(seed, ready)
    const due = yield* alarm(120 + (seed % 4) * 15, "ALARM: due in the outage")
    const watched = yield* world.tool(session, "monitor", { command: PROBE, until: "^READY$", intervalSeconds: 30, timeoutSeconds: 3600, note: "MONITOR: met in the outage" })
    const monitor = idOf(watched.output)
    const started = yield* world.tool(session, "job", { command: "make all", note: "JOB: ends in the outage" })
    const job = /Job (j[0-9a-z]{6}) started/.exec(started.output)?.[1] ?? ""
    expect([due.id, monitor, job].filter((id) => id === "")).toEqual([])
    MemoryRunner.running(runner, job, world.now())
    yield* world.advance(20 * SECOND)
    yield* world.down
    ready.at = world.now() + MINUTE
    yield* world.advance(10 * MINUTE)
    MemoryRunner.ended(runner, job, 0, world.now())
    yield* world.up
    yield* world.until(() => wakeLetters(world, session).length > 0, 5 * MINUTE)
    yield* world.advance(MINUTE)
    yield* rest()
    const sent = wakeLetters(world, session)
    expect(sent).toHaveLength(1)
    expect([due.id, monitor].every((id) => sent[0]?.text.includes(id))).toBe(true)
    expect(sent[0]?.text.includes(job)).toBe(false)
    const ofJob = world.messages(session).flatMap((message) => {
      if (message.type === "synthetic" && message.metadata["kind"] === "job" && message.metadata["progress"] !== true) return [message]
      return []
    })
    expect(ofJob).toHaveLength(1)
    expect(ofJob[0]?.text.includes(due.id)).toBe(false)
  }),
)

seeded("Q2 Q3: an interval under 1 s is refused; 1 to 14 s is set to 15 s, which the answer, the set RPC and the tool's description say", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session } = yield* boot(seed)
    const tooFast = yield* world.tool(session, "monitor", { command: PROBE, intervalSeconds: 0.5, note: "TOO FAST" })
    expect(idOf(tooFast.output)).toBe("")
    expect(tooFast.output).toContain("at least 1")

    const asked = 1 + (seed % 14)
    const answer = yield* world.tool(session, "monitor", { command: PROBE, intervalSeconds: asked, note: "RAISED" })
    const id = idOf(answer.output)
    expect(id).not.toBe("")
    expect(answer.output).toContain(`It checks every 15s, the floor for a monitor's checks: you asked for every ${asked}s.`)
    expect(active(naming(yield* store.rows(session), id)).map((row) => row.said.includes('"every":"15 seconds"'))).toEqual([true])

    const armed = yield* world.rpc(WAKES, "set", { sessionID: session, monitor: { command: PROBE, intervalSeconds: asked, note: "RAISED BY RPC" } })
    expect(armed).toMatchObject({ outcome: "set", said: `It checks every 15s, the floor for a monitor's checks: you asked for every ${asked}s.` })
    const exact = yield* world.rpc(WAKES, "set", { sessionID: session, monitor: { command: PROBE, intervalSeconds: 15, note: "AT THE FLOOR" } })
    expect(exact).not.toHaveProperty("said")

    expect(MONITOR_DESCRIPTION).toContain("at least 15s")
  }),
)

seeded("Q6: wake_list shows a monitor's last output in one line, and a restart keeps it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session } = yield* boot(seed)
    const answer = yield* world.tool(session, "monitor", { command: PROBE, until: "^READY$", intervalSeconds: 15 + (seed % 3) * 15, note: "LAST: shows its output" })
    const id = idOf(answer.output)
    yield* world.advance(MINUTE)
    const lineOf = (listing: string) => listing.split("\n").find((line) => line.startsWith(`- ${id}:`)) ?? ""
    expect(lineOf((yield* world.tool(session, "wake_list", {})).output)).toContain("last: waiting")
    yield* world.restart
    expect(lineOf((yield* world.tool(session, "wake_list", {})).output)).toContain("last: waiting")
  }),
)

seeded("Q7: a deleted session's rows are deleted with it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, hand, session, alarm } = yield* boot(seed)
    const set = yield* alarm(600 + (seed % 60) * 10, "GONE: with its session")
    const watched = yield* world.tool(session, "monitor", { command: PROBE, until: "^READY$", intervalSeconds: 30, note: "GONE TOO" })
    const ids = [set.id, idOf(watched.output)]
    expect(ids.filter((id) => id === "")).toEqual([])
    expect((yield* hand.all).filter((row) => ids.some((id) => row.said.includes(id)))).toHaveLength(2)
    yield* world.remove(session)
    yield* world.advance(MINUTE)
    expect((yield* hand.all).filter((row) => ids.some((id) => row.said.includes(id)))).toEqual([])
  }),
)

seeded("a row deleted in OpenCode's list cancels its wake: it never fires, and wake_list drops it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, hand, session, alarm } = yield* boot(seed)
    const kept = yield* alarm(300, "KEPT: still due")
    const dropped = yield* alarm(300, "DROPPED: its row was deleted")
    const rows = (yield* hand.all).filter((row) => row.said.includes(dropped.id))
    expect(rows).toHaveLength(1)
    yield* hand.remove(rows[0]?.id ?? "")
    // At once, before anything comes due: the dock's reading and wake_list show only what a row still runs.
    const shown = asText(yield* world.rpc(WAKES, "pending", { sessionIDs: [session] }))
    expect([shown.includes(kept.id), shown.includes(dropped.id)]).toEqual([true, false])
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([kept.id])
    if (seed % 2 === 0) yield* world.restart
    yield* world.advance(10 * MINUTE)
    const sent = wakeLetters(world, session)
    expect(sent.map((message) => message.text.includes(kept.id))).toEqual([true])
    expect(sent.some((message) => message.text.includes(dropped.id))).toBe(false)
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([])
  }),
)

seeded("Q9: a fire the session refuses gets a new row due 30 s later", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, store, session, alarm } = yield* boot(seed)
    const seconds = 60 + (seed % 5) * 20
    const set = yield* alarm(seconds, "REFUSED: try again")
    yield* world.archive(session)
    yield* world.advance(seconds * SECOND + 2 * SECOND)
    const owed = active(naming(yield* store.rows(session), set.id))
    expect(owed).toHaveLength(1)
    const again = Option.getOrElse(owed[0]?.dueAt ?? Option.none(), () => 0) - set.dueAt
    expect(again).toBeGreaterThanOrEqual(30 * SECOND)
    expect(again).toBeLessThanOrEqual(32 * SECOND)
  }),
)

/** Each run of a row of ours, as the trace has it: how long from the row's run to its wake tool's answer, ms. */
const rowRuns = (world: World.World) => {
  const records = world
    .trace()
    .split("\n")
    .flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ t: Schema.Number, kind: Schema.String, name: Schema.optional(Schema.String) })))(line)))
  return records.flatMap((record, index) => {
    if (record.kind !== "automation-run") return []
    const answered = records.slice(index + 1).find((later) => later.kind === "tool-answer" && (later.name === "wake_fire" || later.name === "wake_check"))
    return [Option.match(Option.fromUndefinedOr(answered), { onNone: () => Number.POSITIVE_INFINITY, onSome: (later) => later.t - record.t })]
  })
}

seeded("M2: a check past the check timeout is told once, at its give-up, and no run of a row of ours lasts a second", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed, { at: Number.POSITIVE_INFINITY, ms: 100 * SECOND })
    const timeout = 4 * MINUTE / SECOND + (seed % 4) * 30
    const answer = yield* world.tool(session, "monitor", { command: PROBE, until: "^READY$", intervalSeconds: 15, timeoutSeconds: timeout, note: "SLOW: each check hangs" })
    const id = idOf(answer.output)
    expect(id).not.toBe("")
    yield* alarm(90, "BESIDE: an alarm's rows run too")
    yield* world.advance(timeout * SECOND + 3 * MINUTE)
    yield* rest()
    const told = wakeLetters(world, session).filter((message) => message.text.includes(id))
    expect(told).toHaveLength(1)
    expect(told[0]?.text).toContain("timed out")
    yield* world.restart
    yield* world.advance(10 * MINUTE)
    expect(wakeLetters(world, session).filter((message) => message.text.includes(id))).toHaveLength(1)
    const runs = rowRuns(world)
    expect(runs.length).toBeGreaterThan(5)
    expect(runs.filter((ms) => ms >= SECOND)).toEqual([])
  }),
)

seeded("M3: a check that ends while the server is down is told once, after the start", ({ seed, expect }) =>
  Effect.gen(function* () {
    const ready = { at: Number.POSITIVE_INFINITY, ms: 40 * SECOND }
    const { world, session, rest } = yield* boot(seed, ready)
    const answer = yield* world.tool(session, "monitor", { command: PROBE, until: "^READY$", intervalSeconds: 30, timeoutSeconds: 3600, note: "DOWN: met in the outage" })
    const id = idOf(answer.output)
    expect(id).not.toBe("")
    yield* world.advance(MINUTE + (seed % 5) * 7 * SECOND)
    // The condition holds from now; the check running when the server stops would have ended in it.
    ready.at = world.now()
    yield* world.advance(5 * SECOND)
    yield* world.down
    yield* world.advance(5 * MINUTE)
    expect(wakeLetters(world, session)).toEqual([])
    const upAt = world.now()
    yield* world.up
    yield* world.until(() => wakeLetters(world, session).length > 0, 5 * MINUTE)
    yield* world.advance(5 * MINUTE)
    yield* rest()
    const told = wakeLetters(world, session)
    expect(told).toHaveLength(1)
    expect(told[0]?.text).toContain(id)
    expect(told[0]?.created ?? 0).toBeGreaterThanOrEqual(upAt)
    // The start checks it again at once: it is told as soon as that check ends, not a row's interval later.
    expect((told[0]?.created ?? 0) - upAt).toBeLessThanOrEqual(ready.ms + 5 * SECOND)
    yield* world.restart
    yield* world.advance(5 * MINUTE)
    expect(wakeLetters(world, session)).toHaveLength(1)
  }),
)

seeded("a batch is one message when writes die at any point of its claim and the server stops before it is settled", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, session, rest, alarm } = yield* boot(seed)
    const seconds = 120 + (seed % 4) * 30
    const repeat = yield* alarm(seconds, "AGAIN-1: repeats hourly", { everySeconds: 3600 })
    const once = yield* alarm(seconds, "AGAIN-2: once")
    expect([repeat.id, once.id].filter((id) => id === "")).toEqual([])
    yield* world.advance(seconds * SECOND - 10 * SECOND)
    // The seed picks which writes die: the batch's own, or the repeat's next due time once the batch was sent, at each
    // try before the stop (each of the two rows' runs claims once); the batch goes again under its own id.
    world.faults.failWrites(WAKES.id, 2 + (seed % 2), seed % 3)
    yield* world.advance(15 * SECOND)
    yield* world.restart
    yield* world.advance(5 * MINUTE)
    yield* rest()
    const sent = wakeLetters(world, session)
    expect(sent).toHaveLength(1)
    expect([repeat.id, once.id].every((id) => sent[0]?.text.includes(id))).toBe(true)
    expect(listedIds((yield* world.tool(session, "wake_list", {})).output)).toEqual([repeat.id])
  }),
)
