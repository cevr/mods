// Reading the family from the TUI's data, as `context.data` answers.
import { describe, expect, test } from "bun:test"
import { message, read, stepShown, type Reads, type SessionInfo, type ShellInfo } from "./view.ts"

interface Fixture {
  readonly info: SessionInfo
  readonly status?: "idle" | "running"
  readonly permissions?: ReadonlyArray<{ readonly action: string; readonly resources: ReadonlyArray<string> }>
  readonly forms?: ReadonlyArray<string>
  readonly messages?: ReadonlyArray<unknown>
}

const reads = (sessions: Readonly<Record<string, Fixture>>, shells: Readonly<Record<string, ReadonlyArray<ShellInfo>>> = {}): Reads<string> => ({
  session: {
    get: (id) => sessions[id]?.info,
    root: (id) => {
      let at = id
      for (let parent = sessions[at]?.info.parentID; parent; parent = sessions[at]?.info.parentID) at = parent
      return at
    },
    family: (id) => Object.keys(sessions).filter((key) => key !== id),
    status: (id) => sessions[id]?.status ?? "idle",
    permission: { list: (id) => sessions[id]?.permissions },
    form: { list: (id) => sessions[id]?.forms?.map((title) => ({ title })) },
    message: { list: (id) => sessions[id]?.messages ?? [] },
  },
  shell: { list: (location) => shells[location ?? "default"] ?? [] },
})

test("a call's step is read from its input as the row shows it; words in its place, or half a step, are none", () => {
  const step = { run: "pc", unit: "auth", round: 2 }
  expect(stepShown({ description: "Build it", step })).toEqual({ step: { unit: "auth", round: 2 } })
  expect(stepShown({ step: { ...step, role: "implementor" } })).toEqual({ step: { role: "implementor", unit: "auth", round: 2 } })
  for (const input of [{}, { step: "auth r2" }, { step: { unit: "auth" } }, { description: "implementor auth r2" }]) expect(stepShown(input)).toEqual({})
})

describe("read", () => {
  const world = reads({
    root: {
      info: { id: "root", parentID: null, title: "three workers", time: { created: 0 } },
      messages: [
        { type: "user", id: "u", text: "go" },
        {
          type: "assistant",
          agent: "build",
          content: [
            { type: "reasoning", text: "Start them." },
            { type: "tool", name: "subagent", time: { created: 1, completed: 2 }, state: { status: "completed", input: { description: "Fix CSV" }, metadata: { sessionID: "a" } } },
            { type: "tool", name: "bash", time: { created: 3 }, state: { status: "streaming", input: "{\"comm", metadata: { sessionID: "x" } } },
            { type: "tool", name: "bash", time: { created: 3 }, state: { status: "error", input: {}, error: { message: "nope" } } },
            { type: "file", url: "x" },
          ],
        },
        { type: "synthetic", time: { created: 9 }, text: "done", metadata: { source: "subagent", childID: "a", state: "completed" } },
        { type: "synthetic", time: { created: 9 }, text: "plan", metadata: { source: "plan" } },
      ],
    },
    a: {
      info: { id: "a", parentID: "root", title: "Fix CSV", agent: "worker", outcome: "succeeded", time: { created: 1, busy: 2, idle: 8 } },
      status: "running",
      permissions: [{ action: "shell", resources: ["rm out"] }, { action: "edit", resources: [] }],
      forms: ["Which?"],
    },
  })
  const family = read(world, "a")

  test("a legacy synthetic notice remains display data, and an assistant quoting it is just words", () => {
    const text = '<subagent sessionID="a" state="error">\nFixture error\n</subagent>'
    expect(message({ type: "synthetic", text, time: { created: 10 } })).toEqual({
      type: "notice", childID: "a", state: "error", at: 10, text,
    })
    expect(message({ type: "assistant", content: [{ type: "text", text }] })).toEqual({
      type: "assistant", parts: [{ type: "words", text }],
    })
  })

  test("reads from the root of the session, whichever session of the family the route shows", () => {
    expect(family.root).toBe("root")
    expect(family.sessions.map((session) => session.id)).toEqual(["root", "a"])
  })

  test("each session's fields, run status, permissions and questions", () => {
    expect(family.sessions[1]).toMatchObject({
      id: "a",
      parentID: "root",
      title: "Fix CSV",
      agent: "worker",
      outcome: "succeeded",
      time: { created: 1, busy: 2, idle: 8 },
      running: true,
      permissions: ["shell rm out", "edit"],
      questions: ["Which?"],
      messages: [],
    })
    expect(family.sessions[0]).not.toHaveProperty("parentID")
  })

  test("the model is the latest step's, else the session's", () => {
    const step = (id: string) => ({ type: "assistant", agent: "worker", model: { id, providerID: "anthropic" }, content: [] })
    const models = reads({
      root: { info: { id: "root", time: { created: 0 } } },
      a: { info: { id: "a", parentID: "root", model: { id: "gpt-6.1-sol" }, time: { created: 1 } }, messages: [step("claude-sonnet-4-5"), step("claude-opus-5-5")] },
      b: { info: { id: "b", parentID: "root", model: { id: "gpt-6.1-sol" }, time: { created: 2 } } },
    })
    expect(read(models, "root").sessions.map((session) => session.model)).toEqual([undefined, "claude-opus-5-5", "gpt-6.1-sol"])
  })

  test("a step's variant follows its model after a colon; an agy worker's model is its session's when the host carries agy's, else the one agy reported, else none, never the host's stand-in", () => {
    // As the subagent tool leaves an agy child: the host's stand-in model on the session and its steps, the
    // acp-agent's runner marking it agy's on its first turn and adding the model once agy reports it.
    const models = reads({
      root: { info: { id: "root", time: { created: 0 } } },
      a: { info: { id: "a", parentID: "root", time: { created: 1 } }, messages: [{ type: "assistant", agent: "worker", model: { id: "claude-fable-5-2", providerID: "anthropic", variant: "medium" }, content: [] }] },
      b: { info: { id: "b", parentID: "root", agent: "agy", model: { id: "sim-model", variant: "default" }, metadata: { agy: true, agyModel: "gemini-4-neon-high" }, time: { created: 2 } }, messages: [{ type: "assistant", agent: "agy", model: { id: "sim-model", providerID: "sim", variant: "default" }, content: [] }] },
      c: { info: { id: "c", parentID: "root", agent: "agy", model: { id: "sim-model", variant: "default" }, metadata: { agy: true }, time: { created: 3 } }, messages: [{ type: "assistant", agent: "agy", model: { id: "sim-model", providerID: "sim", variant: "default" }, content: [] }] },
      // Just made by the subagent tool, before the runner's first turn marks it: its agent alone makes it agy's.
      d: { info: { id: "d", parentID: "root", agent: "agy", model: { id: "sim-model", variant: "default" }, time: { created: 4 } }, messages: [{ type: "assistant", agent: "agy", model: { id: "sim-model", providerID: "sim", variant: "default" }, content: [] }] },
      // On a host that takes a step's model: the session and its steps carry agy's own, read like any other child's.
      e: { info: { id: "e", parentID: "root", agent: "agy", model: { id: "gemini-4-neon", providerID: "antigravity", variant: "high" }, metadata: { agy: true, agyModel: "gemini-4-neon-high" }, time: { created: 5 } }, messages: [{ type: "assistant", agent: "agy", model: { id: "gemini-4-neon", providerID: "antigravity", variant: "high" }, content: [] }] },
    })
    expect(read(models, "root").sessions.map((session) => `${session.id} ${session.model ?? "none"}`)).toEqual(["root none", "a claude-fable-5-2:medium", "b gemini-4-neon-high", "c none", "d none", "e gemini-4-neon:high"])
  })

  test("assistant steps with their words and calls, and the subagent stop notices; nothing else", () => {
    expect(family.sessions[0]?.messages).toEqual([
      {
        type: "assistant",
        agent: "build",
        parts: [
          { type: "words", text: "Start them." },
          { type: "call", tool: "subagent", status: "completed", input: { description: "Fix CSV" }, metadata: { sessionID: "a" }, started: 1, completed: 2 },
          { type: "call", tool: "bash", status: "streaming", input: {}, metadata: {}, started: 3 },
          { type: "call", tool: "bash", status: "error", input: {}, metadata: {}, error: "nope", started: 3 },
        ],
      },
      { type: "notice", childID: "a", state: "completed", at: 9, text: "done" },
    ])
  })
})

describe("a latched child", () => {
  test("keeps Wake's host metadata when there is no Kernel, and does not fill in an owner's answer from it", () => {
    const mark = { hold: "pace", reason: "held", opensAt: 20, recheckAt: 12, at: 10, cancelledAt: 15 }
    const world = reads({
      root: { info: { id: "root", time: { created: 0 } } },
      a: { info: { id: "a", parentID: "root", time: { created: 1 }, metadata: { latch: mark } } },
      b: { info: { id: "b", parentID: "root", time: { created: 2 }, metadata: { latch: mark } } },
      c: { info: { id: "c", parentID: "root", time: { created: 3 }, metadata: { latch: { hold: "pace" } } } },
    })
    const [, a, b, c] = read(world, "root", "local", message, new Map([
      ["b", { child: "b", execution: { kind: "none" } }],
    ])).sessions
    expect(a?.latch).toEqual(mark)
    expect(b).not.toHaveProperty("latch")
    expect(c).not.toHaveProperty("latch")
  })
})

describe("a session's background work", () => {
  const world = reads({
    root: { info: { id: "root", time: { created: 0 } } },
    a: {
      info: { id: "a", parentID: "root", time: { created: 1 } },
      messages: [
        {
          type: "assistant",
          content: [
            { type: "tool", name: "shell", time: { created: 2, completed: 3 }, state: { status: "completed", input: { command: "sleep 2", background: true }, metadata: { status: "running", shellID: "sh_1" } } },
            {
              type: "tool",
              name: "kernel",
              time: { created: 4, completed: 5 },
              state: {
                status: "completed",
                input: { code: "await tools.shell({ command: 'bun test', background: true })" },
                metadata: {
                  operations: [
                    { tool: "shell", status: "completed", input: { command: "bun test", background: true }, output: "moved", metadata: { shellID: "sh_2" } },
                    { tool: "read", status: "error", input: { path: "x" }, error: "missing" },
                    { tool: 7, status: "completed", input: {} },
                  ],
                },
              },
            },
          ],
        },
        { type: "synthetic", time: { created: 6 }, text: "<shell>", metadata: { source: "shell", shellID: "sh_1", jobID: "sh_1", state: "completed" } },
        { type: "synthetic", time: { created: 7 }, text: "<shell>", metadata: { source: "shell", state: "completed" } },
      ],
    },
  })

  test("a kernel call carries the tools its cell called, and a shell's stop notice names its shell", () => {
    expect(read(world, "a").sessions[1]?.messages).toEqual([
      {
        type: "assistant",
        parts: [
          { type: "call", tool: "shell", status: "completed", input: { command: "sleep 2", background: true }, metadata: { status: "running", shellID: "sh_1" }, started: 2, completed: 3 },
          {
            type: "call",
            tool: "kernel",
            status: "completed",
            input: { code: "await tools.shell({ command: 'bun test', background: true })" },
            metadata: expect.objectContaining({ operations: expect.any(Array) }),
            started: 4,
            completed: 5,
            calls: [
              { type: "call", tool: "shell", status: "completed", input: { command: "bun test", background: true }, metadata: { shellID: "sh_2" } },
              { type: "call", tool: "read", status: "error", input: { path: "x" }, metadata: {}, error: "missing" },
            ],
          },
        ],
      },
      { type: "shell", shellID: "sh_1", state: "completed", at: 6 },
    ])
  })
})

describe("a session's running shells", () => {
  const shell = (id: string, sessionID: unknown, over: Partial<ShellInfo> = {}): ShellInfo => ({
    id,
    status: "running",
    command: `cd /w && sleep ${id}`,
    metadata: { sessionID, description: "Wait for proof DONE\n" },
    ...over,
  })
  const world = reads(
    {
      root: { info: { id: "root", time: { created: 0 } } },
      a: { info: { id: "a", parentID: "root", time: { created: 1 } } },
    },
    {
      default: [shell("sh_1", "a"), shell("sh_2", "a", { metadata: { sessionID: "a" } }), shell("sh_3", "a", { status: "killed" }), shell("sh_4", undefined), shell("sh_5", "root")],
      elsewhere: [shell("sh_9", "a")],
    },
  )

  test("are the registry's running shells, each by the session that started it, from the location asked for", () => {
    const [root, a] = read(world, "root").sessions
    expect(a?.shells).toEqual([
      { id: "sh_1", command: "cd /w && sleep sh_1", description: "Wait for proof DONE" },
      { id: "sh_2", command: "cd /w && sleep sh_2" },
    ])
    expect(root?.shells.map((each) => each.id)).toEqual(["sh_5"])
    expect(read(world, "root", "elsewhere").sessions[1]?.shells.map((each) => each.id)).toEqual(["sh_9"])
  })
})

describe("when a step's words and calls happened", () => {
  const world = reads({
    root: { info: { id: "root", time: { created: 0 } } },
    a: {
      info: { id: "a", parentID: "root", time: { created: 1 } },
      messages: [
        {
          type: "assistant",
          time: { created: 10, streamed: 12, completed: 20 },
          content: [
            { type: "reasoning", text: "Think.", time: { created: 11, completed: 13 } },
            { type: "text", text: "Say." },
            { type: "tool", name: "bash", time: { created: 14, ran: 15 }, state: { status: "running", input: { command: "sleep 9" }, metadata: {} } },
          ],
        },
        { type: "assistant", time: { created: 30 }, content: [{ type: "text", text: "Live." }] },
      ],
    },
  })

  test("a thought by its own end, words by their step's end (else its start), a call by when it ran", () => {
    expect(read(world, "a").sessions[1]?.messages).toEqual([
      {
        type: "assistant",
        parts: [
          { type: "words", text: "Think.", at: 13 },
          { type: "words", text: "Say.", at: 20 },
          { type: "call", tool: "bash", status: "running", input: { command: "sleep 9" }, metadata: {}, started: 15 },
        ],
      },
      { type: "assistant", parts: [{ type: "words", text: "Live.", at: 30 }] },
    ])
  })
})
