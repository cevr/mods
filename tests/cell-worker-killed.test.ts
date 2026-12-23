// @reads cmd/*
// accept: deep (two runs of a fork service from source, a kernel worker killed under a cell that awaits a shell)
// A cell awaits a shell and its kernel worker is killed while the server lives: the shell runs to its end, its call
// answers, and the host sends no notice of it, for none is owed. The lost cell's letter has that answer, once, and
// names no notice to come. (A server that goes is tests/shell-restart.test.ts and tests/child-shell-restart.test.ts.)
import { describe } from "bun:test"
import { Effect } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, never, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform, run } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
/** The first ends after the turn, so the cell has moved since its last save: no worker resumes it. */
const FIRST = "sleep 5; echo one"
/** The mark is made by the shell, so no command text holds it. */
const SECOND = "sleep 8; echo OUT-$((40+2)); exit 5"
const NEWS = "Any news?"
const NOTICE = /<background-result kind="shell"/g
const LOST = /lost at /g
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  if (!body.includes("call_cell"))
    return kernel("call_cell", `await tools.shell({ command: ${toJson(FIRST)}, description: "First" })\nawait tools.shell({ command: ${toJson(SECOND)}, description: "Second" })\nconsole.log("after")`)
  return say("Noted.")
}

describe.skipIf(!forkRuns)("a cell that awaits a shell when its kernel worker is killed, the server alive", () => {
  const kept = keptScratch(forkRuns, "cell-worker-killed-")
  for (const engine of ["bun", "psychoscript"] as const)
    it.scopedLive.layer(Platform)(
      `law (${engine}): its letter has what the shell answered, once, and promises no notice`,
      () =>
        Effect.gen(function* () {
          const { work, client, service, taken } = yield* world(kept.dir(engine), { answer, kernel: { engine, waitMs: WAIT_MS } })
          const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Killed worker" }))
          yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "run the cell" }))
          const server = yield* pidOf(service)
          const processes = run(["/bin/ps", "-axww", "-o", "pid=,ppid=,command="], work, { LC_ALL: "C" }).pipe(
            Effect.map((ran) => ran.out.split("\n").map((line) => line.trim().split(/\s+/)).map(([pid, parent, ...command]) => ({ pid: Number(pid), parent: Number(parent), command: command.join(" ") }))),
          )
          const second = Effect.map(processes, (all) => all.filter((each) => each.command.includes(SECOND)))
          yield* until(second, (all) => all.length > 0, "the cell never reached its second shell", 60_000)
          const workers = (yield* processes).filter((each) => each.parent === server && each.command.includes("kernel/worker"))
          expect(workers).toHaveLength(1)
          for (const worker of workers) process.kill(worker.pid, "SIGKILL")
          yield* until(second, (all) => all.length === 0, "the shell never ended", 30_000)
          const told = Effect.sync(() => taken.map((each) => readable(each.body)).filter((each) => !each.includes("You name conversations")))
          // Time for a letter or a notice of its own, then the turn that takes what waited.
          yield* never(told, (all) => count(all.at(-1) ?? "", NOTICE) > 0, "the host sent a notice of a shell whose call answered", 8_000)
          yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: NEWS }))
          yield* until(told, (all) => all.some((each) => each.includes(NEWS) && count(each, LOST) > 0), "the session was not told its cell is lost", 20_000)
          yield* never(told, (all) => count(all.at(-1) ?? "", LOST) > 1 || count(all.at(-1) ?? "", NOTICE) > 0, "the end was told twice", 8_000)
          const last = (yield* told).at(-1) ?? ""
          const letter = last.slice(last.search(LOST)).split('"},{"role"')[0]?.slice(0, 1_500) ?? ""
          expect(letter).not.toContain("own notice")
          expect(letter).toContain("nothing was rerun")
          expect(letter).toContain("the call answered:")
          expect(letter).toMatch(/exitCode\W+5\b/)
          expect(letter).toContain("no further notice of that shell comes")
          expect(count(letter, /OUT-42/g)).toBe(1)
        }),
      hangGuard("fork-session"),
    )
})
