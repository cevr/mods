// A root's shell that outlasts the hold answers its running handle there, uncut: the code after it runs, its output
// so far shows its last line, the kernel keeps its closures, and a later cell reads its end. A call that never answers
// and has no limit of its own (a fetch from a server that never replies) is held there too (kernel-never-stalls row 2):
// uncut, the cell is given back with its live handle, and the handle cancels. The scenario
// server's wait (KERNEL_WAIT_MS, 4 s) is below the 10 s hold, so the hold here is the cell's whole wait: the shell's
// answer and the bound fall together, and the answer is in first.
import { Effect, Option } from "effect"
import { cell, context, kernelCall, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

const LAST = "LASTLINE_CUT_4"

export const cutCell: Scenario = {
  name: "cut-cell",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "mods/cache/", "cmd/cache/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const id = yield* session(server)
    const command = `echo ${LAST}; sleep 6`
    // Printed after the await: seen only when the cell went on past the shell.
    const shell = `tools.shell({ command: ${quote(command)}, description: "Held shell" }).then((s) => [s.state, s.id, s.output.includes(${quote(LAST)})].join(" "))`
    const held = Option.getOrElse(yield* cell(server, id, `const keep = () => "KEPT"; ${printed("HELD", shell)}`, "HELD"), () => "none")
    const shellId = Option.getOrElse(Option.fromNullishOr(/sh_\S+/.exec(held)?.[0]), () => "")
    const end = `tools.shell.handle(${quote(shellId)}).then(async (h) => { for (let i = 0; i < 4 && h.state === "running"; i++) await h.wait(); return [h.state, h.exitCode, keep()].join(" ") })`
    const ended = Option.getOrElse(yield* cell(server, id, printed("ENDED", end), "ENDED"), () => "none")
    // A fetch the cell's own server never answers: no limit of its own, so the hold gives the cell back with its handle.
    const hung = `const hung = Bun.serve({ port: 0, fetch: () => new Promise(() => {}) }); ${printed("HUNG", 'tools.webfetch({ url: "http://127.0.0.1:" + hung.port + "/", format: "text" })')}`
    yield* prompt(server, id, `${kernelCall(hung)}\nverify: say HUNG_SAID`)
    const cut = yield* until(context(server, id), (text) => /webfetch → h_[A-Za-z0-9_-]+/.test(plain(text)) && plain(text).includes("[still running"), 60_000)
    const handle = Option.getOrElse(Option.fromNullishOr(/webfetch → (h_[A-Za-z0-9_-]+)/.exec(plain(cut.value))?.[1]), () => "")
    const cancelled = yield* cell(server, id, printed("CANCEL", `tools.handles.cancel(${quote(handle)})`), "CANCEL")
    return outcomeOf([
      [held.startsWith("running sh_") && held.endsWith(" true"), `the shell answers its running handle at the hold, uncut, with its last line in its output (${held})`],
      [ended === "exited 0 KEPT", `a later cell reads the shell's end, and the kernel kept its closure (${ended})`],
      [cut.held && handle !== "" && !plain(cut.value).includes("[cut:"), `a call with no limit of its own is given back at the hold, uncut, as a live handle (${handle || "none"})`],
      [Option.isSome(cancelled) && !Option.getOrElse(cancelled, () => "").startsWith("ERR"), `the handle cancels (${Option.getOrElse(cancelled, () => "no answer").slice(0, 200)})`],
    ])
  }),
}
