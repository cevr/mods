// What a root's cell leaves running outlives neither its server nor a restart's word. A shell past the hold answers its
// running handle (the host's own shell, sh_), and when the server goes the shell is stopped with it. A call that has no
// limit of its own (a fetch from a server that holds it) is cut at the kernel's wait and kept as a handle; when the
// server comes back its session is told once that it was lost: one `lost at` letter naming the handle, none more after
// another restart.
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { exitOf, gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const SLEEP = "sleep 913"

/** The letters in session text that report `handle`, a call of `tool`, lost. */
export const lostLetters = (text: string, handle: string, tool = "webfetch") =>
  [...plain(text).matchAll(new RegExp(`- (h_[A-Za-z0-9_-]+) call ${tool} [^\\n]*lost at`, "g"))].filter((found) => found[1] === handle).length

/** The shell's processes still running: its `sh -c` and its sleep. */
const sleepers = Effect.sync(() => table().filter((proc) => proc.args === SLEEP || proc.args.endsWith(`-c ${SLEEP}; exit 5`)).map((proc) => `${proc.pid} ${proc.args.slice(0, 80)}`))

export const lostShell: Scenario = {
  name: "lost-shell",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    // The scenario's own held server (kit.ts `gate`): a fetch of it waits, past the kernel's wait and the restart.
    const held = yield* gate
    const id = yield* session(server)
    const started = Option.getOrElse(yield* cell(server, id, printed("SHELL", `tools.shell({ command: ${quote(`${SLEEP}; exit 5`)}, description: "Held sleeper" }).then((s) => s.state + " " + s.id)`), "SHELL"), () => "none")
    const before = yield* sleepers
    yield* prompt(server, id, `${kernelCall(`await tools.webfetch({ url: ${quote(held.url("lost"))}, format: "text" })`)}\nverify: say LOST_SAID`)
    const cut = yield* until(context(server, id), (text) => /webfetch → h_/.test(plain(text)) && text.split("LOST_SAID").length > 2, 60_000)
    const handle = Option.getOrElse(Option.fromNullishOr(/webfetch → (h_[A-Za-z0-9_-]+)/.exec(plain(cut.value))?.[1]), () => "")
    yield* server.restart(DEFAULT_KNOBS)
    const told = yield* until(context(server, id), (text) => lostLetters(text, handle) > 0, 60_000)
    // The sleepers' own exits, awaited (kit.ts `exitOf`), then the table read once.
    yield* exitOf(before.map((line) => Number(line.split(" ")[0])), 15_000)
    const after = yield* sleepers
    yield* server.restart(DEFAULT_KNOBS)
    const again = yield* onceSettled(server, context(server, id), (text) => lostLetters(text, handle) <= 1)
    const letters = lostLetters(again.value, handle)
    // Each request still held is answered, so the held server's scope closes.
    yield* held.open("lost")
    return outcomeOf([
      [started.startsWith("running sh_") && before.length > 0, `the shell answers its running handle at the hold, its command running (${started}; ${before.join("; ")})`],
      [cut.held && handle !== "", `a call with no limit of its own is cut and kept as a handle (${handle || "none"})`],
      [told.held, "after the restart its session is told the kept call was lost"],
      [after.length === 0, `the shell is stopped with its server (left: ${after.join("; ") || "none"})`],
      [letters === 1, `one letter, and none more after a second restart (${letters})`],
    ])
  }),
}
