// What a host at rest reads (server-reads-follow-events-not-timers): the questions, idle-compaction and
// orchestrate plugins over the simulated host, whose root has 40 live children and many that ended weeks ago, half of
// them with a sheet of closed questions, with one terminal's tray asking for the family's questions.
// In ten quiet minutes the plugins read sessions, storage and history as often at 3,000 ended children as at 100, and
// name no ended child.
import type { Plugin } from "@opencode/plugin/effect"
import { keyOf } from "@dotfiles/opencode-questions/opencode/store"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { Effect, Option, Predicate, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/quiet-reads.sim.test.ts")

/** A list's page, or a scan's; none for one session or one value. */
const readPage = Schema.decodeUnknownOption(Schema.Union([Schema.Struct({ entries: Schema.Array(Schema.Unknown) }), Schema.Struct({ data: Schema.Array(Schema.Unknown) })]))

const DIRECTORY = "/scratch/quiet"
const LIVE = 40
const QUIET_MS = 600_000
/** The tray asks every two seconds; five times as seldom here, for the file's time. */
const POLL_MS = 10_000

interface Reads {
  /** Rows read, by what read them. */
  readonly rows: Record<string, number>
  /** The ended children a read named or answered. */
  readonly ended: Set<string>
}

/** `plugin` over a context whose reads of sessions, storage and history are counted, a list or a scan by its rows. */
const counted = (plugin: Plugin.Plugin, reads: Reads): Plugin.Plugin => {
  const watch = <T extends object>(domain: string, target: T, methods: ReadonlyArray<string>): T =>
    Object.assign(Object.create(target), Object.fromEntries(methods.flatMap((method) => {
      const real: unknown = Object.entries(target).find(([name]) => name === method)?.[1]
      if (!Predicate.isFunction(real)) return []
      return [[method, (...input: ReadonlyArray<unknown>) =>
        Effect.tap(real.apply(target, input), (answer: Schema.Json) => Effect.sync(() => {
          const rows = Option.getOrElse(Option.map(readPage(answer), (page) => ("entries" in page && page.entries) || ("data" in page && page.data) || []), () => [answer])
          const name = `${domain}.${method}`
          reads.rows[name] = (reads.rows[name] ?? 0) + rows.length
          for (const [id] of Bun.inspect([input, rows], { depth: 4 }).matchAll(/ses_old_\d+/g)) reads.ended.add(id)
        }))]]
    })))
  return {
    ...plugin,
    effect: (ctx) => plugin.effect(Object.assign(Object.create(ctx), {
      session: watch("session", ctx.session, ["get", "list", "messages", "context", "history"]),
      storage: watch("storage", ctx.storage, ["get", "scan"]),
    })),
  }
}

const measured = (seed: number, ended: number) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("sim: nothing to do") })
    const reads: Reads = { rows: {}, ended: new Set() }
    const root = yield* world.session(DIRECTORY)
    const model = Option.getOrThrow(Option.fromUndefinedOr(world.sessions.get(root)))
    const now = world.now()
    const child = (id: string, idle: Option.Option<number>) =>
      world.sessions.set(id, { ...model, id, parentID: Option.some(root), agent: "implementor", busy: Option.some(now - 2_000), idle, messages: [], inbox: [], admitted: new Set(), shells: [] })
    const old = Array.from({ length: ended }, (_, index) => `ses_old_${String(index).padStart(4, "0")}`)
    const live = Array.from({ length: LIVE }, (_, index) => `ses_live_${String(index).padStart(2, "0")}`)
    for (const id of old) child(id, Option.some(now - 1_000))
    for (const id of live) child(id, Option.none())
    const sheets = new Map<string, Schema.Json>()
    old.forEach((id, index) => {
      if (index % 2 === 0) sheets.set(keyOf(id), { next: 2, rows: [], rev: 1 })
    })
    world.storage.set(QUESTIONS.id, sheets)
    for (const plugin of [Plugins.questions, Plugins.idleCompact, Plugins.orchestrate()]) yield* world.load(counted(plugin, reads), { directory: DIRECTORY })
    const family = [root, ...old, ...live]
    const quiet = (until: number) => Effect.gen(function* () {
      while (world.now() < until) {
        const fiber = world.runtime.fork(world.clientRpc(QUESTIONS.id, "open", { sessionIDs: family }))
        const next = world.now() + POLL_MS
        yield* world.until(() => world.now() >= next && Option.isSome(Option.fromNullishOr(fiber.pollUnsafe())), 60_000)
      }
    })
    // The start's own reads, and the first ask's, come once.
    yield* quiet(world.now() + 60_000)
    for (const each of Object.keys(reads.rows)) delete reads.rows[each]
    reads.ended.clear()
    yield* quiet(world.now() + QUIET_MS)
    return { rows: { ...reads.rows }, ended: reads.ended.size }
  })

seeded("ten quiet minutes read as much at 3,000 ended children as at 100, and no ended child", ({ seed, expect }) =>
  Effect.gen(function* () {
    const few = yield* measured(seed, 100)
    const many = yield* measured(seed, 3_000)
    expect(many).toEqual(few)
    expect(many.ended).toBe(0)
  }))
