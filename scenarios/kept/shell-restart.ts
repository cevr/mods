// A child's shell across a restart of the managed service (an install's handoff, or a plain stop), in three orders:
// the child idle at the restart (its turn already ended, waiting on its background shell), mid-turn (a later call of
// its turn held open), and mid-call (its cell still awaiting the shell in the foreground, a call that is no shell part
// of its own: the order an install cut on a real host). Whatever the restart does to the shell, the child is never left waiting on work that can no longer
// tell it: a shell the restart ended is told to the child once as ended with the restart (which wakes it), a shell
// that survived is told when it ends, and either way the parent gets the child's final report exactly once.
import { Boolean as Bool, Effect, FileSystem, Match, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, exec } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

/** The child's shell: it blocks reading a FIFO in the scenario's folder until the scenario writes to it. */
const blocked = (fifo: string) => `cat ${fifo}`

/** The child's shell still running. */
const running = (fifo: string) => Effect.sync(() => table().filter((proc) => proc.args === blocked(fifo)).length > 0)

/** The shell notices in session text of `command`: each `<background-result kind="shell"` header naming it. */
const noticesOf = (text: string, command: string) =>
  [...plain(text).matchAll(/<background-result kind="shell"[^>]*>/g)].flatMap((found) => Bool.match(found[0].includes(`command="${command}"`), { onFalse: () => [], onTrue: () => [found[0]] }))

/** The notices that tell `command` was lost with a restart (its job cancelled by it). */
export const lostNotices = (text: string, command: string) => noticesOf(text, command).filter((header) => header.includes('state="cancelled"')).length

/** The notices that tell `command` ended on its own. */
const endNotices = (text: string, command: string) => noticesOf(text, command).filter((header) => !header.includes('state="cancelled"')).length

/** The child's turns: each model answer that ends one. */
const turns = (text: string) => text.split('"type":"assistant"').length - 1

/** The managed service, as the installed launcher runs it: the server that resumes, at boot, what the last one left. */
const SERVICE = { ...DEFAULT_KNOBS, service: true }

/**
 * `order`: the child idle at the restart, mid-turn (a later call of its turn held open), or mid-call (its cell still
 * awaiting the shell in the foreground, inside its hold: the call has not moved to the background yet).
 */
const restartOrder = (order: "idle" | "mid-turn" | "mid-call", restart: "handoff" | "stop"): Scenario => ({
  name: `shell-restart-${order.replace("-", "")}-${restart}`,
  covers: ["mods/kernel/", "cmd/kernel/", "mods/orchestrate/", "cmd/orchestrate/", "mods/subagents/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    yield* server.restart(SERVICE)
    const fs = yield* FileSystem.FileSystem
    const fifo = `${scratch.dir}/release.fifo`
    yield* exec("fifo", "/usr/bin/mkfifo", [fifo], { cwd: scratch.dir, env: {} })
    const gateFifo = `${scratch.dir}/turn.fifo`
    yield* exec("fifo", "/usr/bin/mkfifo", [gateFifo], { cwd: scratch.dir, env: {} })
    const word = `${order.replace("-", "").toUpperCase()}_CHILD_SAID`
    const command = `${blocked(fifo)}; echo RESTART_SHELL_DONE`
    const parent = yield* session(server)
    // The child's cell starts its shell and answers its id; mid-turn, a foreground shell call blocked on a second FIFO
    // keeps the child's turn going across the restart.
    const background = Bool.match(order === "mid-call", { onFalse: () => ", background: true", onTrue: () => "" })
    const start = kernelCall(`const s = await tools.shell({ command: ${quote(command)}, description: "Restart sleeper"${background} }); console.log("SHELL=" + s.id)`)
    const hold = kernelCall(`await tools.shell({ command: ${quote(blocked(gateFifo))}, description: "Turn holder" }); console.log("HELD")`)
    const task = [start, ...Bool.match(order === "mid-turn", { onFalse: () => [], onTrue: () => [hold] }), `verify: say ${word}`].join("\n")
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Restart child", prompt: ${quote(task)} }).then((h) => h.sessionID)`), "START")
    const child = Option.getOrElse(started, () => "")
    const ran = yield* until(running(fifo), (up) => up, 30_000)
    const shellOf = (text: string) => /SHELL=(sh_[A-Za-z0-9]+)/.exec(plain(text))?.[1] ?? ""
    // Idle: the child's turn is over (its word said, the session no longer active). Mid-turn: its held call is running.
    // Mid-call: the cell still awaits the shell (nothing printed yet), the child's turn running.
    const at = (text: string, active: string) =>
      Match.value(order).pipe(
        Match.when("idle", () => shellOf(text) !== "" && text.split(word).length > 2 && !active.includes(child)),
        Match.when("mid-call", () => shellOf(text) === "" && active.includes(child)),
        Match.orElse(() => shellOf(text) !== "" && text.includes(blocked(gateFifo)) && active.includes(child)),
      )
    const before = yield* until(Effect.zip(context(server, child), server.get("/api/session/active")), ([text, active]) => at(text, active), 60_000)
    const turnsBefore = turns(before.value[0])
    // An install restarts the service with a handoff (`service restart`): the daemon keeps the shell running for the next
    // server. A plain stop (`service stop`, a reboot, a crash) ends the shell with the server.
    if (restart === "handoff") yield* server.handOff(SERVICE)
    else yield* server.restart(SERVICE)
    const alive = yield* running(fifo)
    // The turn's own holder, if it outlived the restart, is let go so the child can end its turn.
    if (order === "mid-turn" && (yield* running(gateFifo))) yield* fs.writeFileString(gateFifo, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "let go", reason: String(cause) })))
    // A shell the restart ended: its one notice. One that survived: the scenario ends it now, and its end is told.
    if (alive) yield* fs.writeFileString(fifo, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "release", reason: String(cause) })))
    const notices = Bool.match(alive, { onFalse: () => lostNotices, onTrue: () => endNotices })
    const told = yield* until(context(server, child), (text) => notices(text, command) > 0, 90_000)
    const reported = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, 90_000)
    const after = yield* onceSettled(server, Effect.zip(context(server, child), context(server, parent)), ([, text]) => reportsOf(text, child) <= 1)
    const [childText, parentText] = after.value
    const lost = lostNotices(childText, command)
    const ends = endNotices(childText, command)
    const reports = reportsOf(parentText, child)
    const still = plain(parentText).includes("Background work still running")
    return outcomeOf([
      [child.startsWith("ses_") && ran.held && before.held, `the child's shell runs and the child is ${order} at the restart`],
      [told.held, Bool.match(alive, { onFalse: () => `the shell ended with the restart and the child is told so (${lost})`, onTrue: () => `the shell survived the restart and its end is told to the child (${ends})` })],
      [lost === Number(!alive) && ends === Number(alive), `one notice of the shell: lost if it was lost, its end if it survived (lost ${lost}, ended ${ends}, survived: ${alive})`],
      [turns(childText) > turnsBefore, `the child takes a turn after the restart (${turnsBefore} → ${turns(childText)})`],
      [reported.held && reports === 1 && !still, `the parent gets the child's final report exactly once (${reports}${Bool.match(still, { onFalse: () => "", onTrue: () => ", it says work still runs" })})`],
    ], [`note: the child's session ends: ${plain(childText).slice(-2500)}`, `note: the parent's session ends: ${plain(parentText).slice(-1500)}`])
  }),
})

export const shellRestartIdleHandoff = restartOrder("idle", "handoff")
export const shellRestartMidturnHandoff = restartOrder("mid-turn", "handoff")
export const shellRestartIdleStop = restartOrder("idle", "stop")
export const shellRestartMidturnStop = restartOrder("mid-turn", "stop")
export const shellRestartMidcallHandoff = restartOrder("mid-call", "handoff")
export const shellRestartMidcallStop = restartOrder("mid-call", "stop")
