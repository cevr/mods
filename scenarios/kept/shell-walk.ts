// A shell call whose command is a deep chain of functions (each calls the next twice, each with a branch) returns
// within 2 s of the command's own run, and the server answers other requests all the while. The guard plugin's
// symbolic walk of such a command held the server's event loop for minutes (removed 2026-12-03); nothing that judges
// a shell call may walk it at that cost again.
import { Clock, Effect, Fiber, Ref, Schedule } from "effect"
import { context, plain, prompt, quote, session, SIM } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Server } from "../runner/server.ts"

/** Depth of the call chain: 2^DEPTH leaf calls, each a short git read. */
const DEPTH = 8
/** Printed by the command's last line; the prompt holds only the arithmetic that makes it. */
const DONE = "WALK_42"

const functions = Array.from({ length: DEPTH }, (_, at) => {
  const next = [`g${at + 1}; g${at + 1}`, "git status"][Number(at + 1 >= DEPTH)]
  return `g${at}() {\n  if [ -n "$a${at}" ]; then a${at}=1; fi\n  ${next}\n}`
})
export const SCRIPT = `${functions.join("\n")}\ng0 2>/dev/null\nbun x.ts 2>/dev/null\necho "WALK_$((40+2))"\n`

/** The most a request to the server may take while the call runs. */
const ANSWER_MS = 1000
/** How much longer than the command's own run the call may take. */
const SLACK_MS = 2000

/** One request to the server, timed: the slowest answer and the count are kept. */
const askOnce = (server: Server, slowest: Ref.Ref<number>, answers: Ref.Ref<number>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    yield* Effect.ignore(server.get("/api/plugin"))
    const took = (yield* Clock.currentTimeMillis) - start
    yield* Ref.update(slowest, (most) => Math.max(most, took))
    yield* Ref.update(answers, (count) => count + 1)
  })

/** Polls the session every 100 ms until its text holds `DONE`, at most two minutes; whether it came. */
const doneIn = (server: Server, id: string) =>
  context(server, id).pipe(
    Effect.filterOrFail((text) => plain(text).includes(DONE), () => new ScenarioFailed({ step: "shell-walk", reason: "not yet" })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 1200 }),
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  )

export const shellWalk: Scenario = {
  name: "shell-walk",
  covers: ["cmd/", "mods/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const ownStart = yield* Clock.currentTimeMillis
    const ran = yield* exec("own run", "/bin/sh", ["-c", SCRIPT], { cwd: server.project, env: { PATH: "/usr/bin:/bin", HOME: server.home } })
    const own = (yield* Clock.currentTimeMillis) - ownStart
    const id = yield* session(server, SIM, "build")
    const slowest = yield* Ref.make(0)
    const answers = yield* Ref.make(0)
    const poller = yield* Effect.forkChild(Effect.repeat(askOnce(server, slowest, answers), Schedule.spaced("100 millis")))
    const start = yield* Clock.currentTimeMillis
    yield* prompt(server, id, `verify: call shell ${quote({ command: SCRIPT, description: "Deep chain" })}\nverify: say WALK_SAID`)
    const seen = yield* doneIn(server, id)
    const took = (yield* Clock.currentTimeMillis) - start
    yield* Fiber.interrupt(poller)
    const most = yield* Ref.get(slowest)
    const count = yield* Ref.get(answers)
    return outcomeOf([
      [ran.includes(DONE), `the command runs on its own in ${own} ms`],
      [seen && took <= own + SLACK_MS, `the shell call returns its output in ${took} ms (own run ${own} ms, bound ${own + SLACK_MS} ms)`],
      [count > 0 && most <= ANSWER_MS, `the server answered ${count} requests meanwhile, the slowest in ${most} ms (bound ${ANSWER_MS} ms)`],
    ])
  }),
}
