// What a root's cell leaves running outlives neither its server nor a restart's word. A cell whose shell is past the hold
// is given back with its live handle, and when the server goes the shell is stopped with it. A call that has no
// limit of its own (a question no one answers) is kept as a handle its cell ends without; when the
// server comes back its session is told once that it was lost: one `lost at` letter naming the handle, none more after
// another restart.
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, keptOf, kernelCall, onceSettled, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { exitOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const SLEEP = "sleep 913"

/** The letters in session text that report `handle`, a call of `tool`, lost. */
export const lostLetters = (text: string, handle: string, tool = "question") =>
  [...plain(text).matchAll(new RegExp(`- ((?:h|cont)_[A-Za-z0-9_-]+) call ${tool} [^\\n]*lost at`, "g"))].filter((found) => found[1] === handle).length

/** The shell's processes still running: its `sh -c` and its sleep. */
const sleepers = Effect.sync(() => table().filter((proc) => proc.args === SLEEP || proc.args.endsWith(`-c ${SLEEP}; exit 5`)).map((proc) => `${proc.pid} ${proc.args.slice(0, 80)}`))

export const lostShell: Scenario = {
  name: "lost-shell",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const id = yield* session(server)
    yield* prompt(server, id, `${kernelCall(printed("SHELL", `tools.shell({ command: ${quote(`${SLEEP}; exit 5`)}, description: "Held sleeper" })`))}\nverify: say SHELL_SAID`)
    const shell = yield* until(context(server, id), (text) => Option.isSome(keptOf(text, "SHELL")) && text.split("SHELL_SAID").length > 2, 60_000)
    const started = Option.getOrElse(keptOf(shell.value, "SHELL"), () => "")
    const before = yield* sleepers
    yield* server.restart(DEFAULT_KNOBS)
    const told = yield* until(context(server, id), (text) => lostLetters(text, started, "cell") > 0, 60_000)
    // The sleepers' own exits, awaited (kit.ts `exitOf`), then the table read once.
    yield* exitOf(before.map((line) => Number(line.split(" ")[0])), 15_000)
    const after = yield* sleepers
    const asks = 'tools.question({ questions: [{ question: "Held?", header: "Held", options: [] }] }).handle.then((h) => h.state + " " + h.id)'
    const kept = Option.getOrElse(yield* cell(server, id, printed("LOST", asks), "LOST"), () => "none")
    const handle = Option.getOrElse(Option.fromNullishOr(/^running (h_[A-Za-z0-9_-]+)$/.exec(kept)?.[1]), () => "")
    // A clean stop dismisses an open question, which ends its call: only a server that is killed loses it.
    yield* server.kill("KILL")
    yield* server.restart(DEFAULT_KNOBS)
    const lost = yield* until(context(server, id), (text) => lostLetters(text, handle) > 0, 60_000)
    yield* server.restart(DEFAULT_KNOBS)
    const again = yield* onceSettled(server, context(server, id), (text) => lostLetters(text, handle) <= 1 && lostLetters(text, started, "cell") <= 1)
    const letters = [lostLetters(again.value, started, "cell"), lostLetters(again.value, handle)]
    return outcomeOf([
      [started !== "" && before.length > 0, `the shell's cell is given back at the hold with its live handle, its command running (${started}; ${before.join("; ")})`],
      [handle !== "", `a call with no limit of its own is kept running as a handle past its cell (${kept})`],
      [told.held, "after the restart its session is told the shell's cell was lost"],
      [lost.held, "after the server is killed its session is told the kept call was lost"],
      [after.length === 0, `the shell is stopped with its server (left: ${after.join("; ") || "none"})`],
      [letters.every((each) => each === 1), `one letter for each, and none more after another restart (${letters.join(", ")})`],
    ])
  }),
}
