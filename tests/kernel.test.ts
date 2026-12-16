// @reads all
// @reads-reason dynamically loaded module at tests/kernel/run.ts: const importNativeModule = (file: string): Promise<object> => import(file)
// accept: deep (33.8 s alone on a quiet host: 1-minute load 7.1–9.0 on 12 cores; it boots real OpenCode and drives its scenario through events that take that long)
// The kernel in real OpenCode (the fork, through its SDK) on the scripted
// model: two kernel calls in one session share a binding, the first reads a
// file through `tools.read`, `denyExecute` keeps code mode's `execute` from
// the model, an image a cell attaches reaches the next request, and with the
// memory mod loaded its tools are offered beside the kernel and called directly, and a cell's
// shell handle keeps a command's output through a wait, and a cell's subagent
// handle stops a real child mid-turn (its parent hears it cancelled once) and
// is refused a session that is no descendant, and a child a cell started, once
// finished, reaches its parent as its next message, which the parent answers. The kernel on its own is tested beside its code in mods/kernel.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { readScratchFileSync as readFileSync, scratchExistsSync as existsSync } from "./read-path.ts"
import { join, resolve } from "node:path"
import { Option, Schema } from "effect"
import type { Result, Spec } from "./kernel/run.ts"
import { envelopes } from "../mods/subagents/envelope.ts"
import { ATTACH_CELL, ATTACH_TASK, cells, CONTINUE_CELL, CONTINUE_TASK, CONTINUED, DONE, HELLO, KERNEL_TASK, MEMORY_TASK, QUEUED_PROMPT, REPORT_HEARD, REPORT_TASK, SELF, SHELL_TASK, STALL_TASK, STOP_TASK, SUBAGENT_TASK, WOKEN, isReport } from "./kernel/sim.ts"
import { ownedCheckoutBun } from "./owned.ts"
import { scratch as scratchDir } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerEvents, ledgerProject, ledgerSessions, ledgerStoreIn, projectRemote } from "./ledger.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/kernel.test.ts: the OpenCode runs skip. Set OPENCODE_DEV to the fork.")

const ROOT = resolve(import.meta.dir, "..")
const scratch = scratchDir("kernel-e2e-").path
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** One run of real OpenCode in a scratch home; see tests/kernel/run.ts. `check` reads its result before it is returned. */
const run = async (
  name: string,
  spec: Pick<Spec, "task" | "denyExecute" | "codeOnly" | "orchestrate" | "memory" | "images" | "engine" | "wake">,
  check: (result: Result & { base: string }) => void = () => {},
): Promise<Result & { base: string }> => {
  const base = join(scratch, name)
  const home = join(base, "home")
  mkdirSync(home, { recursive: true })
  // The run's work dir is a checkout of project "kernel-law", registered on its scratch store: the ledger keeps its sessions there.
  if (spec.orchestrate) {
    const unregistered = ledgerProject(ledgerStoreIn(base), "kernel-law")
    expect(Option.getOrElse(unregistered, () => "")).toBe("")
    checkoutAt(join(base, "work"), projectRemote("kernel-law"))
  }
  const file = join(base, "spec.json")
  writeFileSync(file, JSON.stringify({ ...spec, base, fork: resolve(fork!), plugin: join(ROOT, "cmd/kernel"), ledgerBinary: LEDGER_BINARY } satisfies Spec))
  const child = ownedCheckoutBun("tests/kernel/run.ts", {
    scratchArgs: [file],
    scratch: {
      HOME: home,
      TMPDIR: base,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CACHE_HOME: join(home, ".cache"),
    },
    external: {},
    values: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
  })
  const timer = setTimeout(() => child.kill(), 120_000)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited
  clearTimeout(timer)
  const result = join(base, "result.json")
  if (child.exitCode !== 0 || !existsSync(result))
    throw new Error(`the ${name} run failed (exit ${child.exitCode}):\n${stdout}\n${stderr}`)
  const ran = { ...(JSON.parse(readFileSync(result, "utf8")) as Result), base }
  check(ran)
  return ran
}

interface ToolPart {
  readonly type: "tool"
  readonly name: string
  readonly state: {
    readonly status: string
    readonly input: { readonly code?: string }
    readonly content?: ReadonlyArray<{ readonly text?: string }>
    readonly metadata?: { readonly operations?: ReadonlyArray<{ readonly tool: string; readonly status: string; readonly input: Record<string, unknown> }> }
  }
}
const toolParts = (messages: unknown): ToolPart[] =>
  (messages as Array<{ type: string; content?: Array<{ type: string }> }>)
    .filter((message) => message.type === "assistant")
    .flatMap((message) => message.content ?? [])
    .filter((part): part is ToolPart => part.type === "tool")


/** A message of the session's context that carries text, as a subagent's notice is one. */
const Notice = Schema.Struct({ type: Schema.Literal("synthetic"), text: Schema.String })
/** An assistant message's text parts. */
const AssistantText = Schema.Struct({ type: Schema.Literal("assistant"), content: Schema.Array(Schema.Unknown) })
const TextPart = Schema.Struct({ text: Schema.String })
const noticesOf = (result: Result) => Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(result.messages).filter(Schema.is(Notice)).map((notice) => notice.text)

/**
 * The stop run: the cell saw its child (mid-turn, its background shell running, a prompt queued behind it) running
 * a few seconds in, stopped once and then unchanged, still stopped after the time its shell would have ended, the
 * shell's file never written, and a stop of its own session refused. The parent heard one cancelled notice and none
 * of a finish; the child asked the model only for its shell and its stalled turn, never with the queued prompt, which
 * no longer waits in its inbox.
 */
const stoppedChild = (result: Result) => {
  const [cell] = toolParts(result.messages)
  expect(cell?.state.status).toBe("completed")
  expect((cell?.state.content ?? []).map((part) => part.text ?? "").join("")).toMatch(
    // Its handles are live: a restart gives them back dead, and the answer says so first (286da2d6).
    /^\[not kept across restarts: h \(live\), late \(live\)\]\nread: running\nstopped: stopped, stopped\nagain: stopped, it was not running \(stopped\)\nlater: stopped\nlate file: none\nother: .*ses_\w+ is not a subagent of this session: a session reaches only its own subagents\.$/,
  )
  const notices = noticesOf(result).flatMap((text) => envelopes(text)).filter((each) => each.kind === "subagent")
  expect(notices).toHaveLength(1)
  expect(notices[0]!.attributes.state).toBe("cancelled")
  // The child's model requests are its shell's call and its stalled turn: nothing ran it again after the stop.
  expect(result.seen.filter((request) => request.task.endsWith(STALL_TASK) && request.tools.length > 0)).toHaveLength(2)
  expect(result.seen.filter((request) => request.last.includes(QUEUED_PROMPT))).toEqual([])
  // The run queued a prompt behind the child's stalled turn; the stop dropped it, so no prompt waits in its inbox.
  expect(result.inbox).not.toContainEqual(expect.objectContaining({ type: "user" }))
}

describe.skipIf(!fork)("in real OpenCode, on the scripted model", () => {
  test(
    "psychoscript with the wakes: a cell leaves sleep-then-a-tool-call running, its turn ends at once, and the continuation's end wakes the session with its output",
    () =>
      run("continue", { task: CONTINUE_TASK, denyExecute: true, engine: "psychoscript", wake: { plugin: join(ROOT, "cmd/wake") } }, (result) => {
      const [cell] = toolParts(result.messages)
      expect(cell?.state.input.code).toBe(CONTINUE_CELL)
      const answer = (cell?.state.content ?? []).map((part) => part.text ?? "").join("")
      expect(answer).toContain("left running")
      expect(answer).toMatch(/continuation → cont_\w+/)
      // The turn ended (the model closed it) before the continuation's end reached the model: no cell held it.
      expect(result.endedFirst).toBe(true)
      const turns = result.seen.filter((request) => request.task === CONTINUE_TASK)
      expect(turns.map((request) => request.last.includes(CONTINUED))).toEqual([false, false, true])
      // The model answered the letter in a turn of its own.
      const said = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(result.messages)
        .filter(Schema.is(AssistantText))
        .flatMap((message) => message.content.filter(Schema.is(TextPart)).map((part) => part.text))
      expect(said).toContain(WOKEN)
    }),
    120_000,
  )

  test(
    "code only: the kernel is the one tool offered; two calls share a binding, the first reads a work-dir file through tools.read",
    async () => {
      const result = await run("kernel", { task: KERNEL_TASK, denyExecute: true })
      const calls = toolParts(result.messages)
      const file = join(result.base, "work/hello.txt")
      expect(calls.map((call) => ({ name: call.name, status: call.state.status, code: call.state.input.code }))).toEqual(
        cells(file).map((code) => ({ name: "kernel", status: "completed", code })),
      )
      const texts = calls.map((call) => (call.state.content ?? []).map((part) => part.text ?? "").join(""))
      // The first call printed what tools.read returned, then the value of note.length.
      expect(texts[0]).toContain(JSON.stringify(`${HELLO}\n`))
      expect(texts[0]!.endsWith("\n4")).toBe(true)
      // The second call read the binding the first one made.
      expect(texts[1]).toBe("kept!")
      // Each call keeps the tools its cell called, for the transcript: the read, and nothing for the second.
      expect(calls[0]!.state.metadata?.operations?.map(({ tool, status, input }) => ({ tool, status, input }))).toEqual([
        { tool: "read", status: "completed", input: { path: file } },
      ])
      expect(calls[1]!.state.metadata?.operations).toBeUndefined()
      // The model saw both results and finished.
      const turns = result.seen.filter((request) => request.task === KERNEL_TASK)
      expect(turns.map((request) => request.last).slice(1)).toEqual(texts)
      expect(JSON.stringify(result.messages)).toContain(DONE)
      // The kernel is the runtime: no other tool is offered, and its description lists them with their input.
      for (const request of turns) expect(request.tools).toEqual(["kernel"])
      expect(turns[0]!.kernel).toContain("- tools.read(input: { ")
      expect(turns[0]!.kernel).toContain("- tools.subagent(input: { ")
    },
    hangGuard("fork-turn"),
  )

  test(
    "a cell attaches a PNG; the next model request carries it as an image",
    async () => {
      const result = await run("attach", { task: ATTACH_TASK, denyExecute: true, images: true })
      const [cell] = toolParts(result.messages)
      expect({ code: cell?.state.input.code, status: cell?.state.status }).toEqual({ code: ATTACH_CELL, status: "completed" })
      expect((cell?.state.content ?? []).map((part) => part.text ?? "").join("")).toBe("attached 1 image: pixel.png")
      const [first, next] = result.seen.filter((request) => request.task === ATTACH_TASK)
      expect(first?.images).toBeUndefined()
      // The host's normalizer may re-encode the pixel, so the request carries a PNG data URI, not these bytes.
      expect(next?.images).toHaveLength(1)
      expect(next?.images?.[0]).toStartWith("data:image/png;base64,")
    },
    hangGuard("fork-turn"),
  )

  test(
    "a cell's shell handle shows a command's output: on the run, and on a wait that sees the end",
    async () => {
      const result = await run("shell", { task: SHELL_TASK, denyExecute: true })
      const [cell] = toolParts(result.messages)
      expect(cell?.state.status).toBe("completed")
      const text = (cell?.state.content ?? []).map((part) => part.text ?? "").join("")
      // The answer names first the live handles a restart gives back dead (286da2d6); then the cell's last value, the
      // JSON of what each handle's output was after each call.
      const [note = "", ...value] = text.split("\n")
      expect(note).toBe("[not kept across restarts: fg (live), bg (live), quick (live), both (live)]")
      const seen = JSON.parse(value.join("\n")) as Record<string, string>
      expect(seen).toEqual({
        // A foreground command ended within the call: its handle carries the output, and a wait or a refresh after
        // it, which see nothing new, keep it.
        fgRun: "fg-out\n",
        fgWait: "fg-out\n",
        fgRefresh: "fg-out\n",
        chained: "chained\n",
        // A background command: nothing yet at the start, all of it once a wait sees the end.
        bgRun: "",
        bgWait: "bg-out\n",
        quickWait: "quick\n",
        // A foreground command moved to the background at its limit: the output the run showed stays in front of
        // what the wait adds.
        bothRun: "first\n",
        bothWait: "first\nlast\n",
      })
    },
    hangGuard("fork-turn"),
  )

  test(
    "code only with the memory mod: the memory tools are offered beside the kernel, off its list, and a direct memory_save saves",
    async () => {
      const result = await run("memory", { task: MEMORY_TASK, denyExecute: true, memory: { plugin: join(ROOT, "cmd/memory") } })
      const turns = result.seen.filter((request) => request.task === MEMORY_TASK)
      expect(turns.length).toBe(2)
      // The same tools on every request of the session, so the cached prefix holds.
      for (const request of turns) expect([...request.tools].sort()).toEqual(["kernel", "memory_forget", "memory_save", "memory_search"])
      expect(turns[0]!.kernel).toContain("the kernel is your main tool")
      expect(turns[0]!.kernel).toContain("- tools.read(input: { ")
      expect(turns[0]!.kernel).not.toContain("tools.memory_")
      const [saved] = toolParts(result.messages)
      expect({ name: saved?.name, status: saved?.state.status }).toEqual({ name: "memory_save", status: "completed" })
      expect((saved?.state.content ?? []).map((part) => part.text ?? "").join("")).toBe("Saved #1 (global).")
      expect(JSON.stringify(result.messages)).toContain(DONE)
    },
    hangGuard("fork-turn"),
  )

  test(
    "without codeOnly the kernel sits beside the direct tools; denyExecute decides whether execute is offered",
    async () => {
      const denied = await run("direct", { task: "plain", denyExecute: true, codeOnly: false })
      const direct = denied.seen.find((item) => item.task === "plain")!
      expect(direct.tools).toContain("kernel")
      expect(direct.tools).toContain("read")
      expect(direct.tools).not.toContain("execute")
      const result = await run("execute", { task: "plain", denyExecute: false, codeOnly: false })
      const request = result.seen.find((item) => item.task === "plain")!
      expect(request.tools).toContain("kernel")
      expect(request.tools).toContain("execute")
    },
    hangGuard("fork-turn"),
  )

  test(
    "a cell's tools.subagent runs through the orchestrate hooks: refused in the Sabbath, started on a weekday",
    async () => {
      const result = await run("subagent", {
        task: SUBAGENT_TASK,
        denyExecute: true,
        orchestrate: { plugin: join(ROOT, "cmd/orchestrate"), now: "2026-10-30T23:00:00Z" },
      })
      const [cell] = toolParts(result.messages)
      const text = (cell!.state.content ?? []).map((part) => part.text ?? "").join("")
      expect(text).toMatch(/^refused: It is the Sabbath; agent work resumes at Oct 31, 2026, 6:\d{2}:\d{2} PM EDT/)
      expect(text).toContain("No agent starts now.")
      // The guard wrote the refused call to the host's ledger (its scratch store), as a denied event naming the tool.
      const denied = ledgerEvents(result.base).filter((event) => event.kind === "denied")
      expect(denied.map((event) => event.summary).join("\n")).toContain("tool=subagent")
      // On a weekday the same cell starts the worker, which the guard logs.
      const weekday = await run("subagent-weekday", {
        task: SUBAGENT_TASK,
        denyExecute: true,
        orchestrate: { plugin: join(ROOT, "cmd/orchestrate"), now: "2026-11-04T15:00:00Z" },
      })
      const [started] = toolParts(weekday.messages)
      expect((started!.state.content ?? []).map((part) => part.text ?? "").join("")).toBe("started")
      const calls = ledgerSessions(weekday.base).filter((session) => Option.isSome(session.parent))
      expect(calls.map((call) => Option.getOrUndefined(call.agent))).toEqual(["worker"])
      // The call ends as the worker starts (OpenCode runs every subagent in the background); the worker's run answers on the
      // scripted model before the parent's turn ends, and its end is the row's: ended, succeeded.
      expect(calls.map((call) => [Option.isSome(call.ended), Option.getOrUndefined(call.outcome)])).toEqual([[true, "succeeded"]])
    },
    hangGuard("fork-turn"),
  )

  test(
    "a cell's subagent handle stops a real child mid-turn: it reads stopped, the parent hears one cancelled notice and no completion, and a stop of a session that is no descendant (its own) is refused",
    () =>
      run("stop", { task: `${SELF}\n${STOP_TASK}`, denyExecute: true, orchestrate: { plugin: join(ROOT, "cmd/orchestrate"), now: "2026-11-04T15:00:00Z" } }, stoppedChild),
    hangGuard("fork-turn"),
  )

  test(
    "a subagent a cell started reaches its parent, once finished, as the parent's next message after its turn ended, and the parent answers it",
    () =>
      run("report", { task: REPORT_TASK, denyExecute: true, orchestrate: { plugin: join(ROOT, "cmd/orchestrate"), now: "2026-11-04T15:00:00Z" } }, (result) => {
        const [cell] = toolParts(result.messages)
        expect({ status: cell?.state.status, text: (cell?.state.content ?? []).map((part) => part.text ?? "").join("") }).toEqual({ status: "completed", text: "started" })
        // The model held the worker's answer until the parent's turn ended, then sent it.
        expect(result.waited).toBe(1)
        // The parent's context: its turn's closing line, then the child's completed report, then its answer to it.
        const said = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(result.messages).map((message) =>
          [
            ...Option.toArray(Schema.decodeUnknownOption(Notice)(message)).map((notice) => notice.text),
            ...Option.toArray(Schema.decodeUnknownOption(AssistantText)(message)).flatMap((assistant) =>
              assistant.content.flatMap((part) => Option.toArray(Schema.decodeUnknownOption(TextPart)(part)).map((text) => text.text)),
            ),
          ].join(""),
        )
        const closed = said.findIndex((text) => text.includes(DONE))
        const report = said.findIndex((text) => envelopes(text).some((each) => each.kind === "subagent" && each.attributes.state === "completed"))
        const answered = said.findIndex((text) => text.includes(REPORT_HEARD))
        expect({ closed: closed >= 0, report: report > closed, answered: answered > report }).toEqual({ closed: true, report: true, answered: true })
        // One request answered the report, and it was the report the parent read last.
        expect(result.seen.filter((request) => request.task === REPORT_TASK && isReport(request.last)).flatMap((request) => envelopes(request.last).filter((each) => each.kind === "subagent").map((each) => each.attributes.state))).toEqual([
          "completed",
        ])
      }),
    hangGuard("fork-turn"),
  )
})
