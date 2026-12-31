// A root's cell whose shell outlasts the hold is given back there with its live handle, uncut, and runs on
// (mods/kernel/CELL-OUTLIVES-TURN.md): the code after the shell runs, its output shows the shell's last line, the kernel
// keeps its closures, and a later cell reads the shell's end. A cell on a call that never answers and has no limit of its
// own (the fixture's `held_call`, whose page no one answers) is given back the same way, and its handle cancels it. The scenario server's wait
// (KERNEL_WAIT_MS, 4 s) is below the 10 s hold, so the hold here is the cell's whole wait.
import { Effect, Fiber, Option } from "effect"
import { cell, context, keptOf, kernelCall, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const LAST = "LASTLINE_CUT_4"

export const cutCell: Scenario = {
  name: "cut-cell",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "mods/cache/", "cmd/cache/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const page = yield* gate
    return yield* Effect.gen(function* () {
      yield* server.restart({ ...DEFAULT_KNOBS, heldCall: true })
      const id = yield* session(server)
      const command = `echo ${LAST}; curl -s ${page.url("shell")} > /dev/null`
      // Printed after the await: seen only when the cell went on past the shell.
      const shell = `tools.shell({ command: ${quote(command)}, description: "Held shell" }).then((s) => [s.state, s.id, s.output.includes(${quote(LAST)})].join(" "))`
      const going = yield* Effect.forkChild(cell(server, id, `const keep = () => "KEPT"; ${printed("HELD", shell)}`, "HELD"))
      // The shell runs until the cell was given back at the hold: only then does the scenario let it end.
      const heldBy = Option.getOrElse(keptOf((yield* until(context(server, id), (text) => Option.isSome(keptOf(text, "HELD")), 60_000)).value, "HELD"), () => "")
      yield* page.open("shell")
      const held = Option.getOrElse(yield* Fiber.join(going), () => "none")
      const shellId = Option.getOrElse(Option.fromNullishOr(/sh_\S+/.exec(held)?.[0]), () => "")
      const end = `tools.shell.handle(${quote(shellId)}).then(async (h) => { for (let i = 0; i < 4 && h.state === "running"; i++) await h.wait(); return [h.state, h.exitCode, keep()].join(" ") })`
      const ended = Option.getOrElse(yield* cell(server, id, printed("ENDED", end), "ENDED"), () => "none")
      // A page never answered while the cell waits: no limit of its own, so the hold gives the cell back with its handle.
      const hung = printed("HUNG", `tools.held_call({ page: ${quote(page.url("hung"))} })`)
      yield* prompt(server, id, `${kernelCall(hung)}\nverify: say HUNG_SAID`)
      const cut = yield* until(context(server, id), (text) => Option.isSome(keptOf(text, "HUNG")), 60_000)
      const handle = Option.getOrElse(keptOf(cut.value, "HUNG"), () => "")
      const cancelled = yield* cell(server, id, printed("CANCEL", `tools.handles.cancel(${quote(handle)})`), "CANCEL")
      return outcomeOf([
        [heldBy !== "" && held.startsWith("exited sh_") && held.endsWith(" true"), `the shell's cell is given back at the hold with its live handle, uncut, and runs on with the shell's last line (${heldBy || "no handle"}: ${held})`],
        [ended === "exited 0 KEPT", `a later cell reads the shell's end, and the kernel kept its closure (${ended})`],
        [cut.held && handle !== "" && !plain(cut.value).includes("[cut:"), `a call with no limit of its own is given back at the hold, uncut, as a live handle (${handle || "none"})`],
        [Option.getOrElse(cancelled, () => "").includes('"cancelled":true'), `the handle cancels (${Option.getOrElse(cancelled, () => "no answer").slice(0, 200)})`],
      ])
      // The page answers whatever still asks for it, so its server can close.
    }).pipe(Effect.ensuring(page.open("shell")), Effect.ensuring(page.open("hung")), Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
