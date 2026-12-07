// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// R5 of the fold (mods/wake/SPEC.md), P1: the dock's Wakes and Monitors tabs read the same store as wake_list, the
// automation store, so the pane's rows are wake_list's entries and each is one running row of the session's
// automation list. On the simulated host (sim/world.ts), at 20 seeds; the plugin is `cmd/wake/server.ts`'s `make`
// (sim/plugins.ts). The pane is Prime's own reading: the wakes RPC's `pending` decoded as Prime's reader decodes it
// (mods/prime/opencode/wakes.ts, latches left out) and drawn by mods/prime/wakes.ts (`tabEntries`, `wakeRow`,
// `lastOutput`); the pane's cancel key is the same RPC's `cancel`. The store is read as automation-laws.ts says.
// It needs no run-now: the entries are read while pending, after a cancel, and after one fires at its own time.
import { Effect, Schema } from "effect"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { lastOutput, tabEntries, wakeRow } from "../../mods/prime/wakes.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { active, idOf, naming, storeProbe } from "./automation-laws.ts"

const { seeded } = simulationRunner("cmd/wake/automation-pane.sim.test.ts")

const WORK = "/scratch/project"
const MINUTE = 60_000
const PROBE = "probe-ready"

/** The answer of the wakes RPC's `pending` as Prime's reader (mods/prime/opencode/wakes.ts) decodes it. */
const Answer = Schema.Struct({
  now: Schema.Number,
  entries: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(["alarm", "monitor", "latch"]),
      dueAt: Schema.Number,
      setAt: Schema.optional(Schema.Number),
      note: Schema.String,
      mode: Schema.Literals(["wake", "notify"]),
      everySeconds: Schema.optional(Schema.Number),
      command: Schema.optional(Schema.String),
      intervalSeconds: Schema.optional(Schema.Number),
      until: Schema.optional(Schema.String),
      last: Schema.optional(Schema.Struct({ at: Schema.Number, exitCode: Schema.Number, output: Schema.String })),
    }),
  ),
  notices: Schema.Array(Schema.Unknown),
})

/** An entry Prime's tabs list: an alarm or a monitor, not a latch. */
const alarmOrMonitor = <E extends { readonly kind: "alarm" | "monitor" | "latch" }>(entry: E) => {
  if (entry.kind === "latch") return []
  return [{ ...entry, kind: entry.kind }]
}

/** wake_list's pending alarms and monitors, as `<id> <kind>`, sorted. */
const listed = (answer: string) => [...answer.matchAll(/^- (\S+): (alarm|monitor)\b/gm)].map((match) => `${match[1]} ${match[2]}`).toSorted()

seeded("the dock's Wakes and Monitors tabs show wake_list's entries, and each is one running row of the session's automation list", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({
      seed,
      script: () => World.say("Noted."),
      processes: (command) => {
        if (command === PROBE) return { exitCode: 0, stdout: "waiting\n", ms: 20 }
        return World.PROCESSES(command)
      },
    })
    const store = storeProbe()
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(store.plugin, { directory: WORK })
    const session = yield* world.session(WORK)
    const set = (tool: string, input: Schema.Json) => world.tool(session, tool, input).pipe(Effect.map((answer) => idOf(answer.output)))

    /** The pane as Prime draws it: each tab's rows, as `<id> <kind>` and as its line of text. */
    const paneOf = world.rpc(WAKES.id, "pending", { sessionIDs: [session] }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Answer)),
      Effect.map(({ now, entries, notices }) => {
        const wakes = { now, entries: entries.flatMap(alarmOrMonitor), notices: notices.length }
        const rows = [...tabEntries(wakes, "alarm"), ...tabEntries(wakes, "monitor")]
        return { ids: rows.map((entry) => `${entry.id} ${entry.kind}`).toSorted(), lines: rows.map((entry) => wakeRow(entry, now)), monitors: tabEntries(wakes, "monitor") }
      }),
    )
    const listOf = world.tool(session, "wake_list", {}).pipe(Effect.map((answer) => listed(answer.output)))

    const soon = yield* set("wake", { afterSeconds: 10 * 60 + (seed % 5) * 60, note: "SOON: fires during the run" })
    const repeat = yield* set("wake", { afterSeconds: 3600, everySeconds: 600, note: "REPEAT: every ten minutes after an hour" })
    const notice = yield* set("wake", { afterSeconds: 7200, mode: "notify", note: "NOTICE: waits for a turn" })
    const dropped = yield* set("wake", { afterSeconds: 5400, note: "DROPPED: cancelled from the pane" })
    const watch = yield* set("monitor", { command: PROBE, intervalSeconds: 30, until: "^READY$", note: "WATCH: never ready" })
    const all = [soon, repeat, notice, dropped, watch]
    expect(all.filter((id) => id === "")).toEqual([])
    yield* world.advance(2 * MINUTE)

    // The pane's rows are wake_list's entries.
    const pending = [`${soon} alarm`, `${repeat} alarm`, `${notice} alarm`, `${dropped} alarm`, `${watch} monitor`].toSorted()
    const first = yield* paneOf
    expect(first.ids).toEqual(pending)
    expect(yield* listOf).toEqual(first.ids)
    // And each of them is one running row of the session's automation list, which runs nothing else.
    const rows = active(yield* store.rows(session))
    expect(all.map((id) => naming(rows, id).length)).toEqual([1, 1, 1, 1, 1])
    expect(rows).toHaveLength(all.length)
    // The Monitors tab's newest output line is what the monitor's row keeps.
    expect(first.monitors.map((entry) => [entry.id, lastOutput(entry.last)])).toEqual([[watch, "waiting"]])
    expect(naming(rows, watch).map((row) => row.kept.includes("waiting"))).toEqual([true])

    // The pane's cancel key: the entry goes from the pane, from wake_list and from the store together.
    yield* world.rpc(WAKES.id, "cancel", { sessionID: session, id: dropped })
    // Then one alarm fires at its time: gone from all three; the others stay in all three.
    yield* world.advance(20 * MINUTE)
    yield* world.until(() => world.sessions.get(session)?.running !== true, 10 * MINUTE)
    const left = [`${repeat} alarm`, `${notice} alarm`, `${watch} monitor`].toSorted()
    const second = yield* paneOf
    expect(second.ids).toEqual(left)
    expect(yield* listOf).toEqual(second.ids)
    const after = active(yield* store.rows(session))
    expect(all.map((id) => naming(after, id).length)).toEqual([0, 1, 1, 0, 1])
    expect(after).toHaveLength(left.length)
    expect(second.lines).toHaveLength(left.length)
  }),
)
