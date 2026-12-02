// A cell whose shell outlasts the kernel's wait is cut: the call becomes a handle, and the running call's status (due
// 30 s before the short cache lapses) names it with its last line of output. The handle is cancelled after.
import { Effect, Option } from "effect"
import { cell, context, kernelCall, plain, printed, prompt, quote, SIM_SHORT, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

const LAST = "LASTLINE_CUT_4"

export const cutCell: Scenario = {
  name: "cut-cell",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "mods/cache/", "cmd/cache/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const id = yield* session(server, SIM_SHORT)
    const command = `echo ${LAST}; perl -e 'sleep 120'`
    yield* prompt(server, id, `${kernelCall(`await tools.shell({ command: ${quote(command)}, description: "Cut me" })`)}\nverify: say CUT_SAID`)
    const cut = yield* until(context(server, id), (text) => /h_[A-Za-z0-9_-]+/.test(plain(text)) && text.includes("still running"), 60_000)
    const handle = Option.getOrElse(Option.fromNullishOr(/shell → (h_[A-Za-z0-9_-]+)/.exec(plain(cut.value))?.[1]), () => "")
    const status = yield* until(context(server, id), (text) => plain(text).includes("[status: these calls still run") && plain(text).includes(`last: ${LAST}`), 75_000)
    const line = Option.getOrElse(Option.fromNullishOr(new RegExp(`- [^\\n]*${handle}[^\\n]*`).exec(plain(status.value))?.[0]), () => "none")
    const cancelled = yield* cell(server, id, printed("CANCEL", `tools.handles.cancel(${quote(handle)})`), "CANCEL")
    return outcomeOf([
      [cut.held && handle !== "", `the cell is cut and its shell becomes a handle (${handle || "none"})`],
      [status.held, `the status names the running call with its last line ("${line.slice(0, 200)}")`],
      [Option.isSome(cancelled) && !Option.getOrElse(cancelled, () => "").startsWith("ERR"), `the handle cancels (${Option.getOrElse(cancelled, () => "no answer").slice(0, 200)})`],
    ])
  }),
}
