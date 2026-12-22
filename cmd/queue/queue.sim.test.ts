// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The queue on the simulated host (sim/world.ts), at 20 seeds: the verify-opencode skill's queue journey
// (`.claude/skills/verify-opencode/features/queue.md`), driven by the verify model
// (sim/verify-model.ts `worldScript`), the same prompts a verifier types into the real TUI. The plugin
// is `cmd/queue/server.ts`'s `make` on the world's context over its memory store (sim/plugins.ts `queue`).
//
// The owner asks the agent to set its queue, then to mark one item done; the tool answers the list as it
// stands, the queue RPC the sidebar reads answers each change with a new revision, a refused change is a
// tool error that changes nothing, a subagent's queue is its own, the queue outlives a reload, and a deleted
// session's queue goes. What the sidebar draws stays in tests/queue.test.ts.
import { describe } from "bun:test"
import { Effect, Schema } from "effect"
import { WAITING_ON } from "@dotfiles/opencode-queue/item"
import { QUEUE, Snapshot } from "@dotfiles/opencode-queue/queue"
import { QUESTIONS_ANSWERED as QUESTIONS } from "./server.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Read from "../../sim/readings.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { worldScript } from "../../sim/verify-world.ts"

const { seeded } = simulationRunner("cmd/queue/queue.sim.test.ts")

const WORK = "/scratch/project"
const decode = Schema.decodeUnknownSync(Snapshot)

const SET =
  'verify: call queue {"set":[{"id":"pool","text":"Sidebar pool worker","state":"running"},{"id":"panes","text":"Close old Claude panes","state":"needs-you","ask":"q1"}]}'
const DONE = 'verify: call queue {"upsert":[{"id":"panes","state":"done"}]}'
const REFUSED = 'verify: call queue {"upsert":[{"id":"pool","state":"blocked"}]}\nverify: say refused as it should be'

describe("the queue on the world", () => {
  seeded("the agent sets its queue and marks an item done; the tool and the RPC answer each change, a refusal changes nothing", ({ seed, expect }) =>
    Effect.gen(function* () {
      const world = World.make({ seed, script: worldScript })
      yield* world.load(Plugins.queue(), { directory: WORK })
      yield* world.load(Plugins.questions, { directory: WORK })
      const root = yield* world.session(WORK, { title: "Queue root" })
      const get = (sessionID: string) => world.rpc(QUEUE.id, "get", { sessionID }).pipe(Effect.map(decode))
      expect(yield* get(root)).toEqual({ revision: 0, items: [] })
      expect((yield* world.tool(root, "ask_user_async", { questions: [{ question: "Close the old Claude panes?", assume: "leave them" }] })).error).toBeFalsy()

      yield* world.prompt(root, SET)
      yield* world.until(() => Read.texts(world, root).length === 1 && Read.idle(world, root), 60_000)
      expect(Read.answers(world, root, "queue")).toEqual(["Queue: 2 open (1 needs-you, 1 running). Changed:\n● pool [running]: Sidebar pool worker\n! panes [needs-you]: Close old Claude panes · ask q1"])
      expect(Read.texts(world, root)).toEqual(["verify: 1 call(s) done; the last answered: ! panes [needs-you]: Close old Claude panes · ask q1"])
      const first = yield* get(root)
      expect([first.revision, first.items.map((item) => [item.id, item.state])]).toEqual([1, [["pool", "running"], ["panes", "needs-you"]]])

      yield* world.prompt(root, DONE)
      yield* world.until(() => Read.texts(world, root).length === 2 && Read.idle(world, root), 60_000)
      const second = yield* get(root)
      expect([second.revision, second.items.map((item) => [item.id, item.state])]).toEqual([2, [["pool", "running"], ["panes", "done"]]])

      yield* world.prompt(root, REFUSED)
      yield* world.until(() => Read.texts(world, root).length === 3 && Read.idle(world, root), 60_000)
      expect(Read.answers(world, root, "queue")[2]).toContain('Item "pool": unknown state "blocked"')
      expect(Read.texts(world, root)[2]).toBe("refused as it should be")
      expect((yield* get(root)).revision).toBe(2)
    }),
  )

  seeded("nothing waits on the owner without an open question: an item naming an answered or unknown ask is refused, and a questions plugin that does not answer refuses it too", ({ seed, expect }) =>
    Effect.gen(function* () {
      const world = World.make({ seed, script: worldScript })
      yield* world.load(Plugins.queue(), { directory: WORK })
      yield* world.load(Plugins.questions, { directory: WORK })
      const root = yield* world.session(WORK, { title: "Queue root" })
      const get = (sessionID: string) => world.rpc(QUEUE.id, "get", { sessionID }).pipe(Effect.map(decode))
      const go = (ask: string) => world.tool(root, "queue", { upsert: [{ id: "go", text: "Start units 2-7", state: "needs-you", ask }] })
      yield* world.tool(root, "ask_user_async", { questions: [{ question: "Start units 2-7?", assume: "wait" }, { question: "Publish?", assume: "wait" }] })
      yield* world.rpc(QUESTIONS.id, "answer", { sessionID: root, answers: [{ id: "q1", answer: "go" }] })
      yield* world.advance(1_000)

      expect((yield* go("q1")).output).toContain('item "go" waits on ask q1, which the owner has answered')
      expect((yield* go("q7")).output).toContain("ask q7, which is not an open question of yours")
      expect((yield* world.tool(root, "queue", { upsert: [{ id: "go", text: "Start units 2-7", state: "waiting", detail: "waits on your word" }] })).output).toContain(WAITING_ON)
      expect((yield* get(root)).revision).toBe(0)

      yield* world.rpcFault(QUESTIONS.id, "answered", "die")
      expect((yield* go("q2")).output).toContain("the questions plugin did not answer")
      expect((yield* get(root)).revision).toBe(0)
      yield* world.rpcFault(QUESTIONS.id, "answered", "none")
      expect((yield* go("q2")).output).toContain("! go [needs-you]: Start units 2-7 · ask q2")
      expect((yield* get(root)).items.map((item) => [item.id, item.ask])).toEqual([["go", "q2"]])
    }),
  )

  seeded("a subagent's queue is its own, the queue outlives a reload, and a deleted session's queue goes", ({ seed, expect }) =>
    Effect.gen(function* () {
      const world = World.make({ seed, script: worldScript })
      yield* world.load(Plugins.queue(), { directory: WORK })
      const root = yield* world.session(WORK, { title: "Queue root" })
      const child = yield* world.session(WORK, { title: "Queue child", parentID: root })
      const get = (sessionID: string) => world.rpc(QUEUE.id, "get", { sessionID }).pipe(Effect.map(decode))

      yield* world.prompt(root, 'verify: call queue {"set":[{"id":"a","text":"Parent\'s","state":"next"}]}')
      yield* world.prompt(child, 'verify: call queue {"set":[{"id":"b","text":"Child\'s","state":"running"}]}')
      yield* world.until(() => Read.texts(world, root).length >= 1 && Read.texts(world, child).length >= 1 && Read.idle(world, root) && Read.idle(world, child), 60_000)
      expect((yield* get(root)).items.map((item) => item.id)).toEqual(["a"])
      expect((yield* get(child)).items.map((item) => item.id)).toEqual(["b"])

      yield* world.restart
      expect(yield* get(root)).toEqual({ revision: 1, items: [{ id: "a", text: "Parent's", state: "next", owner: "mine" }] })

      yield* world.remove(root)
      yield* world.advance(1_000)
      expect(yield* get(root)).toEqual({ revision: 0, items: [] })
      expect(world.stale()).toEqual([])
    }),
  )
})
