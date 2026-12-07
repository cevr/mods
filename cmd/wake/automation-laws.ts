// What the laws of the fold (mods/wake/SPEC.md) read, beside the simulated host's own readers: the session's rows in
// OpenCode's automation store, a wake's fires in the conversation, the ids the wake tools answer with, and a batch
// law's run as a trace of mods/wake/Batch.tla.
//
// The store is read as a plugin reads it on the pin (fork a315cb00, packages/plugin/src/effect/plugin.ts):
// `ctx.experimental.automation.list({ sessionID })`, through a plugin of the law's own loaded beside the wakes. The
// store is the host's, so any plugin's context lists the same rows. A host with no automation store answers no rows.
import { Plugin } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import type { Observation } from "everystate"
import { DateTime, Effect, Option, Schema } from "effect"
import type * as World from "../../sim/world.ts"

/** A row of the automation list, as a law reads it. */
export interface Row {
  readonly id: string
  readonly name: string
  /** `active`, `paused` or `done`. */
  readonly status: string
  /** `at`, `every`, `cron` or `event`. */
  readonly trigger: string
  readonly runs: number
  /** When it next runs, epoch ms; none once it is done. */
  readonly dueAt: Option.Option<number>
  /** What the row keeps of its last run: its `lastOutput` and its `state`, as text. */
  readonly kept: string
  /** The whole row as text: what it names (a wake's id, its note) wherever the form put it. */
  readonly said: string
}

const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The rows of `sessionID` in the automation store of the host `ctx` came from; none where it has no store. */
const listed = (ctx: Plugin.Context, sessionID: string) =>
  Effect.suspend(() => ctx.experimental.automation.list({ sessionID: SessionID.make(sessionID) })).pipe(
    Effect.map((rows) =>
      rows.map(
        (row): Row => ({
          id: row.id,
          name: row.name,
          status: row.status,
          trigger: row.trigger.type,
          runs: row.runCount,
          dueAt: Option.map(Option.fromUndefinedOr(row.nextDueAt), DateTime.toEpochMillis),
          kept: text([row.lastOutput, row.state]),
          said: text(row),
        }),
      ),
    ),
    Effect.catchCause(() => Effect.succeed<ReadonlyArray<Row>>([])),
  )

/** The law's own plugin and the store's reading through its context. Load `plugin` beside the wakes. */
export const storeProbe = () => {
  const seen = { ctx: Option.none<Plugin.Context>() }
  const plugin = Plugin.define({
    id: "dotfiles-opencode.automation-law",
    effect: (ctx) =>
      Effect.sync(() => {
        seen.ctx = Option.some(ctx)
      }),
  })
  /** The session's rows, oldest first. */
  const rows = (sessionID: string) => Option.match(seen.ctx, { onNone: () => Effect.succeed<ReadonlyArray<Row>>([]), onSome: (ctx) => listed(ctx, sessionID) })
  return { plugin, rows }
}

/** The rows that still run. */
export const active = (rows: ReadonlyArray<Row>) => rows.filter((row) => row.status === "active")

/** The rows that name `id` (a wake's id): as their own id, their name or their program's arguments. */
export const naming = (rows: ReadonlyArray<Row>, id: string) => rows.filter((row) => row.said.includes(id))

/** A wake's fire in the conversation: the synthetic message its letter came in. */
export const fires = (world: World.World, sessionID: string) =>
  world.messages(sessionID).flatMap((message) => {
    if (message.type === "synthetic" && message.metadata["source"] === "wake") return [message]
    return []
  })

/** The id `wake` or `monitor` answered with ("Alarm <id> set", "Monitor <id> set"); empty when it set none. */
export const idOf = (answer: string) => /^(?:Alarm|Monitor) (\S+) set/.exec(answer)?.[1] ?? ""

/** The ids `wake_list` lists as pending ("- <id>: alarm ...", "- <id>: monitor ..."), in its order. */
export const listedIds = (answer: string) => [...answer.matchAll(/^- (\S+): (?:alarm|monitor)\b/gm)].map((match) => String(match[1]))

/** The model's requests for a session's own turns (no title, no compaction). */
export const turns = (world: World.World, sessionID: string) => world.asked().filter((request) => request.sessionID === sessionID && request.kind === "primary").length

/** The rows of mods/wake/Batch.tla: `a` and `b` are due together, `c` later. */
export type BatchRow = "a" | "b" | "c"

/** One recorded step of a batch law's run, in order. */
export type BatchEvent =
  | { readonly type: "stop" }
  | { readonly type: "start" }
  /** A wake message reached the inbox, naming these rows, once `ticks` of the two due times had passed. */
  | { readonly type: "message"; readonly rows: ReadonlyArray<BatchRow>; readonly ticks: number }

/**
 * A run as a trace of mods/wake/Batch.tla: time passes up to each message's instant, the tick takes what is owed,
 * the message is in the inbox, its rows are marked and the batch is done with; a stop and a start are the spec's.
 * The spec's claim is not seen from outside: it is placed just before its message, which holds for a run where no
 * due time passes between a claim and its delivery.
 */
export const batchTrace = (events: ReadonlyArray<BatchEvent>): ReadonlyArray<Observation> => [
  { state: { tick: 0, up: true, inbox: [], claim: [] } },
  ...events.flatMap((event, index): ReadonlyArray<Observation> => {
    if (event.type === "stop") return [{ action: "Crash", state: { up: false } }]
    if (event.type === "start") return [{ action: "Start", state: { up: true } }]
    const before = events.slice(0, index).flatMap(messageOf)
    const tick = Math.max(0, ...before.map((each) => each.ticks))
    return [
      ...Array.from({ length: Math.max(0, event.ticks - tick) }, (): Observation => ({ action: "Advance" })),
      { action: "Claim" },
      { action: "Deliver", state: { inbox: [...before.map((each) => each.rows), event.rows] } },
      ...event.rows.map((row): Observation => ({ action: "MarkRow", params: [row] })),
      { action: "Close", state: { claim: [] } },
    ]
  }),
]

/** A message event, alone; nothing for a stop or a start. */
const messageOf = (event: BatchEvent) => {
  if (event.type !== "message") return []
  return [event]
}
