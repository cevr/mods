import { describe, expect, test } from "bun:test"
import type { Message, Session } from "@dotfiles/opencode-subagents/family"
import { read, type Reads } from "@dotfiles/opencode-subagents/opencode/view"
import { familyReader } from "@dotfiles/opencode-subagents/solid/reader"
import { fromFamily, liveStates } from "./subagents.ts"

const session = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  parentID: "root",
  time: { created: 0 },
  running: false,
  shells: [],
  shellsRead: true,
  permissions: [],
  questions: [],
  messages: [],
  ...over,
})
const thought = (text: string, agent = "worker"): Message => ({ type: "assistant", agent, parts: [{ type: "words", text }] })
const notice = (childID: string, state: string, at: number): Message => ({ type: "notice", childID, state, at, text: "" })
const launch = (child: string, description: string): Message => ({
  type: "assistant",
  parts: [{ type: "call", tool: "subagent", status: "completed", input: { description, background: true }, metadata: { sessionID: child } }],
})

describe("fromFamily", () => {
  test("gives every shared row's live state by session, stopped ones long past their linger included", () => {
    const now = 1_000_000
    const family = {
      root: "root",
      sessions: [
        session("root", { parentID: undefined, messages: [launch("run", "Fix money parsing"), notice("old", "completed", 5), notice("gone", "cancelled", 6)] }),
        session("run", { agent: "implementor", time: { created: 1, busy: now - 65_000 }, running: true, messages: [thought("Check the money parser first. Then test.")] }),
        session("ask", { agent: "worker", title: "Ask", time: { created: 2 }, running: true, permissions: ["edit src/a.ts"] }),
        session("hold", {
          agent: "worker",
          title: "Hold",
          time: { created: 2 },
          running: true,
          messages: [{ type: "assistant", parts: [{ type: "call", tool: "bash", status: "running", input: { command: "sleep 60" }, metadata: {} }] }],
        }),
        session("old", { agent: "verifier", title: "Old", outcome: "succeeded", time: { created: 3, idle: 5 } }),
        session("gone", { agent: "worker", title: "Gone", outcome: "interrupted", time: { created: 4, idle: 6 } }),
        session("bad", { agent: "worker", title: "Bad", outcome: "failed", time: { created: 5, idle: 7 } }),
        session("unknown", { title: "Unknown", time: { created: 6 } }),
        session("queued", { agent: "worker", title: "Queued", time: { created: 7 }, latch: { hold: "pace", reason: "held", opensAt: now + 60_000, at: now } }),
      ],
    }
    expect([...fromFamily(family)]).toEqual([
      ["run", { state: "running" }],
      ["ask", { state: "blocked" }],
      ["hold", { state: "waiting" }],
      ["old", { state: "done", since: 5 }],
      ["gone", { state: "failed", since: 6 }],
      ["bad", { state: "failed", since: 7 }],
      ["unknown", { state: "done" }],
      // A latched subagent is queued work: it waits.
      ["queued", { state: "waiting" }],
    ])
  })

  test("gives the live state of a subagent at any depth under the root: a chain 6 deep, each one's own row", () => {
    const now = 1_000_000
    const chain = Array.from({ length: 6 }, (_, index) => `c${index}`)
    // Each link under the one before it, the first under the root; the five above have finished, the deepest works.
    const parents = ["root", ...chain]
    const { parentID: _root, ...root } = session("root")
    const family = {
      root: "root",
      sessions: [
        root,
        ...chain.slice(0, 5).map((id, index) =>
          session(id, { parentID: parents[index], agent: "worker", title: `link ${index}`, time: { created: index, busy: index, idle: index + 1 }, outcome: "succeeded" }),
        ),
        session("c5", { parentID: "c4", agent: "worker", title: "link 5", time: { created: 5, busy: now - 1_000 }, running: true, messages: [thought("Deepest link at work.")] }),
      ],
    }
    const live = fromFamily(family)
    expect([...live.keys()].toSorted()).toEqual(chain)
    expect(live.get("c5")).toEqual({ state: "running" })
  })

  test("a linked child without positive evidence does not move the item to Waiting or Done", () => {
    const observed = { revision: 2, sinceReload: false, at: 1, waitingOn: "Wake", diagnostic: false } as const
    const live = fromFamily({ root: "root", sessions: [
      session("unknown", { lifecycle: { ...observed, kind: "unknown" } }),
      session("admitted", { lifecycle: { ...observed, kind: "continuing" } }),
    ] })
    expect([...live]).toEqual([["admitted", { state: "waiting" }]])
  })
})

test("the states a view asks for one by one are the whole family's", () => {
  const ids = ["root", "run", "old", "ask", "under", "bare"]
  const reads: Reads<string> = {
    session: {
      get: (id) => ({
        id, parentID: { root: "", under: "bare" }[id] ?? "root", title: id, agent: "worker", time: { created: ids.indexOf(id), idle: 5 },
        ...{ old: { outcome: "failed" as const } }[id],
      }),
      root: () => "root",
      family: () => ids,
      status: (id) => ({ run: "running" as const, under: "running" as const })[id] ?? "idle",
      permission: { list: (id) => ({ ask: [{ action: "edit", resources: ["a.ts"] }] })[id] ?? [] },
      form: { list: () => [] },
      message: { list: () => [] },
    },
    shell: { list: () => [] },
  }
  const whole = fromFamily(read(reads, "root"))
  const live = liveStates(reads, "root", familyReader())
  expect(ids.map((id) => [id, live.get(id)])).toEqual(ids.map((id) => [id, whole.get(id)]))
  expect([...whole.keys()]).toEqual(["run", "old", "ask", "bare", "under"])
})
