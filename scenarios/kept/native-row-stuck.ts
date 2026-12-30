// A native (not agy) child that ends its turn with a background shell of its own still running is quiet: its parent
// hears nothing until that shell ends, and then exactly once. The end must reach the child however the child let go
// of the shell: a wait its cell's bound abandoned, a shell another script killed, a handle the child stopped itself.
// The end is told once, by the shell's own notice (tool/plugin/shell.ts notify), and only the notice wakes the child
// out of its withheld hand-back (packages/core/src/session/execution/subagent-report.ts prepare). A shell nothing ends
// still withholds the report and leaves the row waiting, so the parent is told once, in its inbox and without a wake
// or a report, that the child ended its turn on that shell and can end it or the child (subagent-report.ts tellWaiting).
import { Array as Arr, Effect, FileSystem, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const WORD = "NATIVE_ROW_SAID"
/** How the parent's report count reads in the evidence. */
const VERDICTS = ["NOT heard", "heard"] as const
/** How the host's shell registry reads in the evidence. */
const LISTED = ["none", "listed"] as const
/** How the parent's inbox notice reads in the evidence. */
const NAMED = ["not naming", "naming"] as const

/** The child's shell: it blocks reading a FIFO in the scenario's folder until the scenario writes to it (no timer ends it). */
const blocked = (fifo: string) => `cat ${fifo}`
/** Whether the shell's process runs. */
const running = (fifo: string) => Effect.sync(() => table().some((proc) => proc.args === blocked(fifo)))
/** The pid of the shell's process, when it runs. */
const pidOf = (fifo: string) => Effect.sync(() => table().find((proc) => proc.args === blocked(fifo))?.pid)

/** A session's inbox as the server answers it: the inputs its next turn takes. */
const inbox = (server: Server, id: string) => server.get(`/api/session/${id}/inbox`)

/** Whether `id` is the one session that runs, of the server's active ones: every other turn, and what it would bring, is over. */
const aloneIn = (active: string, id: string) => {
  const ids = [...active.matchAll(/"(ses_[^"]+)":/g)].map((found) => found[1])
  return ids.length === 1 && ids[0] === id
}

/** The notices in a session's inbox that a child ended its turn waiting on its own work: one per turn end told. */
const waitingTold = (text: string) => plain(text).split("ended its turn").length - 1

/** Whether a notice in that inbox names `child`. */
const waitingOf = (text: string, child: string) => plain(text).includes(`Subagent ${child}`)

/** The reports of `child` in the parent's text, and the state each names. */
const statesOf = (text: string, child: string) =>
  Arr.getSomes(
    Arr.map([...plain(text).matchAll(/<background-result([^>]*)>/g)], (found) => {
      const attributes = found[1] ?? ""
      return Option.flatMap(Option.liftPredicate(attributes, (each) => each.includes(`sessionID="${child}"`)), (each) => Option.fromNullishOr(/state="([a-z]+)"/.exec(each)?.[1]))
    }),
  )

/** The parent hears of `child`: at least one report within `ms`, then exactly one once the server settled. */
const hears = (server: Server, parent: string, child: string, ms = 20_000) =>
  Effect.gen(function* () {
    const heard = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, ms)
    const watched = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) <= 1, ms)
    const states = statesOf(watched.value, child)
    return { heard: heard.held && watched.held, reports: reportsOf(watched.value, child), states }
  })

/** A parent, and the child its cell starts on `task`. */
const startChild = (server: Server, task: string, description: string) =>
  Effect.gen(function* () {
    const parent = yield* session(server)
    const started = yield* cell(
      server,
      parent,
      // A mark no cell's code carries: `START=` would match the NATIVE_START its own task quotes.
      printed("CHILDID", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: ${quote(description)}, prompt: ${quote(task)} }).then((h) => h.sessionID)`),
      "CHILDID",
    )
    return { parent, child: Option.getOrElse(started, () => "") }
  })

/** A cell that starts the blocked shell in the background, and awaits a wait on it (the bound clamps the wait to itself). */
const waiting = (fifo: string) =>
  `const s = await tools.shell({ command: ${quote(blocked(fifo))}, description: "Native row shell", background: true });\n` +
  `const h = await tools.shell.handle(s.id);\n` +
  `const w = await h.wait(600000);\n` +
  `console.log("NATIVE_WAIT=" + JSON.stringify([s.id, w.state]))`

/** A cell that starts `command` in the background and ends at once. */
const startingCommand = (command: string) =>
  `const s = await tools.shell({ command: ${quote(command)}, description: "Native row shell", background: true });\n` +
  `console.log("NATIVE_START=" + s.id)`

/** A cell that starts the blocked shell in the background and ends at once. */
const starting = (fifo: string) => startingCommand(blocked(fifo))

/** The command that outlives the child's turn: nothing ends it but a script. */
const LONG = "sleep 3599"
/** Whether the long command runs. */
const longRunning = Effect.sync(() => table().some((proc) => proc.args === LONG))
/** The pid of the long command, when it runs. */
const longPid = Effect.sync(() => table().find((proc) => proc.args === LONG)?.pid)

/** A cell that starts the blocked shell and stops its handle itself. */
const stopping = (fifo: string) =>
  `const s = await tools.shell({ command: ${quote(blocked(fifo))}, description: "Native row shell", background: true });\n` +
  `const h = await tools.shell.handle(s.id);\n` +
  `const k = await h.kill();\n` +
  `console.log("NATIVE_STOP=" + JSON.stringify([s.id, k.state]))`

export const nativeRowStuck: Scenario = {
  name: "native-row-stuck",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/orchestrate/", "cmd/orchestrate/", "mods/subagents/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const fifo = (name: string) => `${scratch.dir}/${name}.fifo`
    const names = ["wait-turn", "wait-live", "stop-handle", "killed-outside"]
    yield* Effect.forEach(names, (name) => exec("fifo", "/usr/bin/mkfifo", [fifo(name)], { cwd: scratch.dir, env: {} }), { discard: true })
    const release = (fifoPath: string) =>
      fs.writeFileString(fifoPath, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "release", reason: String(cause) })))

    // 1. The child waits on its shell, its cell's bound answers "still running", it says its answer, and the command ends
    // after it. The cell runs on, so the child itself is held running at its turn's end (mods/wake/opencode/held.ts).
    const one = yield* startChild(server, `${kernelCall(waiting(fifo("wait-turn")))}\nverify: say ${WORD}`, "Native row wait turn")
    const up1 = yield* until(running(fifo("wait-turn")), (up) => up, 20_000)
    const waits1 = yield* until(Effect.zip(context(server, one.child), server.get("/api/session/active")), ([text, active]) => plain(text).includes(`"text":"${WORD}"`) && aloneIn(active, one.child), 30_000)
    const quiet1 = yield* Effect.map(Effect.zip(context(server, one.parent), running(fifo("wait-turn"))), ([text, up]) => waits1.held && up && reportsOf(text, one.child) === 0)
    yield* release(fifo("wait-turn"))
    const heard1 = yield* hears(server, one.parent, one.child)

    // 2. The command ends while the child's cell still waits on it (the wait sees the end), then the turn ends.
    const two = yield* startChild(server, `${kernelCall(waiting(fifo("wait-live")))}\nverify: say ${WORD}`, "Native row wait live")
    const up2 = yield* until(running(fifo("wait-live")), (up) => up, 20_000)
    yield* release(fifo("wait-live"))
    const heard2 = yield* hears(server, two.parent, two.child)

    // 3. The child stops the shell's handle itself, then ends its turn.
    const three = yield* startChild(server, `${kernelCall(stopping(fifo("stop-handle")))}\nverify: say ${WORD}`, "Native row stop handle")
    const heard3 = yield* hears(server, three.parent, three.child)

    // 4. The child starts its shell and ends its turn; another script kills the command.
    const four = yield* startChild(server, `${kernelCall(starting(fifo("killed-outside")))}\nverify: say ${WORD}`, "Native row killed outside")
    const up4 = yield* until(running(fifo("killed-outside")), (up) => up, 20_000)
    const quiet4 = yield* onceSettled(server, Effect.zip(context(server, four.parent), running(fifo("killed-outside"))), ([text, up]) => up && reportsOf(text, four.child) === 0, 30_000)
    const pid = yield* pidOf(fifo("killed-outside"))
    yield* Option.match(Option.fromUndefinedOr(pid), { onNone: () => Effect.void, onSome: (each) => Effect.try(() => process.kill(each, "SIGKILL")).pipe(Effect.ignore) })
    const heard4 = yield* hears(server, four.parent, four.child)

    // 5. The child starts a shell that outlives its turn and ends its turn with a final answer: the law's order. The
    // hand-back is withheld while that shell lives (subagent-report.ts prepare), and nothing but its end releases it.
    // The parent is told once, in its inbox and without a report or a wake, that the child waits on it (subagent-report.ts
    // tellWaiting), so a command nothing ends cannot leave it silent; its next turn reads that.
    const five = yield* startChild(server, `${kernelCall(startingCommand(LONG))}\nverify: say ${WORD}`, "Native row outlives")
    const up5 = yield* until(longRunning, (up) => up, 20_000)
    // The child's turn ends with its final answer, its shell still running.
    const ended5 = yield* until(context(server, five.child), (text) => plain(text).includes(WORD), 20_000)
    // The law: the parent's inbox holds exactly one notice that the child ended its turn waiting on its shell, and the
    // parent's own text carries no report of it and no notice: nothing woke it.
    const told5 = yield* until(inbox(server, five.parent), (text) => waitingTold(text) > 0, 15_000)
    const once5 = yield* onceSettled(server, inbox(server, five.parent), (text) => waitingTold(text) === 1, 15_000)
    const quiet5 = yield* onceSettled(server, Effect.zip(context(server, five.parent), longRunning), ([text, up]) => up && reportsOf(text, five.child) === 0 && !plain(text).includes("ended its turn"), 20_000)
    // The host's shell registry, which the row reads, still lists a running shell of the child (its only one).
    const registry5 = yield* server.get("/api/shell")
    const listed5 = registry5.includes(five.child)
    // The command ends: the withheld report comes, so the shell's end is what releases it.
    const pid5 = yield* longPid
    yield* Option.match(Option.fromUndefinedOr(pid5), { onNone: () => Effect.void, onSome: (each) => Effect.try(() => process.kill(each, "SIGKILL")).pipe(Effect.ignore) })
    const heard5 = yield* hears(server, five.parent, five.child)

    const said = (name: string, child: string, heard: { heard: boolean; reports: number; states: ReadonlyArray<string> }) =>
      `${name}: ${child || "no child"}, ${VERDICTS[Number(heard.heard)]}, ${heard.reports} report(s) (${heard.states.join(",")})`

    return outcomeOf(
      [
        [one.child.startsWith("ses_") && up1.held, `the child starts its shell (${Option.getOrElse(Option.fromNullishOr(one.child), () => "none")})`],
        [quiet1, "it says its answer with its cell and the shell running: it alone still runs, and its parent has no report yet"],
        [heard1.heard && heard1.reports === 1, `the command ending after its turn reaches it once (${said("wait-turn", one.child, heard1)})`],
        [up2.held && heard2.heard && heard2.reports === 1, `a command that ends while the cell waits reaches it once (${said("wait-live", two.child, heard2)})`],
        [heard3.heard && heard3.reports === 1, `a handle the child stops still leaves one report (${said("stop-handle", three.child, heard3)})`],
        [up4.held && quiet4.held, "the child's turn ends with its shell running and no report yet (killed outside)"],
        [heard4.heard && heard4.reports === 1, `a command another script kills reaches it once (${said("killed-outside", four.child, heard4)})`],
        [up5.held && ended5.held, `the child starts a shell that outlives its turn, and ends its turn with its answer (${five.child || "no child"})`],
        [told5.held && once5.held, `the parent's inbox holds one notice of the child waiting on its shell, once (${waitingTold(once5.value)} notice(s), ${NAMED[Number(waitingOf(once5.value, five.child))]} it)`],
        [quiet5.held, `nothing woke the parent: no report and no notice in its own text while the shell lives (${reportsOf(quiet5.value[0], five.child)} report(s))`],
        [listed5, `the host's shell registry still lists a running shell of it, so its row reads running (${LISTED[Number(listed5)]})`],
        [heard5.heard && heard5.reports === 1, `the shell's end releases the withheld report (${said("outlives", five.child, heard5)})`],
      ],
      [...names, "outlives"].map((name) => `note: ${name} fifo ${fifo(name)}`),
    )
  }),
}
