// The reference workload the CPU budget is calibrated by (sim/calibration.ts): a small fixed simulation, run
// through the seed runner (`once`) as a simulated file's seeds are. A world with the wake and idle-compaction
// plugins and the wake's memory runner; a session asks for a job, the job ends, its letter wakes the session, a second
// job is killed, over `ROUNDS` rounds, on each of `REFERENCE_SEEDS` (each seed's world kept to the run's end by
// sim/calibrate.ts, as a file's heap grows over its seeds). Seeded and wall-free (the world's clock), on one thread of
// JavaScript, no I/O: what it computes is the same on every host; only the CPU time it takes differs.
//
// Its shape follows what the heavy simulated files spend CPU on. Measured 2026-12-18 on an 8-vCPU Linux box against
// the reference host: allocation runs 3.2x slower there, Effect fibers 2.1-2.6x, Schema decoding 2.1x, JSON and
// regular expressions over long text 1.5-1.6x; the heavy files ran 1.85-2.12x. A few long conversations (the string
// kind) read 1.34-1.49x; many fresh worlds of few rounds each (plugin loads, layers, fibers: the files' kind), each
// run in a fresh process as a file's seeds are, read 1.81x.
import { Array as Arr, Effect, Option } from "effect"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as Plugins from "./plugins.ts"
import * as World from "./world.ts"

/** The seeds one run of the workload plays. */
export const REFERENCE_SEEDS: ReadonlyArray<number> = Array.from({ length: 32 }, (_, index) => index + 1)
/** Job rounds a seed plays. */
export const ROUNDS = 3

const WORK = "/scratch/reference"

/** An assistant's text reply, alone. */
const replyText = (message: World.Message): ReadonlyArray<string> => {
  if (message.type === "assistant" && message.text !== "") return [message.text]
  return []
}

/** The model: a job for each `job-<n>` step, a kill for each `kill-<n>`, a word for a letter. */
const reply = (text: string): World.Reply => {
  const at = (marker: string) => text.lastIndexOf(marker)
  const step = Option.fromNullishOr(/(job|kill)-(\d+)(?![\s\S]*(?:job|kill)-\d+)/.exec(text))
  const woke = at("Note: ROUND")
  if (woke > Math.max(at("step-job"), at("step-kill"), at("call_kill"), at("call_job"))) return World.say(`Woke ${woke}.`)
  if (Option.isNone(step)) return World.say("Nothing to do.")
  const [, kind, round] = step.value
  const called = at(`call_${kind}_${round}`)
  if (called > at(`step-${kind}-${round}`)) {
    if (kind === "kill" && at(`call_kill_${round}`) < at(`call_killed_${round}`)) return World.say(`Killed ${round}.`)
    if (kind === "kill") {
      const id = /Job (j[0-9a-z]{6}) started/.exec(text.slice(called))?.[1] ?? "missing"
      return World.call(`call_killed_${round}`, "job", { action: "kill", id })
    }
    return World.say(`Started ${round}.`)
  }
  if (kind === "kill") return World.call(`call_kill_${round}`, "job", { command: "sleep 300", note: `KILL ${round}` })
  return World.call(`call_job_${round}`, "job", { command: `echo round-${round}; sleep 3; exit 4`, note: `ROUND ${round}: read it` })
}

/** One seed of the workload: `ROUNDS` job rounds on a fresh world; it fails when a round does not settle. */
export const reference = (seed: number) =>
  Effect.gen(function* () {
    const runner = MemoryRunner.empty()
    const world = World.make({
      seed,
      script: (request) => {
        if (request.kind === "title") return World.say("Reference")
        return reply(request.text)
      },
    })
    yield* world.load(Plugins.wake(world, runner), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(Plugins.idleCompact, { directory: WORK, options: { ttlSeconds: 20, shortMarginSeconds: 5, thresholdTokens: 50 } })
    const session = yield* world.session(WORK)
    const idle = () => world.sessions.get(session)?.running !== true
    const replies = () => world.messages(session).flatMap(replyText)
    for (let round = 1; round <= ROUNDS; round += 1) {
      const command = `echo round-${round}; sleep 3; exit 4`
      yield* world.prompt(session, `step-job-${round}`).pipe(Effect.andThen(world.until(() => idle() && replies().some((text) => text === `Started ${round}.`), 60_000)))
      const started = Arr.findFirst([...runner.jobs.values()], (each) => each.spec.command === command)
      if (Option.isNone(started)) return yield* Effect.die(new Error(`reference: round ${round} started no job`))
      const job = started.value
      MemoryRunner.running(runner, job.spec.id, world.now())
      job.log = `round-${round}\n`
      yield* world.advance(3_000)
      MemoryRunner.ended(runner, job.spec.id, 4, world.now())
      const before = replies().length
      yield* world.rpc(WAKES.id, "due", { id: job.spec.id })
      yield* world.until(() => idle() && replies().length > before, 60_000)
      yield* world.prompt(session, `step-kill-${round}`).pipe(Effect.andThen(world.until(() => idle() && replies().includes(`Killed ${round}.`), 60_000)))
      yield* world.advance(12_000)
    }
    return world
  })
