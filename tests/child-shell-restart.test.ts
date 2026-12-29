// @reads cmd/*
// accept: deep (144.2 s alone on a quiet host: 1-minute load 4.4–12.7 on 12 cores; eight runs of a fork service from source, each started, then restarted, stopped or killed and started again while a child's shell runs)
// accept: one at a time (each run's shell must outlast the next server's start)
// A subagent whose cell awaited a shell when its server went is told, once, what became of that shell.
//
// The child's turn has ended and its end is held while the cell runs on (mods/wake/opencode/held.ts), so the host still
// counts that turn as running. At the next start the host tells the end of a shell a call awaited only when that call
// is in the session's newest message; the child has said a word since, so the host tells it nothing. The cell's lost
// letter then says the end itself: the exit and the output's last lines after a restart, which leaves the shell
// running, and "not known" with the output so far after a stop or a kill, which end it unseen. It promises no notice.
import { describe } from "bun:test"
import { Clock, Effect, Match } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 4_000
const INTERIM = "Waiting on my cell."
/** It runs past the server's end and the next one's start. The marks are made by the shell, so no command text holds them. */
const COMMAND = "echo FIRST-$((40+1)); sleep 30; echo LAST-$((40+2)); exit 5"
const NOTICE = /<background-result kind="shell"/g
const LOST = /lost at /g
const RUN_AGAIN = /To run it again so that it survives a restart, start it with the job tool\./g
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  if (body.includes("PARENT-shell")) {
    if (!body.includes("call_kid")) return kernel("call_kid", `await tools.subagent({ agent: "general", description: "Kid task", prompt: "KID-shell: run the cell", background: true })`)
    return say("Noted.")
  }
  if (!body.includes("call_cell")) return kernel("call_cell", `await tools.shell({ command: ${toJson(COMMAND)}, description: "Awaited sleeper" })\nconsole.log("after")`)
  return say(INTERIM)
}

/** How the server goes: the CLI's restart (the shell runs on), its stop, a bare SIGTERM or a SIGKILL. */
const ENDINGS = ["restart", "stop", "term", "kill"] as const

describe.skipIf(!forkRuns)("a subagent whose cell awaited a shell when its server went", () => {
  const kept = keptScratch(forkRuns, "child-shell-restart-")
  for (const engine of ["bun", "psychoscript"] as const)
    for (const ending of ENDINGS)
      it.scopedLive.layer(Platform)(
        `law (${engine}): after a ${ending}, the letter that tells the child its cell is lost says once what became of the shell`,
        () =>
          Effect.gen(function* () {
            const { work, opencode, client, service, taken, waitingChild, over } = yield* world(kept.dir(`${engine}-${ending}`), { answer, kernel: { engine, waitMs: WAIT_MS } })
            const parent = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Child shell" }))
            yield* Effect.promise(() => client.session.prompt({ sessionID: parent.id, text: "PARENT-shell" }))
            const child = Effect.sync(() => taken.map((each) => ({ at: each.at, text: readable(each.body) })).filter((each) => each.text.includes("KID-shell") && !each.text.includes("PARENT-shell") && !each.text.includes("You name conversations")))
            const parents = Effect.sync(() => taken.map((each) => readable(each.body)).filter((each) => each.includes("PARENT-shell")))
            yield* until(child, (all) => all.length >= 2, "the child's cell never ran on", 60_000)
            // The child's turn is over and held: its parent has no report of it.
            const kid = yield* waitingChild(parent.id)
            expect((yield* parents).at(-1) ?? "").not.toContain('state="completed"')
            const before = yield* Clock.currentTimeMillis
            if (ending === "kill") process.kill(yield* pidOf(service), "SIGKILL")
            if (ending === "term") process.kill(yield* pidOf(service), "SIGTERM")
            if (ending === "stop") expect(yield* opencode("service", "stop")).toMatchObject({ code: 0 })
            expect(yield* opencode("service", Match.value(ending).pipe(Match.when("restart", () => "restart"), Match.orElse(() => "start")))).toMatchObject({ code: 0 })
            const told = Effect.map(child, (all) => all.filter((each) => each.at > before).map((each) => each.text))
            yield* until(told, (all) => all.some((each) => count(each, LOST) > 0), `${ending}: the child was not told its cell is lost`, 90_000)
            // Nothing more is owed the child: no second telling, and no notice of the host's.
            yield* over(kid)
            const last = (yield* told).at(-1) ?? ""
            expect([count(last, LOST), count(last, NOTICE)]).toEqual([1, 0])
            const letter = last.slice(last.search(LOST)).split('"},{"role"')[0]?.slice(0, 1_500) ?? ""
            expect(letter).not.toContain("own notice")
            expect(letter).toContain("nothing was rerun")
            Match.value(ending).pipe(
              Match.when("restart", () => {
                expect(count(letter, RUN_AGAIN)).toBe(0)
                expect(letter).toContain("the shell exited 5")
                expect(letter).toContain("LAST-42")
              }),
              Match.orElse(() => {
                expect(letter).toContain("no record of how the shell ended was found")
                expect(count(letter, RUN_AGAIN)).toBe(1)
                expect(letter).toContain("FIRST-41")
                expect(letter).not.toContain("LAST-42")
              }),
            )
          }),
        hangGuard("fork-session"),
      )
})
