// What a root's cell leaves running outlives neither its server nor a restart's word. A cell whose shell is past the hold
// is given back with its live handle, and when the server goes the shell is stopped with it. A host tool's call that has
// no limit of its own (the fixture's `held_call`, whose page no one answers) is kept as a handle its cell ends without.
// When the server comes back after a clean restart, or after it was killed, its session is told once of each that it was
// lost: one `lost at` letter naming the handle, none more after another restart.
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, keptOf, kernelCall, onceSettled, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { exitOf, gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const KNOBS = { ...DEFAULT_KNOBS, heldCall: true } as const
const SLEEP = "sleep 913"

/** The letters in session text that report `handle`, a call of `tool`, lost. */
export const lostLetters = (text: string, handle: string, tool = "held_call") =>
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
    // The scenario's own page (kit.ts `gate`): a call that asks for it stays open past the restarts.
    const page = yield* gate
    return yield* Effect.gen(function* () {
      yield* server.restart(KNOBS)
      const id = yield* session(server)
      yield* prompt(server, id, `${kernelCall(printed("SHELL", `tools.shell({ command: ${quote(`${SLEEP}; exit 5`)}, description: "Held sleeper" })`))}\nverify: say SHELL_SAID`)
      const shell = yield* until(context(server, id), (text) => Option.isSome(keptOf(text, "SHELL")) && text.split("SHELL_SAID").length > 2, 60_000)
      const started = Option.getOrElse(keptOf(shell.value, "SHELL"), () => "")
      const before = yield* sleepers
      /** A held call its cell ends without: its handle, empty when it was not kept. */
      const keep = (name: string) =>
        Effect.map(cell(server, id, printed(name, `tools.held_call({ page: ${quote(page.url("lost"))} }).handle.then((h) => h.state + " " + h.id)`), name), (said) =>
          Option.getOrElse(Option.fromNullishOr(/^running (h_[A-Za-z0-9_-]+)$/.exec(Option.getOrElse(said, () => ""))?.[1]), () => ""))
      const handle = yield* keep("LOST")
      yield* server.restart(KNOBS)
      const told = yield* until(context(server, id), (text) => lostLetters(text, handle) > 0 && lostLetters(text, started, "cell") > 0, 60_000)
      // The sleepers' own exits, awaited (kit.ts `exitOf`), then the table read once.
      yield* exitOf(before.map((line) => Number(line.split(" ")[0])), 15_000)
      const after = yield* sleepers
      yield* server.restart(KNOBS)
      const again = yield* onceSettled(server, context(server, id), (text) => lostLetters(text, handle) <= 1 && lostLetters(text, started, "cell") <= 1)
      const letters = [lostLetters(again.value, handle), lostLetters(again.value, started, "cell")]
      const second = yield* keep("KILLED")
      yield* server.kill("KILL")
      yield* server.restart(KNOBS)
      const killed = yield* until(context(server, id), (text) => lostLetters(text, second) > 0, 60_000)
      yield* server.restart(KNOBS)
      const last = yield* onceSettled(server, context(server, id), (text) => lostLetters(text, second) <= 1)
      const count = lostLetters(last.value, second)
      return outcomeOf([
        [started !== "" && before.length > 0, `the shell's cell is given back at the hold with its live handle, its command running (${started}; ${before.join("; ")})`],
        [handle !== "", `a host tool's call with no limit of its own is kept running as a handle past its cell (${handle || "none"})`],
        [told.held, "after a clean restart its session is told the kept call was lost, and the shell's cell"],
        [after.length === 0, `the shell is stopped with its server (left: ${after.join("; ") || "none"})`],
        [letters.every((each) => each === 1), `one letter for each, and none more after a second restart (${letters.join(", ")})`],
        [killed.held && count === 1, `a call kept when the server is killed is told lost once too, and no more after another restart (${second || "none"}: ${count})`],
      ])
      // The page answers whatever still asks for it, so its server can close.
    }).pipe(Effect.ensuring(page.open("lost")), Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
