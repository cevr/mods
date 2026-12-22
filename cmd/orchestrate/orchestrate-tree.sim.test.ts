// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Subagents nest as deep as the pool allows (owner, 2026-12-13: "we should be
// able to do infinitely amount of sub-agents, as long as the pool allows for
// it"): a property test on the simulated host at 20 seeds. The host takes the
// depth mods' generated config sets (scripts/host-settings.ts SUBAGENT_DEPTH); the
// seed draws a tree of up to 12 sessions under a root, up to 6 deep, and a
// pool stand-in that holds every start for its first stretch. Each session
// starts its own children one by one, ends its turn while they work, and
// answers when every child has reported. The orchestrate and wakes plugins are
// their composition roots on the world (sim/plugins.ts).
//
// It holds:
// - every start is admitted, or latched by the pool's own hold (the pace, its
//   reason in the pool's words) and admitted when it opens; none is refused,
//   and no depth limit is ever said;
// - each session's tree is the drawn one, at every depth;
// - a parent whose turn ended before its children finished is not left: each
//   child reports its answer once to its own parent (the session that started
//   it), before or after that parent's turn ends; the last wakes it, and so on
//   up to the root, which hears the whole tree.
// Stopping a session stops its whole subtree: mods/kernel/subagents.test.ts
// ("a tree of any depth"), the stop the kernel's tools.subagent handle runs.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { paceOfReply, parseAdmission } from "@dotfiles/opencode-orchestrate/pace"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option } from "effect"
import { SUBAGENT_DEPTH } from "../../scripts/host-settings.ts"
import * as Plugins from "../../sim/plugins.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrate-tree.sim.test.ts")

const WORK = "/scratch/tree"
/** The orchestrate plugin's fixed clock: a Wednesday afternoon, so only the pace holds. */
const PIN = "2026-11-04T15:00:00Z"
const DEEPEST = 6
/** How long the pool holds every start, from the start of the run. */
const HOLD_MS = 20_000
const POOL_WORDS = "scripted 5h window is full"

const node = (index: number) => `NODE <${index}>`
const done = (index: number) => `DONE <${index}>`

/** The seed's tree: each session's parent (the root, 0, has none), up to DEEPEST deep, leaning on the deepest. */
const treeOf = (seed: number): ReadonlyArray<number> => {
  let state = seed * 7919 + 17
  const next = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % n
  }
  const parents = [-1]
  const depth = [0]
  for (let index = 1; index < 3 + next(10); index++) {
    const open = [...depth.keys()].filter((session) => (depth[session] ?? 0) < DEEPEST)
    // The first of the deepest open, as a strict-max scan finds it.
    const deepest = open.toSorted((one, other) => (depth[other] ?? 0) - (depth[one] ?? 0) || one - other)[0] ?? 0
    const parent = Option.getOrElse(Option.map(Option.liftPredicate(next(3), (flip) => flip === 0), () => open[next(open.length)] ?? 0), () => deepest)
    parents.push(parent)
    depth.push((depth[parent] ?? 0) + 1)
  }
  return parents
}

const childrenOf = (parents: ReadonlyArray<number>, index: number) => [...parents.keys()].filter((child) => parents[child] === index)
const depthOf = (parents: ReadonlyArray<number>, index: number): number =>
  Option.match(Option.liftPredicate(index, (at) => at > 0), { onNone: () => 0, onSome: (at) => 1 + depthOf(parents, parents[at] ?? 0) })

/** Each session's model: start its children one at a time, end its turn while they work, answer once each reported. */
const script =
  (parents: ReadonlyArray<number>): World.Script =>
  (request) => {
    const s = request.text
    if (request.kind !== "primary") return World.say("tree")
    const own = Number(/NODE <(\d+)>/.exec(s)?.[1] ?? "-1")
    const children = childrenOf(parents, own)
    for (const child of children)
      if (!s.includes(`call_${own}_${child}`))
        return World.call(`call_${own}_${child}`, "subagent", { agent: "worker", description: `node ${child}`, prompt: `${node(child)}: do your part` })
    if (children.every((child) => s.includes(done(child)))) return World.say(done(own))
    return World.say("waiting on my subagents")
  }

/** The pool's stand-in: a hold on every start for the first HOLD_MS, then room. */
const POOL = { ...POOL_STATUS, methods: { pace: POOL_STATUS.methods.pace, started: POOL_STATUS.methods.started } }
const pool = (now: () => number) =>
  Plugin.define({
    id: "fixture.pool",
    effect: (ctx) =>
      ctx.rpc
        .register(POOL, {
          pace: () =>
            Effect.sync(() =>
              Option.match(Option.liftPredicate(now(), (at) => at < Date.parse(PIN) + HOLD_MS), {
                onSome: () => ({ ok: false, measured: true, reason: POOL_WORDS, retryAt: Date.parse(PIN) + HOLD_MS }),
                onNone: () => ({ ok: true, measured: true, reason: "scripted room" }),
              }),
            ),
          started: () => Effect.succeed({}),
        })
        .pipe(Effect.orDie, Effect.asVoid),
  })

seeded("a tree up to 6 deep: every start admitted or held by the pool alone, never by depth; each child reports to the parent that started it, up to the root", ({ seed, expect }) =>
  Effect.gen(function* () {
    const parents = treeOf(seed)
    const calls: Array<CallLine> = []
    const world = World.make({ seed, start: Date.parse(PIN), script: script(parents), subagentDepth: SUBAGENT_DEPTH })
    const codex = () => Option.fromUndefinedOr(paceOfReply(parseAdmission(0, "admit: scripted room\n")))
    yield* world.load(Plugins.orchestrate({ lines: calls, codex }), {
      directory: WORK,
      options: { now: PIN, codex: { providers: ["codex"], script: "/nonexistent/loop-probe-x/admit.ts" } },
    })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(pool(() => world.now()), { directory: WORK })
    const root = yield* world.session(WORK)
    yield* world.prompt(root, `${node(0)}: run the tree`)
    const heard = () => world.messages(root).some((message) => message.type === "assistant" && message.text === done(0))
    yield* world.until(heard, 30 * 60_000, 1_000)

    // The tree the host holds is the drawn one: each node a session under its parent's.
    const sessionOf = new Map<number, string>([[0, root]])
    for (const session of world.sessions.values()) {
      Option.map(Option.fromNullishOr(/^node (\d+)$/.exec(Option.getOrElse(session.title, () => ""))), (found) => sessionOf.set(Number(found[1]), session.id))
    }
    expect(sessionOf.size).toBe(parents.length)
    for (const [index, parent] of parents.entries()) {
      if (index === 0) continue
      const session = world.sessions.get(sessionOf.get(index) ?? "")
      expect([index, Option.getOrUndefined(session?.parentID ?? Option.none())]).toEqual([index, sessionOf.get(parent)])
    }
    expect(Math.max(...parents.map((_, index) => depthOf(parents, index)))).toBeLessThanOrEqual(DEEPEST)

    // Admitted once each, or latched by the pool's hold in its own words first; nothing refused, no depth said.
    const started = calls.filter((each): each is Extract<CallLine, { readonly kind: "call" }> => each.kind === "call")
    expect(started.map((each) => each.description).toSorted()).toEqual(
      parents.slice(1).map((_, at) => `node ${at + 1}`).toSorted(),
    )
    expect(calls.filter((each) => each.kind === "denied")).toEqual([])
    const latched = calls.filter((each) => each.kind === "latched")
    expect(latched.length).toBeGreaterThan(0)
    for (const each of latched) expect(each).toMatchObject({ hold: "pace", why: expect.stringContaining(POOL_WORDS) })
    const told = [...sessionOf.values()].flatMap((sessionID) => world.messages(sessionID).map(line))
    for (const text of told) expect(text).not.toContain("depth limit")
    // The parent that started a held one is told so in the pool's words.
    expect(told.filter((text) => text.includes(`the pool's pace holds this agent: ${POOL_WORDS}`)).length).toBe(latched.length)

    // Each parent ended its turn while a child worked, and holds each child's answer once, wherever its waiting line
    // is: a child quick enough reports while its parent still starts the next one. The last answer comes after the
    // waiting line (it woke the parent), and the parent's own answer after them all.
    for (const [index] of parents.entries()) {
      const children = childrenOf(parents, index)
      if (children.length === 0) continue
      const messages = world.messages(sessionOf.get(index) ?? "")
      const said = (text: string) => messages.findIndex((message) => message.type === "assistant" && message.text === text)
      const waited = said("waiting on my subagents")
      expect([index, waited >= 0]).toEqual([index, true])
      const reports = children.map((child) => {
        const parts = ["<background-result", `sessionID="${sessionOf.get(child)}"`, done(child)]
        return [...messages.keys()].filter((at) => {
          const message = messages[at]
          return message?.type === "synthetic" && parts.every((part) => message.text.includes(part))
        })
      })
      expect([index, children.map((child, at) => [child, reports[at]?.length])]).toEqual([index, children.map((child) => [child, 1])])
      const last = Math.max(...reports.flat())
      expect([index, last > waited, said(done(index)) > last]).toEqual([index, true, true])
    }
  }),
)
