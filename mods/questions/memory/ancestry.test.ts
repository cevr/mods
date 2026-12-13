// Where an asker stands, as the letter its root gets says it (ancestry.ts): over random trees up to 8 deep, the
// questions model puts a subagent's question to the root of its tree with the asker's depth and its chain from the root,
// each session's description, agent and state; the open listing (`held`) shows the same line; a long chain is cut in
// the middle, never losing the root's own child or the asker's parent.
import * as MemoryDigest from "@dotfiles/opencode-digest/memory/log"
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Layer, Option } from "effect"
import { type Link, lineOf, MAX_SHOWN } from "../ancestry.ts"
import * as Model from "../model.ts"
import { QuestionsModel } from "../model.ts"
import { Changes } from "../service.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const next = (seed: number) => {
  let state = seed
  return (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state % n
  }
}

/** One of two, by a coin: `heads` on 0. */
const coin = <A>(flip: number, heads: A, tails: A): A => Option.getOrElse(Option.as(Option.liftPredicate(flip, (side) => side === 0), heads), () => tails)

/**
 * A random tree up to 8 deep under the seed's root, added to `sessions` (one host for every seed, each tree under a
 * root of its own): each session's parent, depth, title, agent and whether its turn runs.
 */
const treeOf = (sessions: MemoryCourier.MemorySessions, seed: number) => {
  const random = next(seed)
  const root = `ses_${seed}_root`
  sessions.inboxes.set(root, [])
  sessions.family.set(root, { id: root, title: "the orchestrator", agent: "orchestrator", running: false })
  const depth = new Map([[root, 0]])
  const parent = new Map<string, string>()
  const ids = [root]
  const depthOf = (id: string) => Option.getOrElse(Option.fromUndefinedOr(depth.get(id)), () => 0)
  for (let index = 0; index < 1 + random(24); index++) {
    const above = ids.filter((id) => depthOf(id) < 8)
    const deepest = above.reduce((best, id) => coin(Number(depthOf(id) <= depthOf(best)), id, best), root)
    const under = coin(random(2), deepest, Option.getOrElse(Option.fromUndefinedOr(above[random(above.length)]), () => root))
    const id = `ses_${seed}_${String(index).padStart(2, "0")}`
    MemoryCourier.child(sessions, { id, parentID: under, title: `worker unit ${index} r1`, agent: coin(random(2), "worker", "implementor"), running: random(2) === 0 })
    depth.set(id, depthOf(under) + 1)
    parent.set(id, under)
    ids.push(id)
  }
  const chainOf = (id: string): ReadonlyArray<string> =>
    Option.match(Option.fromUndefinedOr(parent.get(id)), { onNone: () => [id], onSome: (above) => [...chainOf(above), id] })
  return { root, depth, ids, chainOf }
}

/** The questions model over `sessions`, on a store of its own. */
const modelOver = (sessions: MemoryCourier.MemorySessions) =>
  Model.layer.pipe(
    Layer.provide(MemoryDigest.writer(MemoryDigest.empty())),
    Layer.provide(MemoryStore.layer(MemoryStore.empty())),
    Layer.provide(MemoryCourier.layer(sessions)),
    Layer.provide(Layer.succeed(Changes, Changes.of({ changed: () => Effect.void }))),
  )

/** The letters put to `root`, in order. */
const lettersAt = (sessions: MemoryCourier.MemorySessions, root: string) =>
  Option.getOrElse(Option.fromUndefinedOr(sessions.inboxes.get(root)), () => []).map((message) => message.letter)

/** A link's state as the tree has it: the asker and a session whose turn runs are running, the rest waiting. */
const stateIn = (sessions: MemoryCourier.MemorySessions, asker: string, sessionID: string) =>
  coin(Number(!(sessionID === asker || sessions.family.get(sessionID)?.running === true)), "running", "waiting")

/** One seed's ask, on the host `sessions`: the letter at its root and the open listing agree with its tree. */
const askAt = (sessions: MemoryCourier.MemorySessions, seed: number) =>
  Effect.gen(function* () {
    const { root, depth, ids, chainOf } = treeOf(sessions, seed)
    const asker = Option.getOrElse(Option.fromUndefinedOr(ids[1 + next(seed * 7)(ids.length - 1)]), () => root)
    const model = yield* QuestionsModel
    yield* model.put(asker, { questions: [{ question: `Which way, ${asker}?`, assume: "left" }] }, root, "")
    const held = yield* model.held([asker])
    const letters = lettersAt(sessions, root)
    expect([seed, letters.length]).toEqual([seed, 1])
    const ancestry = Option.getOrThrow(Option.fromUndefinedOr(letters[0]?.metadata.asked?.ancestry))
    expect([seed, ancestry.depth, ancestry.chain.map((link) => link.sessionID)]).toEqual([seed, depth.get(asker) ?? -1, [...chainOf(asker)]])
    for (const link of ancestry.chain) {
      const info = sessions.family.get(link.sessionID)
      expect([seed, link.sessionID, link.description, link.agent ?? "", link.state]).toEqual([seed, link.sessionID, info?.title ?? "", info?.agent ?? "", stateIn(sessions, asker, link.sessionID)])
    }
    expect([seed, ancestry.task]).toEqual([seed, sessions.family.get(asker)?.title ?? ""])
    expect(letters[0]?.text).toContain(`Where it stands: ${ancestry.line}`)
    expect([seed, held.map((question) => question.ancestry?.line)]).toEqual([seed, [ancestry.line]])
  })

describe("an ask's ancestry", () => {
  it.effect("over random trees up to 8 deep: the letter at the root names the asker's depth and its chain as the tree has them, and the open listing shows the same line", () =>
    Effect.suspend(() => {
      const sessions = MemoryCourier.empty()
      return Effect.forEach(Array.from({ length: 60 }, (_, at) => at + 1), (seed) => askAt(sessions, seed), { discard: true }).pipe(Effect.provide(modelOver(sessions)))
    }),
  )

  test("a chain past the count is cut in the middle by name, keeping the root, its own child, the asker's parent and the asker", () => {
    const link = (index: number): Link => ({ sessionID: `ses_${index}`, description: `link ${index}`, agent: "worker", state: coin(Number(index !== 11), "running", "waiting") })
    const chain = Array.from({ length: 12 }, (_, index) => link(index))
    expect(lineOf(chain)).toBe(
      "depth 11 · link 0 (worker, waiting) > link 1 (worker, waiting) > link 2 (worker, waiting) > … 6 more … > link 9 (worker, waiting) > link 10 (worker, waiting) > link 11 (worker, running)",
    )
    for (let length = 1; length <= 40; length++) {
      const all = Array.from({ length }, (_, index) => link(index))
      const line = lineOf(all)
      expect(line.startsWith(`depth ${length - 1} · `)).toBe(true)
      for (const kept of new Set([0, 1, length - 2, length - 1].filter((at) => at >= 0 && at < length))) expect(line).toContain(`link ${kept} (`)
      const cut = Math.max(0, length - MAX_SHOWN)
      expect([length, line.includes("more …"), line.includes(`… ${cut} more …`)]).toEqual([length, cut > 0, cut > 0])
    }
  })

  it.effect("the root's own child asking reads depth 1 under the root", () =>
    Effect.suspend(() => {
      const sessions = MemoryCourier.empty("ses_root")
      sessions.family.set("ses_root", { id: "ses_root", title: "the orchestrator", running: false })
      MemoryCourier.child(sessions, { id: "ses_child", parentID: "ses_root", title: "implementor auth r1", agent: "implementor" })
      return Effect.gen(function* () {
        yield* (yield* QuestionsModel).put("ses_child", { questions: [{ question: "Which port?", assume: "8080" }] }, "ses_root", "")
        expect(lettersAt(sessions, "ses_root")[0]?.metadata.asked?.ancestry?.line).toBe("depth 1 · the orchestrator (waiting) > implementor auth r1 (implementor, running)")
      }).pipe(Effect.provide(modelOver(sessions)))
    }),
  )
})
