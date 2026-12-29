// @reads cmd/*
// accept: deep (128.0 s alone on a quiet host: 1-minute load 4.5–5.4 on 12 cores; six runs of a fork service from source, each started, then restarted, stopped or killed and started again while two shells run)
// accept: one at a time (each run's shells must outlast the next server's start)
// Nothing a session's cell started outlives the server unreported, and nothing is told twice.
//
// The fork runs from source in a scratch HOME on a scripted model, with the kernel and the wakes (cell-world.ts). The
// scripted model starts two shells through the kernel: one in the background (the call answers with its id at once),
// and one a cell awaits, past the cell's bound, so that the cell runs on and the turn ends. Then the server goes, by
// `service restart` (the fork hands its process daemon to the next server, so both shells run on), by `service stop`
// or by SIGKILL, and the next one starts. In every case the cell's own work is lost with its server, and:
// - The awaited shell's end is told once, in the turn that tells the cell is lost: its exit code after a restart, the
//   fork's notice that it was cancelled and that nothing was rerun after a stop or a SIGKILL.
// - The background shell's end is told once, by the fork's own notice, and no handle's letter names it.
import { describe } from "bun:test"
import { Clock, Effect, Match } from "effect"
import { expect, it } from "effect-bun-test"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { matchingInput } from "./read-path.ts"
import { Platform, run } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

/** Each shell runs past the server's end and the next one's start, and ends within the wait for its end. */
const BACKGROUND = "sleep 38; exit 7"
const FOREGROUND = "sleep 41; exit 5"
const WAIT_MS = 2_000

/** The scripted model: a title, then the background shell, then the cell that awaits the other, then a word a turn. */
const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Restart")
  if (!body.includes("call_bg")) return kernel("call_bg", `await tools.shell({ command: ${toJson(BACKGROUND)}, background: true, description: "Background sleeper" })`)
  if (!body.includes("call_kept")) return kernel("call_kept", `await tools.shell({ command: ${toJson(FOREGROUND)}, description: "Awaited sleeper" })\nconsole.log("after")`)
  return say("Noted.")
}

/** How the server goes: the CLI's restart (the daemon handed over), its stop, or a SIGKILL of its process. */
type Ending = "restart" | "stop" | "kill"
/** What the fork says of `command`'s end: its exit after a restart, its loss after a stop or a SIGKILL. */
const endOf = (command: string, code: number, ending: Ending) =>
  Match.value(ending).pipe(
    Match.when("restart", () => new RegExp(`command="${command}">[^<]*exited ${code}\\b`, "g")),
    Match.orElse(() => new RegExp(`state="cancelled" command="${command}">[^<]*cancelled because the server restarted[^<]*Nothing was rerun`, "g")),
  )
/** A handle's letter that tells a lost call. */
const LOST = /- (?:h|cont)_\w+ call \w+ `[^`]*`[^\n]*: lost at /g
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

/** What the letter says of the awaited shell beside the notice of its exit, and beside the one that says it was cancelled. */
const TELLS = "the shell's own notice tells its end"
const CANCELLED = "the shell was cancelled by the restart, as its own notice says"

/** The processes running `command` now (each `zsh -c <command>` the fork runs it as), by `ps`. */
const running = (command: string, cwd: string) =>
  run(["/bin/ps", "-axww", "-o", "pid=,command="], cwd, { LC_ALL: "C" }).pipe(
    Effect.map((ran) => ran.out.split("\n").filter((line) => line.includes(command) && !line.includes("/bin/ps")).length),
  )

/** What the next server finds of both shells: the restart hands the daemon over, so they run on; a stop or a SIGKILL takes them down. */
const TOLD = {
  restart: "both run on and each one's exit is told once",
  stop: "neither is left and each one's loss is told once",
  kill: "neither is left and each one's loss is told once",
} as const

describe.skipIf(!forkRuns)("what a session's shells started, when its server goes", () => {
  const kept = keptScratch(forkRuns, "shell-restart-")
  for (const engine of ["bun", "psychoscript"] as const)
    for (const ending of ["restart", "stop", "kill"] as const)
      it.scopedLive.layer(Platform)(
        `law (${engine}): after a ${ending} of the server, ${TOLD[ending]}, the awaited one's in the turn that tells its cell is lost, and no handle's letter names the background one`,
        () =>
          Effect.gen(function* () {
            const { work, opencode, client, service, taken, over } = yield* world(kept.dir(`${engine}-${ending}`), { answer, kernel: { engine, waitMs: WAIT_MS }, plugins: [matchingInput("cmd/*", "cmd/escape")] })
            const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Shell restart" }))
            yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "start the sleepers" }))
            yield* Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))
            expect(readable(taken.at(-1)?.body ?? "")).toContain("[still running: cont_")
            const before = yield* Clock.currentTimeMillis
            if (ending === "kill") process.kill(yield* pidOf(service), "SIGKILL")
            if (ending === "stop") expect(yield* opencode("service", "stop")).toMatchObject({ code: 0 })
            expect(yield* opencode("service", Match.value(ending).pipe(Match.when("restart", () => "restart"), Match.orElse(() => "start")))).toMatchObject({ code: 0 })
            // What still runs once the next server is up: after a restart both shells, after a stop or a SIGKILL neither.
            expect([yield* running(FOREGROUND, work), yield* running(BACKGROUND, work)]).toEqual([Number(ending === "restart"), Number(ending === "restart")])
            // The requests of the next server, in order; each carries the whole transcript.
            const told = Effect.sync(() => taken.filter((each) => each.at > before).map((each) => readable(each.body)))
            const [awaited, background] = [endOf(FOREGROUND, 5, ending), endOf(BACKGROUND, 7, ending)]
            yield* until(told, (all) => all.some((each) => count(each, background) > 0) && all.some((each) => count(each, LOST) > 0 && count(each, awaited) > 0), `an end (${ending}) never reached the session`, 90_000)
            // Nothing more is owed the session: no second telling.
            yield* over(session.id)
            const all = yield* told
            const last = all.at(-1) ?? ""
            expect({ lost: count(last, LOST), awaited: count(last, awaited), background: count(last, background), name: last.match(LOST)?.join("").includes("Background") }).toEqual({ lost: 1, awaited: 1, background: 1, name: false })
            // The first turn that tells either tells both.
            const first = all.find((each) => count(each, LOST) > 0 || count(each, awaited) > 0) ?? ""
            expect({ lost: count(first, LOST), awaited: count(first, awaited) }).toEqual({ lost: 1, awaited: 1 })
            // The letter leaves that end to the notice beside it, which has the exit, or says that no later one will.
            const [says, not] = Match.value(ending).pipe(
              Match.when("restart", () => [TELLS, CANCELLED] as const),
              Match.orElse(() => [CANCELLED, TELLS] as const),
            )
            expect(first).toContain(`${says}; nothing was rerun`)
            expect(first).not.toContain(not)
            expect(first).not.toContain("no record of how the shell ended was found")
          }),
        hangGuard("fork-session"),
      )
})
