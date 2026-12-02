// agy's turn in its child's transcript, in the built TUI: the child opened from the dock shows its thinking, its cell's
// call drawn by the kernel view (the write the cell made) and its reply, in order (scenarios/agy-transcript.ts on the
// fork). Needs a fork with the transcript seam (ExternalAgentTurn.reasoning/tool, feat/agy-transcript); on an older
// one, which writes agy's text alone, it names itself skipped.
import { Effect, FileSystem, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TRANSCRIPT_CODE } from "../agy-transcript.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

/** Whether the fork's external agent turn takes agy's tool calls. */
const hasSeam = (fs: FileSystem.FileSystem, fork: string) =>
  fs.readFileString(`${fork}/packages/plugin/src/effect/agent.ts`).pipe(
    Effect.map((source) => source.includes("readonly tool?:")),
    Effect.orElseSucceed(() => false),
  )

export const agyTranscript: Scenario = {
  name: "agy-transcript",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/prime/", "scenarios/fake-agy.ts", "scenarios/agy-transcript.ts"],
  always: false,
  server: false,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    if (!(yield* hasSeam(fs, scratch.fork))) return outcomeOf([[true, "SKIPPED: the fork has no transcript seam (ExternalAgentTurn.tool), so agy's turn writes its text alone"]])
    const out = `${scratch.evidence}/agy-transcript`
    yield* fs.makeDirectory(out, { recursive: true })
    const command = ChildProcess.make("bunx", ["opencode-drive", "run", "scenarios/agy-transcript.ts"], {
      cwd: scratch.repo,
      env: { OPENCODE_DEV: scratch.fork, SCENARIO_OUT: out, ACP_ROOT: scratch.repo },
      extendEnv: true,
      stdin: "ignore",
      forceKillAfter: "5 seconds",
    })
    const handle = yield* spawner.spawn(command)
    const [said, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    yield* fs.writeFileString(`${out}/drive.log`, said)
    const lines = (yield* fs.readFileString(`${out}/child-view.txt`).pipe(Effect.orElseSucceed(() => ""))).split("\n")
    const at = (words: string) => lines.findIndex((line) => line.includes(words))
    const thought = at("thinking  The cell will do it; run it.")
    const wrote = at("Wrote path=agy-transcript.txt")
    const reply = at("cell said: Created file successfully: agy-transcript.txt")
    return outcomeOf([
      [code === 0, `the drive opens the child from the dock (exit ${code}; its output: ${out}/drive.log)`],
      [at(TRANSCRIPT_CODE) >= 0, "the cell's code line shows"],
      [thought >= 0, "agy's thinking shows"],
      [wrote > thought && thought >= 0, "the cell's call shows after it, drawn by the kernel view as the write it made"],
      [reply > wrote && wrote >= 0, "agy's reply shows last"],
    ], [`note: the child's frame: ${out}/child-view.txt`])
  }).pipe(Effect.scoped, Effect.orDie),
}
