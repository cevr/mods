// Law (wait-without-polling r2): a second look marks its result `turnEnds: true`, the one value the host ends a turn on
// (the fork's session/runner/step.ts `TURN_ENDS`), and puts its answer where the model reads it, the result's text.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Effect, FileSystem, Option, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { FILE_WAIT_MARK, fileWaitOf, LOOK_POLL_REFUSED, LOOP_REFUSED, makeLooks, POLL_ENDS, POLL_REFUSED, TURN_ENDS, TURN_ENDS_KEY } from "../second-look.ts"
import { judge, screen } from "./second-look.ts"

/** A finished check of sh_1 that shows nothing new while it runs, as the shell tool answers it. */
const check = (): Extract<ToolHooks["execute.after"], { readonly status: "completed" }> => ({
  tool: "shell",
  codemode: false,
  sessionID: SessionID.make("ses_a"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_a"),
  id: Tool.CallID.make("call_a"),
  input: { action: "check", id: "sh_1" },
  status: "completed",
  result: { output: { id: "sh_1", state: "running", runtimeMs: 1, next: 0, truncated: false, output: "" }, content: [{ type: "text", text: "sh_1 running" }], metadata: { exitCode: 0 } },
})

describe("the second look's result", () => {
  test("a first look is left as the tool answered it; a second is marked turnEnds: true, its answer in the text", () => {
    const looks = makeLooks()
    const first = check()
    judge(looks, first, 0)
    expect(first.result.metadata).toEqual({ exitCode: 0 })
    const second = check()
    judge(looks, second, 5_000)
    expect(second.result.metadata).toEqual({ exitCode: 0, [TURN_ENDS_KEY]: true })
    expect(second.result.content).toEqual([{ type: "text", text: expect.stringContaining(TURN_ENDS) }])
  })

  test("a foreground sleep-then-look run repeated in a turn reaches the poll rule and is marked turnEnds: true", () => {
    const looks = makeLooks()
    const sleepTail = (): ReturnType<typeof check> => ({
      ...check(),
      input: { command: "sleep 30; tail -20 build.log" },
      result: { output: { id: "sh_2", state: "exited", runtimeMs: 30_000, next: 9, truncated: false, output: "building\n" }, content: [{ type: "text", text: "sh_2 exited 0" }], metadata: { exitCode: 0 } },
    })
    const first = sleepTail()
    judge(looks, first, 30_000)
    expect(first.result.metadata).toEqual({ exitCode: 0 })
    const second = sleepTail()
    judge(looks, second, 61_000)
    expect(second.result.metadata).toEqual({ exitCode: 0, [TURN_ENDS_KEY]: true })
    expect(second.result.content).toEqual([{ type: "text", text: expect.stringContaining(POLL_ENDS) }])
  })

  test("a bare sleep and the next call's look, repeated in a turn, is marked turnEnds: true on the look", () => {
    const looks = makeLooks()
    const call = (command: string): ReturnType<typeof check> => ({
      ...check(),
      input: { command },
      result: { output: { id: "sh_3", state: "exited", runtimeMs: 1, next: 0, truncated: false, output: "" }, content: [{ type: "text", text: "sh_3 exited 0" }], metadata: { exitCode: 0 } },
    })
    const marks = [call("sleep 150"), call("wc -l out.log"), call("sleep 150"), call("wc -l out.log")].map((each, index) => {
      judge(looks, each, (index + 1) * 150_000)
      return each.result.metadata?.[TURN_ENDS_KEY] === true
    })
    expect(marks).toEqual([false, false, false, true])
  })
})

describe("the second look before a shell call runs (law: waits without sleep polls)", () => {
  const before = (input: Schema.Json, tool = "shell"): ToolHooks["execute.before"] => ({
    tool,
    codemode: false,
    sessionID: SessionID.make("ses_a"),
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.make("msg_a"),
    id: Tool.CallID.make("call_b"),
    input,
  })

  test("a foreground wait-until loop is refused before it runs; the same loop in the background, and another tool, pass", () => {
    const looks = makeLooks()
    const loop = "while ! grep -q '^EXIT' run.log; do sleep 20; done; tail -3 run.log"
    expect(Option.getOrUndefined(screen(looks, before({ command: loop }), 0))).toStartWith(LOOP_REFUSED)
    expect(Option.isNone(screen(looks, before({ command: loop, background: true }), 0))).toBe(true)
    expect(Option.isNone(screen(looks, before({ command: loop }, "read"), 0))).toBe(true)
  })

  test("a repeat sleep-then-look is refused before it sleeps, after the first ran to its end", () => {
    const looks = makeLooks()
    const sleepTail = { command: "sleep 8; tail -5 gate.log" }
    expect(Option.isNone(screen(looks, before(sleepTail), 0))).toBe(true)
    judge(looks, { ...check(), input: sleepTail }, 8_000)
    expect(Option.getOrUndefined(screen(looks, before(sleepTail), 9_000))).toStartWith(POLL_REFUSED)
  })

  test("a sleep of 10 s or more and then a look, wrapped in bash -c, is refused at its first use", () => {
    const sleepTail = { command: "bash -c 'sleep 240; tail -5 gate.log'" }
    expect(Option.getOrUndefined(screen(makeLooks(), before(sleepTail), 0))).toStartWith(LOOK_POLL_REFUSED)
  })
})

describe("a file wait's monitor command, run by /bin/sh", () => {
  const loops = [
    "until [ -f run.done ]; do sleep 7; done",
    "until [[ -f run.done && -s run.done ]]; do sleep 7; done",
    "until [ -f run.done ] && [ -s run.done ]; do sleep 7; done; cat run.done",
    "while [ ! -f run.done ]; do sleep 7; done",
    "while ! ls run.done 2>/dev/null; do sleep 7; done",
    "while [ ! -f run.done ] || ! test -s run.done; do sleep 7; done",
    'until [ -n "$(ls run.done 2>/dev/null)" ]; do sleep 7; done',
    "while true; do stat run.done >/dev/null 2>&1 && break; sleep 7; done",
    "while true; do [ ! -f run.done ] || break; sleep 7; done",
    "while :; do if [ -e run.done ]; then echo there; exit 0; fi; sleep 7; done",
    "until [ -f never.done ]; do [ -f run.done ] && break; sleep 7; done",
    "F=run.done; (until test -s $F; do sleep 7; done)",
    "timeout 600 env F=run.done bash -c 'until test -s $F; do sleep 7; done'",
  ]
  it.effect("prints its mark once the file is there, and not before", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dir = yield* files.makeTempDirectoryScoped({ prefix: "file wait's-" })
      const commands = loops.map((loop) => Option.getOrThrow(fileWaitOf({ command: loop, workdir: dir })).command)
      const marks = Effect.forEach(commands, (command) =>
        Effect.map(spawner.string(ChildProcess.make("/bin/sh", ["-c", command], { stdin: "ignore", stderr: "ignore", forceKillAfter: "5 seconds" })), (out) => out.split("\n").includes(FILE_WAIT_MARK)),
      )
      expect(yield* marks).toEqual(loops.map(() => false))
      yield* files.writeFileString(`${dir}/run.done`, "x")
      expect(yield* marks).toEqual(loops.map(() => true))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
