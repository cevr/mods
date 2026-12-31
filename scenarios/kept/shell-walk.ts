// A shell call (a kernel cell's tools.shell, which runs through the registry's hooks) whose command is a deep chain
// of functions (each calls the next twice, each with a branch) costs the server no more work than a plain echo does, and
// the server answers other requests while the command runs. The guard plugin's symbolic walk of such a command held the
// server's event loop for minutes (removed 2026-12-03); nothing that judges a shell call may walk it at that cost again.
// The walk is computation, so it is judged by the CPU time the server's process spends (kit.ts `cpuOf`) against the
// plain call's in the same run; that the server goes on answering is judged by order, not by how fast: the command's
// last line waits at a gate the scenario opens only once the server answered.
import { Effect, Fiber, Option } from "effect"
import { cell, printed, quote, session } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { cpuOf, gate } from "../runner/kit.ts"
import { exec } from "../runner/server.ts"

/** Depth of the call chain: 2^DEPTH leaf calls, each a short git read. */
const DEPTH = 8
/** Printed by the command's last line; the prompt holds only the arithmetic that makes it. */
const DONE = "WALK_42"

const functions = Array.from({ length: DEPTH }, (_, at) => {
  const next = [`g${at + 1}; g${at + 1}`, "git status"][Number(at + 1 >= DEPTH)]
  return `g${at}() {\n  if [ -n "$a${at}" ]; then a${at}=1; fi\n  ${next}\n}`
})
export const SCRIPT = `${functions.join("\n")}\ng0 2>/dev/null\nbun x.ts 2>/dev/null\necho "WALK_$((40+2))"\n`

/** How much more CPU time the server may spend on the deep chain's call than on the plain one's, in ms. */
const WALK_CPU_MS = 1_000

export const shellWalk: Scenario = {
  name: "shell-walk",
  covers: ["cmd/", "mods/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const ran = yield* exec("own run", "/bin/sh", ["-c", SCRIPT], { cwd: server.project, env: { PATH: "/usr/bin:/bin", HOME: server.home } })
    const page = yield* gate
    const id = yield* session(server)
    const call = (mark: string, command: string) =>
      cpuOf(server, cell(server, id, printed(mark, `tools.shell({ command: ${quote(command)}, description: "Deep chain" }).then((h) => h.wait()).then((r) => r.output)`), mark, 150_000))
    // The first call of a session warms what every call uses; the second is the plain one the deep chain is held against.
    yield* call("WARM", 'echo "WARM_$((40+2))"')
    const plain = yield* call("PLAIN", 'echo "PLAIN_$((40+2))"')
    const walking = yield* Effect.forkChild(call("WALK", `${SCRIPT}/usr/bin/curl -s ${page.url("walk")}\n`))
    // The command reached its last line and waits there: a request the server answers now is answered while it runs.
    const reached = Option.isSome(yield* page.asked("walk").pipe(Effect.timeoutOption("150 seconds")))
    const answered = Option.isSome(yield* server.get("/api/plugin").pipe(Effect.timeoutOption("60 seconds"), Effect.orElseSucceed(() => Option.none<string>())))
    yield* page.open("walk")
    const walked = yield* Fiber.join(walking)
    const more = walked.cpuMs - plain.cpuMs
    return outcomeOf([
      [ran.includes(DONE), "the command runs on its own"],
      [Option.exists(plain.value, (said) => said.includes("PLAIN_42")) && Option.exists(walked.value, (said) => said.includes(DONE)), "a plain call and the deep chain's each return their output"],
      [more <= WALK_CPU_MS, `the deep chain's call costs the server ${more} ms of CPU more than the plain one (${walked.cpuMs} ms against ${plain.cpuMs} ms; bound ${WALK_CPU_MS} ms)`],
      [reached && answered, "the server answers another request while the command runs, before the scenario lets it end"],
    ])
  }),
}
