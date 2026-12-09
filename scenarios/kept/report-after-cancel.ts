// Fork (report after cancel), scratch scenario: a child interrupted directly while its background shell runs reports
// cancelled once; then A3 (a new prompt answered while that shell runs, the shell ending after), A4 (the shell ending
// inside the new prompt's turn) or B (a restart by handoff before the shell ends). A3 and A4: one more report, completed,
// carrying the answer the child gave in that period (A3: its answer to the new prompt, given while the shell still ran,
// not only what the shell's end drew after it), and the shell's end told to the child once. B: no further report, and
// the end told once. The sim answers the newest input, so in A4 the notice that lands mid-turn replaces the prompt's
// own say: its shell prints the word the turn then says.
import { Effect, FileSystem, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, exec } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const blocked = (fifo: string) => `cat ${fifo}`
const running = (fifo: string) => Effect.sync(() => table().filter((proc) => proc.args === blocked(fifo)).length > 0)
const states = (text: string, child: string) =>
  [...plain(text).matchAll(/<background-result kind="subagent" sessionID="([^"]+)" state="([a-z]+)"/g)].flatMap((found) => Option.toArray(Option.filter(Option.fromUndefinedOr(found[2]), () => found[1] === child)))
const endNotices = (text: string, command: string) =>
  [...plain(text).matchAll(/<background-result kind="shell"[^>]*>/g)].filter((found) => found[0].includes(`command="${command}"`)).length
const SERVICE = { ...DEFAULT_KNOBS, service: true }
/** The body of the parent's first completed report on `child`, or the empty string. */
const completedBody = (text: string, child: string) =>
  Option.getOrElse(Option.fromUndefinedOr(new RegExp(`<background-result kind="subagent" sessionID="${child}" state="completed"[^>]*>([\\s\\S]*?)</background-result>`).exec(plain(text))?.[1]), () => "")
/** The word the child says in the period after its cancel, which its completed report carries: none in B. */
const WORD = { a3: Option.some("A3_NEW_SAID"), a4: Option.some("A4_NEW_SAID"), b: Option.none<string>() } as const
/** The states of the reports the parent is given, in order, by the order driven. */
const WANT = { a3: ["cancelled", "completed"], a4: ["cancelled", "completed"], b: ["cancelled"] } as const

const afterCancel = (order: "a3" | "a4" | "b"): Scenario => ({
  name: `report-after-cancel-${order}`,
  covers: ["mods/kernel/", "mods/subagents/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    yield* server.restart(SERVICE)
    const fs = yield* FileSystem.FileSystem
    const write = (file: string, step: string) => fs.writeFileString(file, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step, reason: String(cause) })))
    const fifo = `${scratch.dir}/shell.fifo`
    const holder = `${scratch.dir}/turn.fifo`
    const later = `${scratch.dir}/later.fifo`
    for (const each of [fifo, holder, later]) yield* exec("fifo", "/usr/bin/mkfifo", [each], { cwd: scratch.dir, env: {} })
    const command = `${blocked(fifo)}; echo CANCEL_SHELL_DONE${Option.getOrElse(Option.map(Option.filter(WORD[order], () => order === "a4"), (word) => `; echo 'verify: say ${word}'`), () => "")}`
    const parent = yield* session(server)
    const start = kernelCall(`const s = await tools.shell({ command: ${quote(command)}, description: "Cancel sleeper", background: true }); console.log("SHELL=" + s.id)`)
    const hold = kernelCall(`await tools.shell({ command: ${quote(blocked(holder))}, description: "Turn holder" }); console.log("HELD")`)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Cancel child", prompt: ${quote([start, hold, "verify: say FIRST_SAID"].join("\n"))} }).then((h) => h.sessionID)`), "START")
    const child = Option.getOrElse(started, () => "")
    const held = yield* until(Effect.zip(running(fifo), running(holder)), ([a, b]) => a && b, 60_000)
    yield* server.post(`/api/session/${child}/interrupt`, {})
    const cancelled = yield* until(context(server, parent), (text) => states(text, child).includes("cancelled"), 60_000)
    const first = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) === 1)
    const shellLive = yield* running(fifo)
    if (order === "a3") {
      yield* prompt(server, child, "verify: say A3_NEW_SAID")
      yield* until(context(server, child), (text) => plain(text).split("A3_NEW_SAID").length > 2, 60_000)
      yield* onceSettled(server, Effect.void, () => true)
      yield* write(fifo, "end the shell")
    } else if (order === "a4") {
      yield* prompt(server, child, `${kernelCall(`await tools.shell({ command: ${quote(blocked(later))}, description: "Later holder" }); console.log("LATER")`)}\nverify: say A4_NEW_SAID`)
      yield* until(running(later), (up) => up, 60_000)
      yield* write(fifo, "end the shell")
      yield* until(running(fifo), (up) => !up, 30_000)
      yield* write(later, "let the turn go")
    } else {
      yield* server.handOff(SERVICE)
      yield* onceSettled(server, Effect.void, () => true)
      yield* write(fifo, "end the shell")
    }
    const told = yield* until(context(server, child), (text) => endNotices(text, command) > 0, 90_000)
    const want = WANT[order]
    const after = yield* onceSettled(server, Effect.zip(context(server, child), context(server, parent)), ([, text]) => states(text, child).length === want.length)
    const [childText, parentText] = after.value
    const got = states(parentText, child)
    return outcomeOf([
      [child.startsWith("ses_") && held.held, "the child's background shell and its turn holder run"],
      [cancelled.held && first.held && shellLive, "the interrupt gives one cancelled report while the shell still runs"],
      [told.held && endNotices(childText, command) === 1, `the shell's end is told to the child once (${endNotices(childText, command)})`],
      [got.join(",") === want.join(","), `the parent's reports are ${want.join(", ")} (${got.join(", ")})`],
      [!plain(parentText).includes("Subagent completed without a text response"), "no report is empty"],
      ...Option.toArray(Option.map(WORD[order], (word): readonly [boolean, string] => [completedBody(parentText, child).includes(word), `the completed report carries the child's answer ${word} (${completedBody(parentText, child).trim().slice(0, 200)})`])),
    ], [`note: the child's session ends: ${plain(childText).slice(-2000)}`, `note: the parent's session ends: ${plain(parentText).slice(-1500)}`])
  }),
})

export const reportAfterCancelA3 = afterCancel("a3")
export const reportAfterCancelA4 = afterCancel("a4")
export const reportAfterCancelB = afterCancel("b")
