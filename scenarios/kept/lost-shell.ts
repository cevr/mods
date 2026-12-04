// A shell a cell kept running when its server went is stopped when the server comes back, and its session is told
// once: one `lost at` letter naming the handle, and none more after another restart.
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { context, onceSettled, kernelCall, plain, prompt, quote, session, until } from "../runner/drive.ts"
import { exitOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const SLEEP = "sleep 913"

/** The letters in session text that report `handle` lost. */
export const lostLetters = (text: string, handle: string) => [...plain(text).matchAll(/- (h_[A-Za-z0-9_-]+) call shell [^\n]*lost at/g)].filter((found) => found[1] === handle).length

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
    yield* prompt(server, id, `${kernelCall(`await tools.shell({ command: ${quote(`${SLEEP}; exit 5`)}, description: "Kept sleeper" })`)}\nverify: say LOST_SAID`)
    const cut = yield* until(context(server, id), (text) => /shell → h_/.test(plain(text)) && text.split("LOST_SAID").length > 2, 60_000)
    const handle = Option.getOrElse(Option.fromNullishOr(/shell → (h_[A-Za-z0-9_-]+)/.exec(plain(cut.value))?.[1]), () => "")
    const before = yield* sleepers
    yield* server.restart(DEFAULT_KNOBS)
    const told = yield* until(context(server, id), (text) => lostLetters(text, handle) > 0, 60_000)
    // The sleepers' own exits, awaited (kit.ts `exitOf`), then the table read once.
    yield* exitOf(before.map((line) => Number(line.split(" ")[0])), 15_000)
    const after = yield* sleepers
    yield* server.restart(DEFAULT_KNOBS)
    const again = yield* onceSettled(server, context(server, id), (text) => lostLetters(text, handle) <= 1)
    const letters = lostLetters(again.value, handle)
    return outcomeOf([
      [cut.held && handle !== "" && before.length > 0, `the cell keeps its shell as a handle (${handle || "none"}, running: ${before.join("; ")})`],
      [told.held, "after the restart its session is told the shell was lost"],
      [after.length === 0, `the shell is stopped (left: ${after.join("; ") || "none"})`],
      [letters === 1, `one letter, and none more after a second restart (${letters})`],
    ])
  }),
}
