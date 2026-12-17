// The fx-style tool group's words, from calls as OpenCode stores them.
import { describe, expect, test } from "bun:test"
import { BURST_MS } from "./burst.ts"
import { canonical, toolInput, type Call } from "./call.ts"
import {
  alone,
  branch,
  callBody,
  entryKey,
  followsGroup,
  groupEntries,
  groupHeader,
  groupLead,
  groupRun,
  hasBody,
  headerRuns,
  listed,
  rowEnding,
  rows,
  subject,
  partDraws,
  partKey,
  thoughtBlock,
  toolRun,
  verb,
} from "./group.ts"
import { detailOf, nextLevel, type Detail, type Level } from "./detail.ts"
import { joinedLines, joinedNotices, noticeApart, noticeBurst, noticeGroup, noticeHost, noticeLines, noticeResult, shellTally } from "./notice.ts"
import type { AssistantMessage, Fields, Message, Part, SyntheticMessage, ToolPart, ToolState } from "./session.ts"

let ids = 0
function call(
  name: string,
  input: Fields,
  state: "completed" | "running" | "error" = "completed",
  metadata: Fields = {},
): ToolPart {
  const id = `call_${++ids}`
  const time = { created: 0, ...(state === "running" ? {} : { completed: 1 }) }
  if (state === "running") return { type: "tool", id, name, time, state: { status: "running", input, metadata: {} } }
  if (state === "error")
    return {
      type: "tool",
      id,
      name,
      time,
      state: { status: "error", input, error: { type: "tool.error", message: "File not found: x.md" } },
    }
  return { type: "tool", id, name, time, state: { status: "completed", input, content: [], metadata } }
}
/** A call the turn's interrupt cut short, as the host ends it. */
function cut(name: string, input: Fields, type = "aborted"): ToolPart {
  const part = call(name, input, "error")
  return { ...part, state: { status: "error", input, error: { type, message: "Tool execution aborted" } } }
}
/** The call `part` with its state changed to `state`. */
const restated = (part: ToolPart, state: (input: Fields, metadata: Fields) => ToolState): ToolPart => ({
  ...part,
  state: state(toolInput(part), part.state.status === "completed" ? (part.state.metadata ?? {}) : {}),
})
/** A model step of `content`, made at `created`. */
const step = (id: string, content: ReadonlyArray<Part>, time: AssistantMessage["time"] = { created: 0 }): AssistantMessage => ({
  type: "assistant",
  id,
  time,
  content,
})
const user = (id: string, text: string): Message => ({ type: "user", id, text, time: { created: 0 } })
const calls = (...parts: ToolPart[]): Call[] => parts.map((part) => ({ tool: canonical(part.name), part }))
const words = (list: Call[]) => headerRuns(list).map((run) => run.text).join("")
const edit = (path: string, additions: number, deletions: number) =>
  call("apply_patch", { patchText: "" }, "completed", { files: [{ relativePath: path, patch: "", additions, deletions }] })

describe("the group header", () => {
  test("names each kind once, the largest count first, capitalising only the first phrase", () => {
    const list = calls(
      call("bash", { command: "ls" }),
      call("read", { path: "a.ts" }),
      call("read", { path: "b.ts" }),
      call("read", { path: "c.ts" }),
      call("bash", { command: "pwd" }),
      call("grep", { pattern: "TODO" }),
      edit("a.ts", 1, 1),
    )
    expect(words(list)).toBe("Read 3 files · ran 2 commands · searched 1 pattern · edited 1 file")
  })

  test("puts the kinds still running last, in the running tense", () => {
    expect(words(calls(call("read", { path: "a.ts" }), call("bash", { command: "sleep 20" }, "running")))).toBe(
      "Read 1 file · running 1 command",
    )
  })

  test("ends with the failures, drawn in the error tone; a failed call still counts in its kind", () => {
    const runs = headerRuns(calls(call("read", { path: "a.ts" }), call("read", { path: "x.md" }, "error")))
    expect(runs.map((run) => run.text).join("")).toBe("Read 2 files · 1 failed")
    expect(runs.at(-1)).toEqual({ text: "1 failed", tone: "error" })
  })

  test("names the background-question tools as one family, each header naming whom, each row by its first question", () => {
    const ask = (tool: string) => call(tool, { questions: [{ question: "Which port?", assume: "8080" }, { question: "Keep --legacy?", assume: "yes" }] })
    const answer = call("answer_subagent", { answers: [{ id: "ses_c:q1", text: "3000" }] })
    // Side by side: the owner's, the orchestrator's, and the orchestrator's answer read alike.
    expect([ask("ask_user_async"), ask("ask_orchestrator"), answer].map((part) => words(calls(part)))).toEqual([
      "Asked the owner",
      "Asked the orchestrator",
      "Answered a subagent",
    ])
    expect(words(calls(ask("ask_orchestrator"), ask("ask_orchestrator")))).toBe("Asked the orchestrator 2×")
    expect(words(calls(call("ask_orchestrator", { questions: [{ question: "Q?", assume: "y" }] }, "running")))).toBe("Asking the orchestrator")
    expect(rows(calls(ask("ask_user_async"), answer, call("ask_orchestrator", { withdraw: ["q1"] }))).map((row) => `${verb(row)} ${subject(row)}`)).toEqual([
      "Asked the owner Which port?",
      "Answered a subagent ses_c:q1: 3000",
      "Asked the orchestrator withdraw q1",
    ])
  })

  test("names the background-shell tools, and their rows by the shell", () => {
    const list = calls(
      call("shell_list", {}),
      call("shell_read", { id: "sh_1", lines: 40 }),
      call("shell_read", { id: "sh_2" }),
      call("shell_kill", { id: "sh_1" }),
    )
    expect(words(list)).toBe("Read 2 shell outputs · listed shells · killed 1 command")
    expect(rows(list).map((row) => `${verb(row)} ${subject(row)}`.trim())).toEqual([
      "Listed shells",
      "Read sh_1, sh_2",
      "Killed sh_1",
    ])
  })

  test("names a shell call by its action: a background start, a list, and a check, wait and kill on a handle", () => {
    const list = calls(
      call("shell", { command: "bun dev", background: true }, "completed", { id: "sh_1", state: "running", backgrounded: "start" }),
      call("shell", { action: "list" }),
      call("shell", { action: "check", id: "sh_1", lines: 5 }),
      call("shell", { action: "wait", id: "sh_1", ms: 500 }),
      call("shell", { action: "kill", id: "sh_1" }),
      call("shell", { action: "run", command: "ls" }),
    )
    expect(words(list)).toBe(
      "Started 1 command in the background · listed shells · checked 1 shell · waited on 1 shell · killed 1 shell · ran 1 command",
    )
    expect(rows(list).map((row) => `${verb(row)} ${subject(row)}`.trim())).toEqual([
      "Started bun dev in the background",
      "Listed shells",
      "Checked sh_1",
      "Waited on sh_1",
      "Killed sh_1",
      "Ran ls",
    ])
    // Still running, each says so in the running tense.
    expect(rows(calls(call("shell", { action: "wait", id: "sh_1" }, "running"))).map(verb)).toEqual(["Waiting on"])
  })

  test("an older transcript's shell flag forms read as their actions", () => {
    const list = calls(
      call("shell", { list: true }),
      call("shell", { id: "sh_1", lines: 5 }),
      call("shell", { id: "sh_1", wait: 500 }),
      call("shell", { id: "sh_1", kill: true }),
    )
    expect(words(list)).toBe("Listed shells · checked 1 shell · waited on 1 shell · killed 1 shell")
    expect(rows(list).map((row) => `${verb(row)} ${subject(row)}`.trim())).toEqual([
      "Listed shells",
      "Checked sh_1",
      "Waited on sh_1",
      "Killed sh_1",
    ])
    expect(rows(calls(call("shell", { id: "sh_1", wait: 500 }, "running"))).map(verb)).toEqual(["Waiting on"])
  })

  test("a shell row's output drops the handle header its result leads with", () => {
    const part = call("shell", { command: "ls" }, "completed", { id: "sh_1", state: "exited", exitCode: 0 })
    const done = { ...part, state: { ...part.state, content: [{ type: "text", text: "sh_1 · exited 0 · 0.2 s" }, { type: "text", text: "a.ts" }] } } as ToolPart
    expect(callBody({ tool: "shell", part: done }).output).toBe("a.ts")
    // A kernel cell's record joins the parts into one text.
    const joined = { ...part, state: { ...part.state, content: [{ type: "text", text: "sh_1 · exited 0 · 0.2 s\na.ts" }] } } as ToolPart
    expect(callBody({ tool: "shell", part: joined }).output).toBe("a.ts")
  })

  test("counts an edit's files, and names an unknown tool by its id", () => {
    expect(words(calls(call("apply_patch", { patchText: "" }, "completed", { files: [{ relativePath: "a", patch: "" }, { relativePath: "b", patch: "" }] })))).toBe(
      "Edited 2 files",
    )
    expect(words(calls(call("todowrite", {}), call("todowrite", {})))).toBe("todowrite 2×")
  })
})

describe("cancels and width, as the header's words", () => {
  test("a cut call is no failure: the header counts it as cancelled, in the warning tone, and its row stands alone", () => {
    const list = calls(call("read", { path: "a.ts" }), cut("bash", { command: "sleep 9" }), cut("bash", { command: "sleep 8" }, "tool.interrupted"))
    const runs = headerRuns(list)
    expect(runs.map((run) => run.text).join("")).toBe("Ran 2 commands · read 1 file · 2 cancelled")
    expect(runs.at(-1)).toEqual({ text: "2 cancelled", tone: "warning" })
    const tree = rows(list)
    expect(tree.map((row) => row.outcome)).toEqual(["done", "cancelled", "cancelled"])
    const [, second] = tree
    expect(second && rowEnding(second)).toEqual({ text: "cancelled", tone: "warning" })
  })

  test("a command the host moved to the background says so, muted; a run of commands counts them", () => {
    const moved = call("shell", { command: "sleep 600" }, "completed", { backgrounded: "limit" })
    const [alone] = rows(calls(moved))
    expect(alone && rowEnding(alone)).toEqual({ text: "moved to the background", tone: "muted" })
    const [run] = rows(
      calls(
        call("shell", { command: "bun dev" }, "completed", { backgrounded: "user" }),
        call("shell", { command: "ls" }),
        call("shell", { command: "sleep 9" }, "completed", { backgrounded: "limit" }),
      ),
    )
    expect(run && rowEnding(run)).toEqual({ text: "2 moved to the background", tone: "muted" })
    // An explicit background start is no move; nor is an ordinary run.
    const [started] = rows(calls(call("shell", { command: "bun dev", background: true }, "completed", { background: true })))
    expect(started && rowEnding(started)).toBeUndefined()
  })

  test("narrow, kinds drop from the right; the first kind and the failures stay", () => {
    const list = calls(
      call("read", { path: "a.ts" }),
      call("read", { path: "b.ts" }),
      call("bash", { command: "ls" }),
      call("grep", { pattern: "x" }),
      call("read", { path: "x.md" }, "error"),
    )
    const at = (width: number) => headerRuns(list, width).map((run) => run.text).join("")
    expect(at(200)).toBe("Read 3 files · ran 1 command · searched 1 pattern · 1 failed")
    expect(at(40)).toBe("Read 3 files · ran 1 command · 1 failed")
    expect(at(10)).toBe("Read 3 files · 1 failed")
  })

  test("a row's subjects fit the width, then +N counts the rest; the first always shows", () => {
    expect(listed(["a.ts", "b.ts", "c.ts"])).toBe("a.ts, b.ts, c.ts")
    expect(listed(["a.ts", "b.ts", "c.ts"], 13)).toBe("a.ts, b.ts +1")
    expect(listed(["a-long-name.ts", "b.ts"], 4)).toBe("a-long-name.ts +1")
    const reads = rows(calls(call("read", { path: "a.ts" }), call("read", { path: "b.ts" }), call("read", { path: "c.ts" })))
    const [first] = reads
    expect(first && subject(first, 13)).toBe("a.ts, b.ts +1")
  })

})

describe("the tree rows", () => {
  test("fold calls to one tool with one outcome; a failure and a nonzero exit stand alone", () => {
    const list = calls(
      call("read", { path: "a.ts" }),
      call("read", { path: "b.ts" }),
      call("read", { path: "x.md" }, "error"),
      call("bash", { command: "pytest" }, "completed", { exit: 1 }),
      call("bash", { command: "pytest -x" }, "completed", { exit: 2 }),
    )
    const tree = rows(list)
    expect(tree.map((row) => `${verb(row)} ${subject(row)} [${row.outcome}]`)).toEqual([
      "Read a.ts, b.ts [done]",
      "Read x.md [failed]",
      "Ran pytest [warning]",
      "Ran pytest -x [warning]",
    ])
    const [row] = tree
    const [owner] = list
    expect(row?.owner).toBe(owner?.part.id)
  })

  test("a background subagent call reads as started, and does not fold with a foreground one", () => {
    const list = calls(
      call("subagent", { description: "fix-a", prompt: "A", background: true }),
      call("subagent", { description: "fix-b", prompt: "B", background: true }),
      call("subagent", { description: "review", prompt: "R" }),
    )
    expect(words(list)).toBe("Started 2 agents · ran 1 agent")
    expect(rows(list).map((row) => `${verb(row)} ${subject(row)}`)).toEqual(["Started fix-a", "Started fix-b", "Ran review"])
  })

  test("a running call reads in the running tense; a subagent names its agent and task", () => {
    const tree = rows(calls(call("task", { agent: "code-reviewer", prompt: "Review the diff." }, "running")))
    const [row] = tree
    expect(row && `${verb(row)} ${subject(row)}`).toBe("Running code-reviewer · Review the diff.")
  })

  test("a subagent with a description reads as that description alone, without its prompt", () => {
    const tree = rows(calls(call("subagent", { agent: "general", description: "Fix money parsing", prompt: "Task 1: a long brief." })))
    const [row] = tree
    expect(row && `${verb(row)} ${subject(row)}`).toBe("Ran Fix money parsing")
  })
})

describe("the tree's connectors and rail, at every level", () => {
  test("rows that rows follow are ├ and keep the rail under their bodies; the last is └ and its body has none", () => {
    expect([0, 1, 2].map((index) => branch(index, 3, false))).toEqual([
      { connector: "├", rail: true },
      { connector: "├", rail: true },
      { connector: "└", rail: false },
    ])
    // Overview's one failure row still hangs under the header.
    expect(branch(0, 1, false)).toEqual({ connector: "└", rail: false })
  })

  test("a row that is the group's line alone has no connector and no rail", () => {
    expect(branch(0, 1, true)).toEqual({ rail: false })
  })
})

describe("what hangs under a call at the all level", () => {
  /** A finished call with `output` as its text content. */
  const said = (part: ToolPart, output: string) =>
    restated(part, (input, metadata) => ({ status: "completed", input, metadata, content: [{ type: "text", text: output }] }))
  const one = (part: ToolPart): Call => ({ tool: canonical(part.name), part })
  const patch = one(said(edit("src/net.py", 1, 1), "Success. Updated src/net.py"))
  const reply = one(said(call("task", { agent: "code-reviewer", prompt: "Review." }), "Approved."))
  const started = one(said(call("subagent", { description: "fix-a", prompt: "A", background: true }), "Started."))
  const missing = one(call("read", { path: "x.md" }, "error"))

  test("a patch hangs its files' diffs, never its output", () => {
    const body = callBody(patch)
    expect(body.files.map((file) => file.path)).toEqual(["src/net.py"])
    expect(body.output).toBe("")
    expect(hasBody(body)).toBe(true)
  })

  test("a foreground agent that finished hangs its Agent message line and its reply; a background launch only its output", () => {
    expect(callBody(reply)).toEqual({ files: [], reply: true, output: "Approved." })
    expect(callBody(started)).toEqual({ files: [], reply: false, output: "Started." })
  })

  test("a launch saying Checking or Unknown did not return a foreground agent's reply", () => {
    for (const status of ["checking", "unknown"]) {
      const pending = one(said(call("subagent", { agent: "worker", prompt: "Review." }, "completed", { sessionID: "ses_c", status }), status))
      expect(callBody(pending)).toEqual({ files: [], reply: false, output: status })
    }
  })

  test("a subagent's reply shows without the host's envelope, in either form", () => {
    const wrapped = (text: string) => one(said(call("task", { agent: "code-reviewer", prompt: "Review." }), text))
    expect(callBody(wrapped('<background-result kind="subagent" sessionID="ses_c" state="completed" description="Review">\nApproved.\n</background-result>')).output).toBe(
      "Approved.",
    )
    expect(callBody(wrapped('<subagent sessionID="ses_c" state="completed" description="Review">\nApproved.\n</subagent>')).output).toBe("Approved.")
  })

  test("a failed read with no output hangs nothing, so no rail is drawn under it", () => {
    expect(hasBody(callBody(missing))).toBe(false)
  })
})

describe("a run, as one step's group", () => {
  const ids = (run: Call[]) => run.map((item) => item.part.id)

  test("is one step's calls: blank text between them does not end it; a thought and the step's edge do", () => {
    const [a, b, c, d] = [call("read", { path: "a" }), call("bash", { command: "ls" }), call("read", { path: "c" }), call("read", { path: "d" })]
    const messages = [
      step("m1", [{ type: "text", text: "Looking." }, a, { type: "text", text: " " }, b, { type: "reasoning", text: "Next the tests." }]),
      step("m2", [{ type: "reasoning", text: "Run them." }, c, d]),
    ]
    for (const [at, part] of [[0, a], [0, b]] as const) expect(ids(toolRun(messages, at, part.id))).toEqual([a.id, b.id])
    for (const [at, part] of [[1, c], [1, d]] as const) expect(ids(toolRun(messages, at, part.id))).toEqual([c.id, d.id])
    expect(toolRun(messages, 0, "text:0")).toEqual([])
  })

  test("answer text, a prompt or a notice ends it", () => {
    const [a, b, c] = [call("read", { path: "a" }), call("read", { path: "b" }), call("read", { path: "c" })]
    const messages = [
      step("m1", [a, { type: "text", text: "Found it." }, b]),
      user("u1", "go on"),
      step("m2", [c]),
    ]
    expect(ids(toolRun(messages, 0, a.id))).toEqual([a.id])
    expect(ids(toolRun(messages, 0, b.id))).toEqual([b.id])
    expect(ids(toolRun(messages, 2, c.id))).toEqual([c.id])
  })
})

describe("a message between two calls starts a new group", () => {
  const ids = (run: Call[]) => run.map((item) => item.part.id)

  test("a one-line intermediate text in the next step splits the calls into two groups", () => {
    const [a, b] = [call("bash", { command: "pytest" }), call("apply_patch", { patchText: "" })]
    const messages = [step("m1", [a]), step("m2", [{ type: "text", text: "Patching it." }, b])]
    expect(ids(groupRun(messages, "m1", a.id))).toEqual([a.id])
    expect(ids(groupRun(messages, "m2", b.id))).toEqual([b.id])
  })

  test("a user message, a steer, a synthetic notice or a compaction between calls splits them", () => {
    const between: Message[] = [
      { type: "user", id: "x", text: "also read the notes", time: { created: 0 } },
      { type: "synthetic", id: "x", text: "Shell finished", metadata: { source: "shell" }, time: { created: 0 } },
      { type: "synthetic", id: "x", text: "Notice", metadata: { source: "subagent", state: "completed" }, time: { created: 0 } },
      { type: "compaction", id: "x", status: "completed", reason: "auto", summary: "", time: { created: 0 } },
    ]
    for (const message of between) {
      const [a, b] = [call("read", { path: "a" }), call("read", { path: "b" })]
      const messages = [step("m1", [a]), message, step("m2", [b])]
      expect(ids(groupRun(messages, "m1", a.id))).toEqual([a.id])
      expect(ids(groupRun(messages, "m2", b.id))).toEqual([b.id])
    }
  })

  test("a step's parallel calls share one group; the next step starts its own, with nothing drawn between", () => {
    const [a, b, c] = [call("read", { path: "a" }), call("bash", { command: "ls" }), call("bash", { command: "pwd" })]
    const messages = [step("m1", [a, b]), step("m2", [{ type: "reasoning", text: "Now the listing." }, c])]
    expect(ids(groupRun(messages, "m1", b.id))).toEqual([a.id, b.id])
    expect(words(groupRun(messages, "m1", a.id))).toBe("Read 1 file · ran 1 command")
    expect(ids(groupRun(messages, "m2", c.id))).toEqual([c.id])
  })

  test("each kernel cell, one per step, is a group of its own, the running one the newest", () => {
    const cell = (status: "completed" | "running", command: string) => {
      const operations = [{ tool: "shell", status, input: { command } }]
      return restated(call("kernel", { code: "await tools.shell({})" }), (input) =>
        status === "running" ? { status, input, metadata: { operations } } : { status, input, content: [], metadata: { operations } },
      )
    }
    const [first, second, live] = [cell("completed", "git status"), cell("completed", "bun test"), cell("running", "bun run gate")]
    const messages = [step("m1", [first]), step("m2", [second]), step("m3", [{ type: "reasoning", text: "Gate." }, live])]
    expect(groupRun(messages, "m1", first.id).map((item) => toolInput(item.part).command)).toEqual(["git status"])
    expect(groupRun(messages, "m2", second.id).map((item) => toolInput(item.part).command)).toEqual(["bun test"])
    const run = groupRun(messages, "m3", live.id)
    expect(rows(run).map((row) => `${verb(row)} ${subject(row)} [${row.outcome}]`)).toEqual(["Running bun run gate [running]"])
  })

  test("a running call after text is a group of its own: its row is the group's line, in the running tense", () => {
    const [a, long] = [call("bash", { command: "printf ok" }), call("bash", { command: "sleep 600" }, "running")]
    const messages = [step("m1", [a]), step("m2", [{ type: "text", text: "Running the long suite." }, long])]
    const run = groupRun(messages, "m2", long.id)
    expect(ids(run)).toEqual([long.id])
    const tree = rows(run)
    expect(tree.map((row) => `${verb(row)} ${subject(row)} [${row.outcome}]`)).toEqual(["Running sleep 600 [running]"])
    // One row is the group's line: no header above it and no connector before it.
    expect(branch(0, tree.length, true)).toEqual({ rail: false })
    // The earlier group keeps only its own call; the running one is not drawn under it.
    expect(ids(groupRun(messages, "m1", a.id))).toEqual([a.id])
  })
})

describe("the blank row between groups", () => {
  const assistant = (id: string, content: ReadonlyArray<Part>) => step(id, content)
  const [a, b, c] = [call("read", { path: "a" }), call("bash", { command: "ls" }), call("read", { path: "c" })]

  test("opens a group whose row above is another step's call", () => {
    const messages = [assistant("m1", [{ type: "text", text: "Looking." }, a]), assistant("m2", [b])]
    expect(followsGroup(messages, "m2", b.id)).toBe(true)
  })

  test("not after prose, a user message, or empty text that draws nothing", () => {
    expect(followsGroup([assistant("m1", [{ type: "text", text: "Looking." }, a])], "m1", a.id)).toBe(false)
    expect(followsGroup([user("u1", "go"), assistant("m2", [b])], "m2", b.id)).toBe(false)
    const messages = [assistant("m1", [a, { type: "text", text: "  " }]), assistant("m2", [{ type: "reasoning", text: "" }, b])]
    expect(followsGroup(messages, "m2", b.id)).toBe(true)
  })

  test("within a message, a run after another run's calls opens apart", () => {
    const messages = [assistant("m1", [a, { type: "text", text: "" }, c])]
    expect(followsGroup(messages, "m1", c.id)).toBe(true)
    expect(followsGroup(messages, "m1", a.id)).toBe(false)
  })
})

describe("subagent launches across steps", () => {
  const launchStep = (id: string, created: number, content: ReadonlyArray<Part>) =>
    step(id, content, { created, completed: created + 500 })
  const launch = (description: string) =>
    call("subagent", { agent: "general", description, prompt: "A long brief.", background: true })

  test("steps that only start agents, close in time, read as one group with a row per agent", () => {
    const [a, b, c] = [launch("fix-a"), launch("fix-b"), launch("fix-c")]
    const messages = [
      launchStep("m1", 0, [a]),
      launchStep("m2", 3_000, [{ type: "reasoning", text: "" }, b]),
      launchStep("m3", 6_000, [c]),
    ]
    for (const [id, part] of [["m1", a], ["m2", b], ["m3", c]] as const)
      expect(groupRun(messages, id, part.id).map((item) => item.part.id)).toEqual([a.id, b.id, c.id])
    const run = groupRun(messages, "m3", c.id)
    expect(words(run)).toBe("Started 3 agents")
    expect(rows(run).map((row) => `${verb(row)} ${subject(row)}`)).toEqual(["Started fix-a", "Started fix-b", "Started fix-c"])
  })

  test("a pause past the window, prose, shown reasoning or another call keeps launch steps apart", () => {
    const [a, b] = [launch("fix-a"), launch("fix-b")]
    const apart = (second: ReadonlyArray<Part>, at = 3_000) =>
      groupRun([launchStep("m1", 0, [a]), launchStep("m2", at, second)], "m1", a.id).map((item) => item.part.id)
    expect(apart([b], 500 + BURST_MS + 1)).toEqual([a.id])
    expect(apart([{ type: "text", text: "Now the CSV fix." }, b])).toEqual([a.id])
    expect(apart([{ type: "reasoning", text: "The CSV fix is separate." }, b])).toEqual([a.id])
    expect(apart([b, call("read", { path: "a.ts" })])).toEqual([a.id])
    expect(apart([b])).toEqual([a.id, b.id])
  })

  test("only launch steps join across steps: other calls, and a launch beside them, keep to their step", () => {
    const [a, b] = [call("read", { path: "a" }), call("read", { path: "b" })]
    expect(groupRun([launchStep("m1", 0, [a]), launchStep("m2", 1_000, [b])], "m2", b.id).map((item) => item.part.id)).toEqual([b.id])
    const started = launch("fix-a")
    const read = call("read", { path: "c" })
    expect(groupRun([launchStep("m1", 0, [started]), launchStep("m2", 1_000, [read])], "m2", read.id).map((item) => item.part.id)).toEqual([read.id])
    const foreground = call("subagent", { description: "review", prompt: "R" })
    const later = launch("fix-a")
    expect(groupRun([launchStep("m1", 0, [foreground]), launchStep("m2", 1_000, [later])], "m2", later.id)).toHaveLength(1)
  })
})

describe("completion notices", () => {
  const done = (id: string, created: number, description: string, metadata: Fields = {}): SyntheticMessage => ({
      type: "synthetic",
      id,
      text: "Notice",
      description,
      metadata: { source: "subagent", state: "completed", agent: "worker", childID: `ses_${id}`, ...metadata },
      time: { created },
    })
  const ids = (burst: ReadonlyArray<{ id: string }>) => burst.map((message) => message.id)

  test("finished workers next to each other, close in time, fold into the first notice", () => {
    const messages = [done("n1", 0, "fix-a"), done("n2", 2_000, "fix-b"), done("n3", 4_000, "fix-c")]
    expect(ids(noticeBurst(messages, "n1"))).toEqual(["n1", "n2", "n3"])
    expect(ids(noticeBurst(messages, "n3"))).toEqual(["n1", "n2", "n3"])
    const group = noticeGroup(messages, "n1")!
    expect(group.drawn).toBe(true)
    expect(noticeGroup(messages, "n2")!.drawn).toBe(false)
    expect(group.header.map((run) => run.text).join("")).toBe("3 agents finished")
    // A node per worker; a click opens the group's answers in place, not a worker's session.
    expect(group.nodes.map((node) => node.label)).toEqual(["fix-a", "fix-b", "fix-c"])
    expect(group.folds).toBe(true)
    expect(group.child).toBeUndefined()
  })

  test("a failure, a shell, a pause or a row between stands alone", () => {
    const failed = done("n2", 1_000, "fix-b", { state: "error" })
    expect(ids(noticeBurst([done("n1", 0, "fix-a"), failed], "n1"))).toEqual(["n1"])
    expect(noticeBurst([done("n1", 0, "fix-a"), failed], "n2")).toEqual([])
    const shell = done("n2", 1_000, "bun test", { source: "shell" })
    expect(ids(noticeBurst([done("n1", 0, "fix-a"), shell], "n1"))).toEqual(["n1"])
    expect(ids(noticeBurst([done("n1", 0, "fix-a"), done("n2", BURST_MS + 1, "fix-b")], "n2"))).toEqual(["n2"])
    const text = step("m1", [{ type: "text", text: "One down." }], { created: 500 })
    expect(ids(noticeBurst([done("n1", 0, "fix-a"), text, done("n2", 1_000, "fix-b")], "n2"))).toEqual(["n2"])
  })
})

describe("a notice as a tool-call group", () => {
  const notice = (id: string, text: string, metadata: Fields, description = "Fix money parsing"): SyntheticMessage => ({
    type: "synthetic",
    id,
    text,
    description,
    metadata,
    time: { created: 0 },
  })
  const envelope = (state: string, body: string) =>
    `<background-result kind="subagent" sessionID="ses_1" state="${state}" description="Fix money parsing">\n${body}\n</background-result>`
  const worker = (state: string, body: string, id = "n1") =>
    notice(id, envelope(state, body), { source: "subagent", state, agent: "worker", childID: `ses_${id}` })
  const header = (group: ReturnType<typeof noticeGroup>) => group!.header.map((run) => run.text).join("")
  const drawn = (lines: ReturnType<typeof noticeLines>) => lines.map((line) => `${line.lead} ${line.runs.map((run) => run.text).join("")}`)

  test("its answer is what the envelope holds", () => {
    expect(noticeResult(envelope("completed", "Fixed.\nAll green."))).toBe("Fixed.\nAll green.")
    expect(
      noticeResult(`The following shell command was executed by the user:\n<background-result kind="shell" id="s" state="completed" command="ls">\na\nb\n</background-result>`),
    ).toBe("a\nb")
    // A stored session keeps the notices of the fork before upstream e51247f626: a tag per kind.
    expect(noticeResult(`<subagent sessionID="ses_1" state="completed" description="Fix money parsing">\nFixed.\n</subagent>`)).toBe("Fixed.")
    expect(noticeResult(`The following shell command was executed by the user:\n<shell id="s" state="completed" command="ls">\na\nb\n</shell>`)).toBe("a\nb")
    expect(noticeResult("User shell command failed to start:\nls")).toBe("User shell command failed to start:\nls")
  })

  test("a digest of finished workers reads as their group: ● 3 agents finished, a node per worker", () => {
    const results = [
      { id: "msg_1", description: "Fix money parsing" },
      { id: "msg_2", description: "Fix CSV quoting" },
      { id: "msg_3", description: "Fix month padding" },
    ]
    const text = [
      '<background-digest results="3">',
      "3 background results arrived while you worked, oldest first:",
      "1. subagent msg_1: Fix money parsing (full text: #1 below)",
      "2. subagent msg_2: Fix CSV quoting (full text: #2 below)",
      "3. subagent msg_3: Fix month padding (full text: #3 below)",
      "</background-digest>",
      ...results.flatMap((each, index) => [
        `#${index + 1} subagent ${each.id}`,
        envelope("completed", `${each.description}: done.`),
      ]),
    ].join("\n")
    const made = notice("3 background results", text, {
      digest: results.map((each) => each.id),
      results: results.map((each) => ({ ...each, metadata: { source: "subagent", state: "completed" } })),
    })
    const group = noticeGroup([made], made.id)!
    expect(group.glyph).toEqual({ char: "●", tone: "muted" })
    expect(group.header).toEqual([{ text: "3 agents finished", tone: "muted" }])
    expect(group.folds).toBe(true)
    expect(group.nodes.map((node) => node.label)).toEqual(["Fix money parsing", "Fix CSV quoting", "Fix month padding"])
    expect(noticeLines(group, "details")).toEqual([])
    expect(drawn(noticeLines(group, "details", true))).toEqual([
      "├ Fix money parsing · Fix money parsing: done.",
      "├ Fix CSV quoting · Fix CSV quoting: done.",
      "└ Fix month padding · Fix month padding: done.",
    ])
  })

  test("a finished worker reads as a group: a muted ● header naming it and its task, its answer the tree", () => {
    const group = noticeGroup([worker("completed", "Fixed money parsing.\nAll green.")], "n1")!
    expect(group.glyph).toEqual({ char: "●", tone: "muted" })
    expect(header(group)).toBe("Worker finished · Fix money parsing")
    expect(group.header.map((run) => run.tone)).toEqual(["muted", "muted", "muted"])
    // Below All it is its header alone; All hangs the answer under it.
    expect(group.folds).toBe(true)
    expect(noticeLines(group, "details")).toEqual([])
    expect(drawn(noticeLines(group, "all"))).toEqual(["└ Fixed money parsing.", "  All green."])
    // A click opens its answer in place: it opens no session.
    expect(group.child).toBeUndefined()
  })

  test("a click opens a finished worker's whole answer below All; All shows it whole, clicked or not", () => {
    const body = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n")
    const group = noticeGroup([worker("completed", body)], "n1")!
    const whole = ["└ line 1", ...Array.from({ length: 8 }, (_, index) => `  line ${index + 2}`)]
    expect(drawn(noticeLines(group, "details", true))).toEqual(whole)
    expect(drawn(noticeLines(group, "all"))).toEqual(whole)
    // Ctrl+O to All shows every body (spec goal 2): a notice clicked open, or clicked shut, is no exception.
    expect(drawn(noticeLines(group, "all", true))).toEqual(whole)
    // A burst opens every worker's whole answer.
    const burst = noticeGroup([worker("completed", "A done.\nmore", "n1"), worker("completed", "B done.", "n2")], "n1")!
    expect(drawn(noticeLines(burst, "details", true))).toEqual(["├ Fix money parsing · A done.", "│ more", "└ Fix money parsing · B done."])
  })

  test("property: over every sequence of up to 8 clicks and Ctrl+Os, a finished notice is whole at All, and below All whole iff its clicks are odd", () => {
    const group = noticeGroup([worker("completed", "line 1\nline 2\nline 3")], "n1")!
    const whole = ["└ line 1", "  line 2", "  line 3"]
    type Event = "click" | "ctrl+o"
    // Every sequence of length 0 to 8: each length's, extended by one event, makes the next's.
    const all: Event[][] = [[]]
    let last: Event[][] = [[]]
    for (let length = 1; length <= 8; length++) {
      last = last.flatMap((rest): Event[][] => [[...rest, "click"], [...rest, "ctrl+o"]])
      all.push(...last)
    }
    let checked = 0
    for (const events of all) {
      {
        // The TUI's state: the level (collapsed at start; Ctrl+O cycles it) and this notice's own open flag.
        let level: Level = "collapsed"
        let opened = false
        for (const event of events) {
          if (event === "click") opened = !opened
          else level = nextLevel(level)
        }
        // The reference model, from counts alone: All only at the third level.
        const presses = events.filter((event) => event === "ctrl+o").length
        const clicks = events.length - presses
        const shown = presses % 3 === 2 || clicks % 2 === 1
        const lines = noticeLines(group, detailOf(level), opened)
        if (shown) expect(drawn(lines)).toEqual(whole)
        else expect(lines).toEqual([])
        checked++
      }
    }
    expect(checked).toBe(511)
  })

  test("a failure, a cancel and a shell keep their tree below All, and a click on a failure opens its session", () => {
    const failed = noticeGroup([worker("error", "Subagent failed\nwhy")], "n1")!
    expect(failed.folds).toBe(false)
    expect(failed.child).toBe("ses_n1")
    expect(drawn(noticeLines(failed, "details"))).toEqual(["└ Subagent failed", "  why"])
    // The click flag is a finished worker's alone.
    expect(drawn(noticeLines(failed, "details", true))).toEqual(["└ Subagent failed", "  why"])
    const cancelled = noticeGroup([worker("cancelled", "Subagent cancelled")], "n1")!
    expect(cancelled.folds).toBe(false)
    expect(drawn(noticeLines(cancelled, "details"))).toEqual(["└ Subagent cancelled"])
    const shell = noticeGroup([notice("s1", "<background-result kind=\"shell\" id=\"s\" state=\"completed\" command=\"ls\">\na\nb\n</background-result>", { source: "shell", state: "completed" }, "ls")], "s1")!
    expect(shell.folds).toBe(false)
    expect(drawn(noticeLines(shell, "details"))).toEqual(["└ a", "  b"])
  })

  test("a failure and a cancel say so in their tone, the glyph too, and keep their reason", () => {
    const failed = noticeGroup([worker("error", "Subagent failed")], "n1")!
    expect(failed.glyph).toEqual({ char: "✗", tone: "error" })
    expect(header(failed)).toBe("Worker failed · Fix money parsing")
    expect(failed.header[1]).toEqual({ text: "failed", tone: "error" })
    expect(drawn(noticeLines(failed, "details"))).toEqual(["└ Subagent failed"])
    const cancelled = noticeGroup([worker("cancelled", "Subagent cancelled")], "n1")!
    expect(cancelled.glyph).toEqual({ char: "●", tone: "warning" })
    expect(cancelled.header[1]).toEqual({ text: "cancelled", tone: "warning" })
    const shell = noticeGroup([notice("s1", "<background-result kind=\"shell\" id=\"s\" state=\"error\" command=\"bun test\">\n1 fail\n</background-result>", { source: "shell", state: "error" }, "bun test")], "s1")!
    expect(header(shell)).toBe("Shell failed · bun test")
  })

  test("below All a shell's long answer shows its head and counts the rest; All shows it whole", () => {
    const body = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n")
    const shell = `<background-result kind="shell" id="s" state="completed" command="seq 9">\n${body}\n</background-result>`
    const group = noticeGroup([notice("s1", shell, { source: "shell", state: "completed" }, "seq 9")], "s1")!
    expect(drawn(noticeLines(group, "details"))).toEqual([
      "└ line 1",
      "  line 2",
      "  line 3",
      "  line 4",
      "  line 5",
      "  … +4 lines (ctrl+o)",
    ])
    expect(noticeLines(group, "details").at(-1)!.runs[0]!.tone).toBe("faint")
    expect(noticeLines(group, "all")).toHaveLength(9)
  })

  test("a burst is its header alone below All; at All a node per worker: its task, then its answer, faint, beside the rail", () => {
    const messages = [worker("completed", "A done.\nmore", "n1"), worker("completed", "B done.", "n2")]
    const group = noticeGroup(messages, "n1")!
    expect(noticeLines(group, "details")).toEqual([])
    expect(noticeLines(group, "all")[0]!.runs.map((run) => run.tone)).toEqual(["muted", "faint"])
    expect(drawn(noticeLines(group, "all"))).toEqual(["├ Fix money parsing · A done.", "│ more", "└ Fix money parsing · B done."])
  })

  test("a notice right under another notice's group opens a blank row; one under anything else does not", () => {
    const shell = notice("s1", "<background-result kind=\"shell\" id=\"s\" state=\"completed\" command=\"ls\">\nok\n</background-result>", { source: "shell", state: "completed" }, "ls")
    expect(noticeApart([shell, worker("completed", "ok")], "n1")).toBe(true)
    expect(noticeApart([step("m1", [{ type: "text", text: "Waiting." }]), worker("completed", "ok")], "n1")).toBe(false)
    // A folded notice's group is drawn by the burst's first, which looks above the burst.
    expect(noticeApart([worker("completed", "a", "n1"), worker("completed", "b", "n2")], "n2")).toBe(false)
  })
})

describe("a shell's stop notice joins the call group above it", () => {
  const shellDone = (id: string, state: string, body = "built in 2s", command = "bun run build"): SyntheticMessage => ({
    type: "synthetic",
    id,
    text: `<background-result kind="shell" id="s" state="${state}" command="${command}">\n${body}\n</background-result>`,
    description: command,
    metadata: { source: "shell", state },
    time: { created: 0 },
  })
  const workerDone = (id: string): SyntheticMessage => ({
    type: "synthetic",
    id,
    text: "Fixed.",
    description: "Fix money parsing",
    metadata: { source: "subagent", state: "completed", agent: "worker", childID: `ses_${id}` },
    time: { created: 0 },
  })
  const text = (runs: ReadonlyArray<{ readonly text: string }>) => runs.map((run) => run.text).join("")
  const drawn = (lines: ReturnType<typeof joinedLines>) => lines.map((line) => `${line.lead} ${text(line.runs)}`)
  /** A step that ran two commands, the notices after it, then a step of one more call. */
  const turn = (...notices: SyntheticMessage[]) => {
    const [a, b, c] = [call("bash", { command: "bun test" }), call("bash", { command: "bun lint" }), call("todowrite", { todos: [] })]
    return { a, c, messages: [user("u1", "Build it."), step("m1", [a, b]), ...notices, step("m2", [c])] }
  }
  const header = (messages: ReadonlyArray<Message>, key: string) => {
    const tally = shellTally(joinedNotices(messages, "m1", key))
    return groupHeader(groupEntries(messages, "m1", key), Number.POSITIVE_INFINITY, tally)
  }

  test("a finished shell draws no row of its own: it is one piece of the group's header, and several fold to a count", () => {
    const { a, c, messages } = turn(shellDone("s1", "completed"))
    expect(noticeHost(messages, "s1")).toBe(a.id)
    expect(joinedNotices(messages, "m1", a.id).map((notice) => notice.id)).toEqual(["s1"])
    expect(text(header(messages, a.id))).toBe("Ran 2 commands · 1 shell finished")
    const two = turn(shellDone("s1", "completed"), shellDone("s2", "completed"))
    expect(noticeHost(two.messages, "s2")).toBe(two.a.id)
    expect(text(header(two.messages, two.a.id))).toBe("Ran 2 commands · 2 shells finished")
    // The next step's group is not the one the shells ended under.
    expect(joinedNotices(messages, "m2", c.id)).toEqual([])
    // A group of one row heads itself once a shell joins it: two nodes.
    const one = groupEntries(messages, "m1", a.id).slice(0, 1).map((entry) => entry.call)
    expect(alone(one, [{ type: "row", row: rows(one)[0]! }], 1)).toBe(false)
  })

  test("opened, the shell is a node under the group: its header behind the connector, its answer beside the rail", () => {
    const { messages } = turn(shellDone("s1", "completed"), shellDone("s2", "completed", "done"))
    expect(drawn(joinedLines(messages, "s1", false, "details"))).toEqual(["├ Shell finished · bun run build", "│ built in 2s"])
    expect(drawn(joinedLines(messages, "s2", true, "details"))).toEqual(["└ Shell finished · bun run build", "  done"])
    // Below All the answer's head shows and the rest is counted; All shows it whole.
    const long = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n")
    const tall = turn(shellDone("s1", "completed", long)).messages
    expect(drawn(joinedLines(tall, "s1", true, "details")).slice(-2)).toEqual(["  line 5", "  … +4 lines (ctrl+o)"])
    expect(joinedLines(tall, "s1", true, "all")).toHaveLength(10)
  })

  test("a failed or cancelled shell folds the same way, in the header's failure grammar", () => {
    const { a, messages } = turn(shellDone("s1", "error", "1 error"))
    expect(noticeHost(messages, "s1")).toBe(a.id)
    const runs = header(messages, a.id)
    expect(text(runs)).toBe("Ran 2 commands · 1 shell failed")
    expect(runs.at(-1)).toEqual({ text: "1 shell failed", tone: "error" })
    const tally = shellTally(joinedNotices(messages, "m1", a.id))
    expect(groupLead(groupEntries(messages, "m1", a.id).map((entry) => entry.call), 0, tally)).toEqual({ char: "✗", tone: "error" })
    expect(joinedLines(messages, "s1", true, "details")[0]!.runs[1]).toEqual({ text: "failed", tone: "error" })
    const cancelled = turn(shellDone("s1", "cancelled"))
    expect(header(cancelled.messages, cancelled.a.id).at(-1)).toEqual({ text: "1 shell cancelled", tone: "warning" })
    // With no group just above (the first thing in a turn, or under answer text), a shell keeps its own row, finished or failed.
    expect(noticeHost([user("u1", "Build it."), shellDone("s1", "error")], "s1")).toBeUndefined()
    expect(noticeHost([user("u1", "Build it."), shellDone("s1", "completed")], "s1")).toBeUndefined()
    expect(noticeHost([step("m1", [call("bash", { command: "ls" }), { type: "text", text: "Building." }]), shellDone("s1", "completed")], "s1")).toBeUndefined()
  })

  test("a worker's notice is unchanged: it joins no group and the group's header does not count it", () => {
    const { a, messages } = turn(workerDone("n1"))
    expect(noticeHost(messages, "n1")).toBeUndefined()
    expect(joinedNotices(messages, "m1", a.id)).toEqual([])
    expect(text(header(messages, a.id))).toBe("Ran 2 commands")
    expect(noticeGroup(messages, "n1")!.header.map((run) => run.text).join("")).toBe("Worker finished · Fix money parsing")
    // A shell under a worker's notice has no group just above it.
    const mixed = turn(workerDone("n1"), shellDone("s1", "completed")).messages
    expect(noticeHost(mixed, "s1")).toBeUndefined()
  })
})

describe("thoughts between the calls they came between", () => {
  const thought = (text: string, completed?: number): Part => ({
    type: "reasoning",
    text,
    time: { created: 0, ...(completed === undefined ? {} : { completed }) },
  })
  const FIRST = "The exit code maps through exitOf; 126 and 127 are the shell's own, so they stay as they are."
  const SECOND = "So a code above 125 must not pass."
  const THIRD = "The test for the guard path is missing: add it before the change, then run the suite once more."
  /** What each part of step `m1` draws, in order: a group by its first call (the calls it holds), or a thought's block. */
  const layout = (messages: ReadonlyArray<Message>, detail: Detail, width: number) => {
    const message = messages.find((item) => item.id === "m1")
    if (message?.type !== "assistant") return []
    return message.content.flatMap((part, index): string[] => {
      const key = partKey(message.content, index)
      const draws = partDraws(messages, "m1", key)
      if (draws === "thought" && part.type === "reasoning") return [thoughtBlock(part.text, detail, width).join("\n")]
      if (draws !== "group") return []
      const entries = groupEntries(messages, "m1", key)
      return entryKey(entries[0]!) === key ? [`calls ${entries.map(entryKey).join(" ")}`] : []
    })
  }

  test("three thoughts between four calls stand where they came, each its own block that ends the run of calls before it", () => {
    const [a, b, c, d] = [call("read", { path: "a.ts" }), call("read", { path: "b.ts" }), call("bash", { command: "bun test" }), call("bash", { command: "bun lint" })]
    const messages = [step("m1", [a, thought(FIRST, 1), b, thought(SECOND, 1), c, thought(THIRD, 1), d], { created: 0, completed: 2 })]
    // The default level: each thought cut at two lines, an ellipsis where it was cut; one that fits is whole.
    expect(layout(messages, "details", 40)).toEqual([
      `calls ${a.id}`,
      "∴ The exit code maps through exitOf; 126\n  and 127 are the shell's own, so they…",
      `calls ${b.id}`,
      `∴ ${SECOND}`,
      `calls ${c.id}`,
      "∴ The test for the guard path is\n  missing: add it before the change,…",
      `calls ${d.id}`,
    ])
    // All shows each whole.
    expect(layout(messages, "all", 40)).toEqual([
      `calls ${a.id}`,
      "∴ The exit code maps through exitOf; 126\n  and 127 are the shell's own, so they\n  stay as they are.",
      `calls ${b.id}`,
      `∴ ${SECOND}`,
      `calls ${c.id}`,
      "∴ The test for the guard path is\n  missing: add it before the change,\n  then run the suite once more.",
      `calls ${d.id}`,
    ])
  })

  test("calls with no thought between them stay one run; answer text ends it too", () => {
    const [a, b, c] = [call("read", { path: "a" }), call("read", { path: "b" }), call("read", { path: "c" })]
    const messages = [step("m1", [a, b, { type: "text", text: "Now c." }, c], { created: 0, completed: 2 })]
    expect(groupEntries(messages, "m1", b.id).map(entryKey)).toEqual([a.id, b.id])
    expect(groupEntries(messages, "m1", c.id).map(entryKey)).toEqual([c.id])
  })

  test("a redacted or empty thought draws nothing and does not split the run", () => {
    const [a, b] = [call("read", { path: "a" }), call("read", { path: "b" })]
    const messages = [step("m1", [a, thought("[REDACTED]", 1), thought("  ", 1), b], { created: 0, completed: 2 })]
    expect(partDraws(messages, "m1", "reasoning:0")).toBe("none")
    expect(groupEntries(messages, "m1", a.id).map(entryKey)).toEqual([a.id, b.id])
  })

  test("a thought's markdown emphasis is dropped and its paragraphs are its lines", () => {
    expect(thoughtBlock("\n\n**Weighing it**\n\nThe loop exits early.", "all", 80)).toEqual(["∴ Weighing it", "  The loop exits early."])
    expect(thoughtBlock("**Weighing it**\n\nThe loop exits early.\nThen the guard.", "details", 80)).toEqual(["∴ Weighing it", "  The loop exits early.…"])
  })

  test("a thought right after calls opens with a blank row, and the group right after a thought with none", () => {
    const [a, b] = [call("read", { path: "a" }), call("read", { path: "b" })]
    const messages = [step("m1", [b, thought("Next.", 1), a])]
    expect(followsGroup(messages, "m1", "reasoning:0")).toBe(true)
    expect(followsGroup(messages, "m1", a.id)).toBe(false)
    expect(followsGroup([step("m0", [b]), step("m1", [a])], "m1", a.id)).toBe(true)
  })
})

describe("a latched subagent call", () => {
  const latchedCall = () =>
    call("subagent", { agent: "worker", description: "Fix money parsing", prompt: "Brief." }, "completed", { sessionID: "ses_c", status: "latched" })

  test("reads as latched, not ran, and hangs no reply", () => {
    const part = latchedCall()
    const run: Call[] = [{ tool: "subagent", part }]
    expect(headerRuns(run).map((item) => item.text).join("")).toBe("Latched 1 agent")
    expect(rows(run).map((row) => `${verb(row)} ${subject(row)}`)).toEqual(["Latched Fix money parsing"])
    expect(callBody(run[0]!).reply).toBe(false)
  })

  test("the host's held answer for an agy start reads the same: latched, not ran, no reply", () => {
    const part = call("subagent", { agent: "agy", description: "Fix money parsing", prompt: "Brief." }, "completed", { sessionID: "ses_c", status: "held" })
    const run: Call[] = [{ tool: "subagent", part }]
    expect(headerRuns(run).map((item) => item.text).join("")).toBe("Latched 1 agent")
    expect(callBody(run[0]!).reply).toBe(false)
  })

  test("joins the launches next to it, as a background start does", () => {
    const launch = call("subagent", { agent: "general", description: "fix-a", prompt: "A.", background: true })
    const part = latchedCall()
    const messages = [step("m1", [launch], { created: 0, completed: 500 }), step("m2", [part], { created: 1_000, completed: 1_500 })]
    expect(groupRun(messages, "m2", part.id).map((item) => item.part.id)).toEqual([launch.id, part.id])
    expect(headerRuns(groupRun(messages, "m2", part.id)).map((item) => item.text).join("")).toBe("Started 1 agent · latched 1 agent")
  })
})
