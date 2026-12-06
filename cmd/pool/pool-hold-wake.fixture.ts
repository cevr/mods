// The setup pool-hold-wake.sim.test.ts, pool-hold-wake-roots.sim.test.ts, pool-hold-wake-chats.sim.test.ts share, split so each file keeps its CPU budget.
import * as HoldWake from "@dotfiles/opencode-pool/hold-wake"
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"

export const MINUTE = 60_000
export const WORK = "/scratch/wake"
export const POOL = "dotfiles-opencode.pool"
export const HOLD_ROW = "anthropic/hold/cred_first"
export const ANSWER = "woken child answered"

export const RESTARTS = ["none", "reload", "down-up"] as const

/** What a held root's own subagent is at the hold: live ones make the root an orchestrator, the others do not. */
export const CHILDREN = ["pool-held", "latched", "running", "none", "finished", "cancelled-latch"] as const
export type ChildKind = (typeof CHILDREN)[number]
export const ORCHESTRATING: ReadonlyArray<ChildKind> = ["pool-held", "latched", "running"]

/** One held root with one subagent of `child`'s kind at the hold, on a host with no Step. */
export const heldRoot = (seed: number, child: ChildKind) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first"])
    const opens = World.START + 10 * MINUTE
    const world: World.World = World.make({
      seed,
      sendRefusal: false,
      script: () => World.say(""),
      anthropic: {
        accounts,
        script: ({ body }) => {
          const tools = body["tools"]
          if (!Array.isArray(tools) || tools.length === 0) return { kind: "ok", text: "Title" }
          return { kind: "ok", text: ANSWER }
        },
      },
      integrations: { anthropic: Arr.map(Object.values(accounts), (account) => ({ id: "cred_first", label: "Anthropic 1", ...account, expires: World.START + 24 * 60 * MINUTE })) },
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* world.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } })
    const hold = (until: number) =>
      Option.match(Option.fromUndefinedOr(world.storage.get(POOL)), { onNone: () => {}, onSome: (rows) => void rows.set(HOLD_ROW, { kind: "rate-limit", at: world.now(), until }) })
    hold(opens)
    const root = yield* world.session(WORK, { title: "the orchestrator" })
    const entry = (id: string) => Option.getOrThrow(Option.fromUndefinedOr(world.sessions.get(id)))
    if (child !== "none") {
      const sub = yield* world.session(WORK, { parentID: root, title: "a unit" })
      const mark = { hold: "pace", reason: "pace", opensAt: opens + 60 * MINUTE, recheckAt: opens + 60 * MINUTE, at: world.now() }
      // The host's own record of the child, as the wakes (its latch mark) and its executions leave it.
      if (child === "latched") entry(sub).metadata = { latch: mark }
      if (child === "cancelled-latch") entry(sub).metadata = { latch: { ...mark, cancelledAt: world.now() } }
      if (child === "running") entry(sub).busy = Option.some(world.now())
      if (child === "finished") {
        entry(sub).busy = Option.some(world.now() - MINUTE)
        entry(sub).idle = Option.some(world.now())
      }
      // Held by the pool: its turn ends held, and its report wakes the root, whose own turn ends held too.
      if (child === "pool-held") yield* world.prompt(sub, "do the unit's work")
    }
    if (child !== "pool-held") yield* world.prompt(root, "run the night's units")
    yield* world.advance(MINUTE)
    const executions = () => world.trace().split("\n").filter((line) => line.includes("session.execution.started") && line.includes(root)).length
    const wakes = () => world.messages(root).map(line).filter((text) => text.includes(HoldWake.ROOT_WAKE_TEXT)).length
    const asked = () => world.asked().filter((request) => request.sessionID === root && line(request).includes(HoldWake.ROOT_WAKE_TEXT))
    const running = () => entry(root).running
    // The pool's record of the root's hold (its `held-send/` row), which says whether the root orchestrates.
    const row = () => Option.flatMap(Option.fromUndefinedOr(world.storage.get(POOL)), (rows) => Option.fromUndefinedOr(rows.get(`held-send/${root}`)))
    return { world, root, opens, hold, executions, wakes, asked, running, row }
  })
