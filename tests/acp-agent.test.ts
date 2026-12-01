// accept: deep (about 6 s alone on a quiet host: it boots real OpenCode with the kernel, orchestrate and acp-agent plugins and drives one scripted turn and two background results)
// An agy worker over ACP in real OpenCode (scenarios/acp-agent.ts) with the
// fake agy (scenarios/fake-agy.ts): the parent's cell starts a worker, the
// worker's agent calls its one tool, which runs as a kernel cell in the
// worker's child session and writes a file with the host's write tool; the
// worker's answer reaches the parent as a background result, `list` shows
// agy's counted usage, a worker that never answers is stopped, and no agy or
// tool server process is left. It needs OPENCODE_DEV, the fork.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path } from "effect"
import { platformTest } from "../sim-tui/effect-test.ts"
import { hangGuard } from "./hang-guard.ts"
import { owned } from "./owned.ts"

const fork = Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV)

describe.skipIf(Option.isNone(fork))("an agy worker over ACP (OPENCODE_DEV)", () => {
  platformTest(
    "writes a file through its cell, answers its parent, is counted, and a stopped worker leaves no process",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "acp-agent-scenario-" })
      const child = owned(["bunx", "opencode-drive", "run", "scenarios/acp-agent.ts"], {
        cwd: root,
        env: { ...import.meta.env, SCENARIO_OUT: out, ACP_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      })
      const code = yield* Effect.promise(() => child.exited)
      const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => `(no ${name})`))
      expect([code, yield* read("done.timeout.txt")]).toEqual([0, "(no done.timeout.txt)"])
      expect(yield* read("file.txt")).toBe("written by agy\n")
      const request = yield* read("request.json")
      expect(request).toContain("cell said: Created file successfully: agy-fake.txt")
      expect(request).toContain("agy (Free)  1 turns · in 2k · out 100")
      // The login it ran on, with the share agy's /usage gives (the fake answers the recorded sample).
      expect(request).toContain("agy / main · open")
      expect(request).toContain("7d 3% used of 100%")
      expect(request).toContain("Stopped agy worker")
      expect(request).toContain('state=\\"cancelled\\" description=\\"worker agy r2')
      expect(yield* read("left.txt")).toBe("")
      // Loaded as an installed server loads it: in the project and in a resident location, two instances on one spool.
      expect([yield* read("resident.txt"), yield* read("loads.txt")]).toEqual(["200", "2"])
    }),
    hangGuard("acceptance"),
  )
})
