// accept: deep (8.2 s alone on a quiet host: 1-minute load 7.8 on 12 cores; it boots real OpenCode three times on the real work binary)
// The work tool in real OpenCode (the fork, through its SDK) on the scripted model and the real `work` binary
// (WORK_BIN, else `work` on PATH), in a scratch HOME: tests/work/run.ts, once per task. The model makes a workspace for a branch
// with `work` (under `.work/<base>/`), commits in it, lists it, is refused removing it while the commit is found
// nowhere else, and removes it with force; calls `shll` and is told by cmd/tool-names, loaded beside it, to call
// `shell`; no request offers or names OpenCode's worktree tools. In a second run it
// commits in a workspace and lands it: one push to the bare origin's main from an integration workspace work
// made, the workspace trashed, and a failed accept check's wake after the turn (a green one wakes no one). A third run lists through `work`
// and calls the retired `rift` name (pointed at `work` by cmd/tool-names), with cmd/work listed bare (no options) as daily lists it, so it finds `work` on PATH (the binary's
// folder first). The plugin on its own is tested beside its code in cmd/work. Without a work binary (WORK_BIN, or
// `work` on PATH as the install puts it) and OPENCODE_DEV these do not run.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, test } from "bun:test"
import { Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import { withProcessEnv } from "./git-repo.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { checkoutBunCommand } from "./scratch-child.ts"
import { Request } from "./work/request.ts"
import { BARE, BRANCH, COMMIT_SUBJECT, DONE, FLOW, LAND, LAND_SUBJECT, Result, watchedIn } from "./work/sim.ts"
import { hangGuard } from "./hang-guard.ts"

const PROCESS = withProcessEnv({})
const WORK_BIN = PROCESS["WORK_BIN"] || Bun.which("work") || ""
const FORK = PROCESS["OPENCODE_DEV"] ?? ""
const runnable = WORK_BIN !== "" && FORK !== ""
/** How long one real run may take before it is stopped. */
const LIMIT = "2 minutes"

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** One run of real OpenCode in a scratch home on `task`, waiting for `wake` after the turn; a failed run fails with its output. */
const boot = (task: string, wake: Option.Option<string>, bare = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "work-e2e-" })
    const home = path.join(base, "home")
    yield* fs.makeDirectory(home)
    const bin = externalInput(path.resolve(WORK_BIN))
    const tools = path.join(base, "tools")
    yield* fs.makeDirectory(tools)
    // A bare entry still finds the real `work` on PATH. Its scratch link adds no other executables.
    yield* fs.symlink(bin, path.join(tools, "work"))
    const spec = path.join(base, "request.json")
    yield* fs.writeFileString(spec, Schema.encodeSync(Request)({
      base, fork: path.resolve(FORK), bin, bare, task,
      ...Option.match(wake, { onNone: () => ({}), onSome: (said) => ({ wake: said }) }),
    }))
    const command = checkoutBunCommand("tests/work/run.ts", {
      scratchArgs: [spec],
      workBinDir: tools,
      scratch: {
        HOME: home,
        TMPDIR: base,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".local/share"),
        XDG_STATE_HOME: path.join(home, ".local/state"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
      },
      external: {},
      values: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
    })
    // The child runs in a process group of its own; the scope's end stops the group.
    const child = yield* spawner.spawn(command)
    const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
    const code = yield* child.exitCode.pipe(Effect.timeoutOption(LIMIT))
    const result = path.join(base, "result.json")
    if (Option.isSome(code) && code.value === 0 && (yield* fs.exists(scratchInput(result))))
      return yield* fs.readFileString(scratchInput(result)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Result))))
    const said = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
    return yield* Effect.die(`the ${task} run failed (exit ${Option.getOrElse(code, () => "none: it ran past its time")}):\n${said.join("\n")}`)
  }).pipe(Effect.scoped)

if (runnable)
  describe("the work tool in real OpenCode, on the scripted model and the real work binary", () => {
    it.live.layer(BunServices.layer)(
      "an agent makes, lists and removes a workspace under .work/<base>/ through the work tool, is told the right name for shll, and has no worktree tools",
      () =>
        Effect.gen(function* () {
          const result = yield* boot(FLOW, Option.none())
          expect(result.workspace).toContain("/.work/work/")
          const offered = result.seen.filter((item) => item.task.endsWith(FLOW))
          expect(offered.length).toBeGreaterThan(0)
          for (const request of offered) {
            expect(request.tools).toContain("work")
            expect(request.tools).not.toContain("rift")
            // The session move tool, offered beside them, is still in the request: they are gone, not merely unlisted.
            expect(watchedIn(request.named)).toEqual({ worktree: [], move: true })
          }
          const [create, commit, list, refused, forced, misspelled, ...rest] = result.calls
          expect(rest).toEqual([])
          expect([create?.name, create?.status]).toEqual(["work", "completed"])
          expect(create?.said).toContain(`Created the workspace ${result.workspace} from ${result.source}, on branch ${BRANCH}.`)
          expect(create?.said).toContain(`opencode_session_move tool (directory: "${result.workspace}")`)
          expect(commit?.status).toBe("completed")
          expect(list?.said).toContain(`Workspaces of ${result.source}:`)
          expect(list?.said).toContain(`- ${result.workspace} · branch ${BRANCH} · 1 unpushed`)
          expect(refused?.status).toBe("error")
          expect(refused?.said).toContain(`${result.workspace} holds work found nowhere else:`)
          expect(refused?.said).toContain(COMMIT_SUBJECT)
          expect(forced?.status).toBe("completed")
          expect(forced?.said).toContain(`Moved the workspace ${result.workspace} (branch ${BRANCH}) to the trash; it held 1 unpushed.`)
          expect(result.workspaceThere).toBe(false)
          // cmd/tool-names answers a near miss with the name to call.
          expect([misspelled?.name, misspelled?.status]).toEqual(["shll", "error"])
          expect(misspelled?.said).toContain('There is no \\"shll\\" tool; did you mean \\"shell\\"? Call \\"shell\\" with the same input.')
          expect(result.transcript).toContain(DONE)
        }),
      hangGuard("fork-turn"),
    )

    it.live.layer(BunServices.layer)(
      "an agent lands a workspace: one push to main from the integration workspace work made, the workspace trashed, then a failed accept check's wake",
      () =>
        Effect.gen(function* () {
          const result = yield* boot(LAND, Option.some("lane land: the accept check for"))
          const [create, commit, land, ...rest] = result.calls
          expect(rest).toEqual([])
          expect([create?.status, commit?.status, land?.status]).toEqual(["completed", "completed", "completed"])
          expect(result.integration).toContain("/.work/work/")
          expect(land?.said).toContain("Landed 1 workspace(s) as one push: ")
          expect(land?.said).toContain(`${LAND_SUBJECT} to main (merged ${BRANCH}; the gate passed in `)
          expect(land?.said).toContain(`To the trash: ${result.workspace}.`)
          expect(land?.said).toContain("The accept check runs in the background in its own workspace (land-accept) on the batch since ")
          // The branch's commit is origin's main; the workspace went, the integration workspace stays for the next batch.
          expect(result.originMain).toBe(LAND_SUBJECT)
          expect([result.workspaceThere, result.integrationThere]).toEqual([false, true])
          expect(result.transcript).toMatch(/lane land: the accept check for feat\/x FAILED \(exit 1\) in \d+s\. The batch is already pushed: fix forward\./)
          expect(result.transcript).toContain(DONE)
        }),
      hangGuard("fork-turn"),
    )

    it.live.layer(BunServices.layer)(
      "an agent lists through work and is pointed at work when calling rift, from cmd/work listed bare as daily lists it, finding work on PATH",
      () =>
        Effect.gen(function* () {
          const result = yield* boot(BARE, Option.none(), true)
          const [list, retired, ...rest] = result.calls
          expect(rest).toEqual([])
          expect([list?.name, list?.status]).toEqual(["work", "completed"])
          expect(list?.said).toBe(`The base ${result.source} has no workspaces.`)
          expect([retired?.name, retired?.status]).toEqual(["rift", "error"])
          expect(retired?.said).toContain('There is no \\"rift\\" tool; did you mean \\"work\\"? Call \\"work\\" with the same input.')
          expect(result.transcript).toContain(DONE)
        }),
      hangGuard("fork-turn"),
    )
  })
else test.skip("the work tool in real OpenCode needs a work binary (WORK_BIN, or work on PATH) and OPENCODE_DEV, the fork", () => {})
