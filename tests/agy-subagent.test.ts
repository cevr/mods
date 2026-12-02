// accept: deep (about 6 s alone on a quiet host: it boots real OpenCode with the kernel, orchestrate and acp-agent plugins and drives scripted turns and two background results)
// agy as a subagent kind in real OpenCode (scenarios/agy-subagent.ts), with the
// fake agy (scenarios/fake-agy.ts): the parent's cell calls
// `tools.subagent({ agent: "agy" })`; the host's child session runs its turn on
// the acp-agent plugin, whose agy calls its cell in that child session; the
// reply is the fake's text; the parent's kernel holds none of the child's
// bindings, and a follow-up on the child reads them back; a stop of a child,
// idle or not, leaves no agy or bridge process. It needs
// OPENCODE_DEV, a fork that offers the external agent seam (ctx.agent.external).
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path } from "effect"
import { platformTest } from "../sim-tui/effect-test.ts"
import { hangGuard } from "./hang-guard.ts"
import { readFakeAgyLog } from "../scenarios/fake-agy-log.ts"
import { owned } from "./owned.ts"

const fork = Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV)

describe.skipIf(Option.isNone(fork))("agy as a subagent (OPENCODE_DEV, a fork with the seam)", () => {
  platformTest(
    "subagent agent agy runs in a child session: its reply is agy's text, and its cell ran in the child",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "agy-subagent-scenario-" })
      const child = owned(["bunx", "opencode-drive", "run", "scenarios/agy-subagent.ts"], {
        cwd: root,
        env: { ...import.meta.env, SCENARIO_OUT: out, ACP_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      })
      const code = yield* Effect.promise(() => child.exited)
      const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => `(no ${name})`))
      expect([code, yield* read("done.timeout.txt")]).toEqual([0, "(no done.timeout.txt)"])
      expect(yield* read("file.txt")).toBe("written by agy\n")
      // The dock's row of the child: its model cell is the one agy reported (gemini-4-neon-high, as "neon high"), never
      // the host's stand-in; before agy reports one the cell is blank.
      const dock = (yield* read("dock.txt")).split("\n").filter(Boolean)
      expect(dock.some((row) => /[●◆○─]{7} {2}\S+ +neon high +\d+s {2}/.test(row)), dock.join("\n")).toBe(true)
      expect(dock.filter((row) => row.includes("sim-model")), dock.join("\n")).toEqual([])
      const request = yield* read("request.json")
      // The child's reply is the fake agy's text, handed back to the parent.
      expect(request).toContain('state=\\"completed\\" description=\\"write the file\\">\\ncell said: Created file successfully: agy-subagent.txt')
      // The cell's binding is the child's, not the parent's; the child's follow-up turn reads it back.
      expect(request).toContain('"content":"parent sees undefined"')
      expect(request).toContain('description=\\"read it back\\">\\ncell said: kept in the child')
      // Stopped after its reply (idle, its agy kept), and three times start → reply → stop: no agy or bridge is left.
      expect(request).toContain("stops: done,done,done,done,done,done,done")
      expect(yield* read("left.txt")).toBe("")
      // A model agy lacks is refused with agy's list; the one named reached agy (session/set_model), and every agy
      // started kept its sign-in in a file.
      expect(request).toContain('refused: agy offers no model \\"gemini-9-nope\\". It offers: gemini-fake, gemini-4-neon-high, gemini-4-hydrogen-high.')
      const starts = readFakeAgyLog(yield* read("fake-agy.log"))
      expect(starts.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))).toEqual(["gemini-4-neon-high"])
      expect([...new Set(starts.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.tokens))))]).toEqual(["file"])
    }),
    hangGuard("acceptance"),
  )
})
