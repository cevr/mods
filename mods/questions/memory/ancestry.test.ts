// Where an asker stands, as the letter its root gets says it (ancestry.ts): over random trees up to 8 deep, the
// questions model puts a subagent's question to the root of its tree with the asker's depth and its chain from the root,
// each session's description, agent and state; the open listing (`held`) shows the same line; a long chain is cut in
// the middle, never losing the root's own child or the asker's parent.
import * as MemoryDigest from "@dotfiles/opencode-digest/memory/log"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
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

/** A random tree under `ses_root`, up to 8 deep: each session's parent, depth, title, agent and whether its turn runs. */
const treeOf = (seed: number) => {
  const random = next(seed)
  const sessions = MemoryCourier.empty("ses_root")
  sessions.family.set("ses_root", { id: "ses_root", title: "the orchestrator", agent: "orchestrator", running: false })
  const depth = new Map([["ses_root", 0]])
  const parent = new Map<string, string>()
  const ids = ["ses_root"]
  for (let index = 0; index < 1 + random(24); index++) {
    const above = ids.filter((id) => (depth.get(id) ?? 0) < 8)
    const deepest = above.reduce((best, id) => ((depth.get(id) ?? 0) > (depth.get(best) ?? 0) ? id : best), "ses_root")
    const under = random(2) === 0 ? deepest : (above[random(above.length)] ?? "ses_root")
    const id = `ses_${String(index).padStart(2, "0")}`
    MemoryCourier.child(sessions, { id, parentID: under, title: `worker unit ${index} r1`, agent: random(2) === 0 ? "worker" : "implementor", running: random(2) === 0 })
    depth.set(id, (depth.get(under) ?? 0) + 1)
    parent.set(id, under)
    ids.push(id)
  }
  const chainOf = (id: string): ReadonlyArray<string> => (id === "ses_root" ? [id] : [...chainOf(parent.get(id) ?? "ses_root"), id])
  return { sessions, depth, ids, chainOf }
}

const run = <A, E>(sessions: MemoryCourier.MemorySessions, body: (model: QuestionsModel["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    QuestionsModel.use(body).pipe(
      Effect.provide(
        Model.layer.pipe(
          Layer.provide(MemoryDigest.writer(MemoryDigest.empty())),
          Layer.provide(MemoryStore.layer(MemoryStore.empty())),
          Layer.provide(MemoryCourier.layer(sessions)),
          Layer.provide(Layer.succeed(Changes, { changed: () => Effect.void })),
        ),
      ),
    ),
  )

describe("an ask's ancestry", () => {
  test("over random trees up to 8 deep: the letter at the root names the asker's depth and its chain as the tree has them, and the open listing shows the same line", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { sessions, depth, ids, chainOf } = treeOf(seed)
      const asker = ids[1 + next(seed * 7)(ids.length - 1)] ?? "ses_00"
      const store = MemoryStore.empty()
      const layer = Model.layer.pipe(
        Layer.provide(MemoryDigest.writer(MemoryDigest.empty())),
        Layer.provide(MemoryStore.layer(store)),
        Layer.provide(MemoryCourier.layer(sessions)),
        Layer.provide(Layer.succeed(Changes, { changed: () => Effect.void })),
      )
      const use = <A, E>(body: (model: QuestionsModel["Service"]) => Effect.Effect<A, E>) => Effect.runPromise(QuestionsModel.use(body).pipe(Effect.provide(layer)))
      await use((model) => model.put(asker, { questions: [{ question: `Which way, ${asker}?`, assume: "left" }] }, "ses_root", ""))
      const letters = (sessions.inboxes.get("ses_root") ?? []).map((message) => message.letter)
      expect([seed, letters.length]).toEqual([seed, 1])
      const ancestry = letters[0]?.metadata.asked?.ancestry
      const chain = chainOf(asker)
      expect([seed, ancestry?.depth, ancestry?.chain.map((link) => link.sessionID)]).toEqual([seed, depth.get(asker), [...chain]])
      for (const link of ancestry?.chain ?? []) {
        const info = sessions.family.get(link.sessionID)
        const state = link.sessionID === asker || info?.running === true ? "running" : "waiting"
        expect([seed, link]).toEqual([seed, { sessionID: link.sessionID, description: info?.title ?? "", agent: info?.agent, state }])
      }
      expect([seed, ancestry?.task]).toEqual([seed, sessions.family.get(asker)?.title])
      expect(letters[0]?.text).toContain(`Where it stands: ${ancestry?.line}`)
      const held = await use((model) => model.held([asker]))
      expect([seed, held.map((question) => question.ancestry?.line)]).toEqual([seed, [ancestry?.line]])
    }
  })

  test("a chain past the count is cut in the middle by name, keeping the root, its own child, the asker's parent and the asker", () => {
    const link = (index: number): Link => ({ sessionID: `ses_${index}`, description: `link ${index}`, agent: "worker", state: index === 11 ? "running" : "waiting" })
    const chain = Array.from({ length: 12 }, (_, index) => link(index))
    expect(lineOf(chain)).toBe(
      "depth 11 · link 0 (worker, waiting) > link 1 (worker, waiting) > link 2 (worker, waiting) > … 6 more … > link 9 (worker, waiting) > link 10 (worker, waiting) > link 11 (worker, running)",
    )
    for (let length = 1; length <= 40; length++) {
      const all = Array.from({ length }, (_, index) => link(index))
      const line = lineOf(all)
      expect(line.startsWith(`depth ${length - 1} · `)).toBe(true)
      for (const kept of [all[0], all[1], all.at(-2), all.at(-1)]) if (kept !== undefined) expect(line).toContain(`${kept.description} (`)
      if (length <= MAX_SHOWN) expect(line).not.toContain("more …")
      else expect(line).toContain(`… ${length - MAX_SHOWN} more …`)
    }
  })

  test("the root's own child asking reads depth 1 under the root", async () => {
    const sessions = MemoryCourier.empty("ses_root")
    sessions.family.set("ses_root", { id: "ses_root", title: "the orchestrator", running: false })
    MemoryCourier.child(sessions, { id: "ses_child", parentID: "ses_root", title: "implementor auth r1", agent: "implementor" })
    await run(sessions, (model) => model.put("ses_child", { questions: [{ question: "Which port?", assume: "8080" }] }, "ses_root", ""))
    expect(sessions.inboxes.get("ses_root")?.[0]?.letter.metadata.asked?.ancestry?.line).toBe(
      "depth 1 · the orchestrator (waiting) > implementor auth r1 (implementor, running)",
    )
  })
})
