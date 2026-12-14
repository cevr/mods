// psychoscript for all, end to end on the scratch server with the kernel's options as every host installs them
// (Knobs.kernel `installed`: scripts/daily.ts `kernelEntry`). A root started before the switch, on Bun (the runner's
// Bun-for-all start stands in for the base install, which wrote the same engine store), keeps Bun across it with its
// binding and no notice, and the subagent it starts after the switch runs psychoscript. A new root of each role
// family (an orchestrator, a verifier, a plain primary) runs psychoscript, and `bun` runs Bun. A psychoscript root
// binds a value and a tool handle, its psychoscript subagent binds its own; after a server restart both bindings
// come back, and the handle whose shell went with the server is named.
import { Effect, Option } from "effect"
import { cell, context, kernelCall, marked, plain, printed, quote, session, SIM, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Knobs, type Server, SIM_OPUS } from "../runner/server.ts"

const INSTALLED: Knobs = { ...DEFAULT_KNOBS, kernel: "installed" }

/** The engine a cell runs on, as the cell sees it: only Bun's has `Bun.spawn`. */
const ENGINE = "(typeof Bun.spawn === 'function' ? 'bun' : 'psychoscript')"

/** A few of the differences (differences.md), as a cell sees them: the subprocess API, Intl, Proxy and Float64Array. */
const PROBE = `[${ENGINE}, typeof Bun.spawn, typeof Intl, typeof Proxy, typeof Float64Array].join(' ')`

/** Runs `code` then prints `expression` after `mark`; answers what it printed, or "(none)". */
const shown = (server: Server, id: string, mark: string, expression: string, code = "") =>
  Effect.map(cell(server, id, [code, printed(mark, expression)].filter((part) => part !== "").join("; "), mark, 90_000), (answer) => Option.getOrElse(answer, () => "(none)"))

/** A subagent's prompt: run `code` printing `expression` after `mark`, then say `<mark>_DONE`. */
const childPrompt = (mark: string, expression: string, code: string) => `${kernelCall(`${code}; ${printed(mark, expression)}`)}\nverify: say ${mark}_DONE`

/** Starts a worker subagent from `id` with `prompt`: its session id, or "(none)". */
const started = (server: Server, id: string, mark: string, prompt: string) =>
  shown(server, id, mark, `tools.subagent(${quote({ agent: "worker", model: "sim/sim-model", description: "Engine probe", prompt })}).then((h) => h.sessionID)`)

/** What `mark` printed in session `id`, waited for. */
const printedIn = (server: Server, id: string, mark: string) =>
  Effect.map(until(context(server, id), (text) => Option.isSome(marked(text, mark)), 90_000), (seen) => Option.getOrElse(marked(seen.value, mark), () => "(none)"))

/** Whether `notes` name binding `name`. */
const names = (notes: ReadonlyArray<string>, name: string) => notes.some((note) => note.includes(`: ${name} (`) || note.includes(`, ${name} (`))

/** The kernel's notes in a session about bindings not restored. */
const notes = (text: string) => [...plain(text).matchAll(/\[(?:new kernel|not kept across restarts)[^\]]*\]/g)].map((found) => found[0])

export const kernelPsychoscriptForAll: Scenario = {
  name: "kernel-psychoscript-for-all",
  covers: ["mods/kernel/", "cmd/kernel/", "scripts/daily.ts", "scenarios/runner/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    return yield* Effect.gen(function* () {
      // Before the switch: a root on Bun, holding a binding.
      yield* server.restart(DEFAULT_KNOBS)
      const old = yield* session(server)
      const before = yield* shown(server, old, "OLDBEFORE", ENGINE, "let held = 41")
      // The switch, as an install makes it.
      yield* server.restart(INSTALLED)
      const oldAfter = yield* shown(server, old, "OLDAFTER", `${ENGINE} + ' ' + (held + 1)`)
      const oldNotes = notes(yield* context(server, old))
      const oldChild = yield* started(server, old, "OLDCHILD", childPrompt("OLDCHILDENGINE", ENGINE, "let probe = 1"))
      const oldChildEngine = yield* printedIn(server, oldChild, "OLDCHILDENGINE")
      // A new root of each role family, and the way back.
      const orchestrator = yield* session(server, SIM, "orchestrator")
      const verifier = yield* session(server, { providerID: "anthropic", id: SIM_OPUS }, "verifier")
      const primary = yield* session(server, SIM, "build")
      const escape = yield* session(server, SIM, "bun")
      const roles = {
        orchestrator: yield* shown(server, orchestrator, "ORCH", PROBE),
        verifier: yield* shown(server, verifier, "VERI", PROBE),
        build: yield* shown(server, primary, "PRIM", PROBE),
        bun: yield* shown(server, escape, "ESC", PROBE),
      }
      // A psychoscript root and its psychoscript subagent, each with a binding; the root with a tool handle too.
      const bound = yield* shown(server, orchestrator, "BOUND", `${ENGINE} + ' ' + kept.n + ' ' + sh.state`, 'let kept = { n: 7 }; const sh = await tools.shell({ command: "true", background: true, description: "Ends at once" })')
      const child = yield* started(server, orchestrator, "CHILD", childPrompt("CHILDENGINE", `${ENGINE} + ' ' + childKept`, "let childKept = 5"))
      const childBound = yield* printedIn(server, child, "CHILDENGINE")
      yield* until(server.get("/api/session/active"), (text) => !text.includes(child), 90_000)
      yield* server.restart(INSTALLED)
      const restored = yield* shown(server, orchestrator, "RESTORED", `${ENGINE} + ' ' + kept.n`)
      const rootNotes = notes(yield* context(server, orchestrator))
      const childRestored = yield* shown(server, child, "CHILDRESTORED", `${ENGINE} + ' ' + childKept`)
      const childNotes = notes(yield* context(server, child))
      return outcomeOf([
        [before === "bun", `before the switch the root runs Bun (${before})`],
        [oldAfter === "bun 42" && oldNotes.length === 0, `after the switch that root still runs Bun, its binding restored, no notice (${oldAfter}; ${oldNotes.join(" / ") || "no notes"})`],
        [oldChildEngine === "psychoscript", `the subagent the Bun root starts after the switch runs psychoscript (${oldChildEngine})`],
        [[roles.orchestrator, roles.verifier, roles.build].every((probe) => probe.startsWith("psychoscript ")), `a new orchestrator, verifier and plain primary root each run psychoscript (orchestrator: ${roles.orchestrator}; verifier: ${roles.verifier}; build: ${roles.build}; bun: ${roles.bun})`],
        [roles.bun.startsWith("bun "), `the bun agent's session runs Bun (${roles.bun})`],
        [/^psychoscript 7 (exited|running)$/.test(bound) && childBound === "psychoscript 5", `a psychoscript root binds a value and a shell handle, its psychoscript subagent its own (${bound}; ${childBound})`],
        [restored === "psychoscript 7" && childRestored === "psychoscript 5", `after a server restart both bindings come back on psychoscript (${restored}; ${childRestored})`],
        [names(rootNotes, "sh") && !names(rootNotes, "kept") && childNotes.length === 0, `the root's note names the shell handle its server took, never the kept value; the child has none (${rootNotes.join(" / ") || "no notes"}; ${childNotes.join(" / ") || "no notes"})`],
      ])
    }).pipe(Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
