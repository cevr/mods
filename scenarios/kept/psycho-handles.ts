// A carried tool handle on the psychoscript engine, end to end on the scratch server (Knobs.kernel `psycho-agent`), beside
// the same on Bun. In a session of each engine a cell binds a shell handle and a subagent handle, and the next cell calls
// their methods: each answers. The server restarts (the shell goes with it; the subagent's session stays). The next
// cell names every handle the agent can no longer use, and each method then either answers or says what happened: never
// an unnamed handle whose method fails, and never a failure without its name and words.
import { Effect, Option } from "effect"
import { cell, context, kernelCall, plain, quote, session, SIM, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, PSYCHO_AGENT, type Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const KNOBS = { ...DEFAULT_KNOBS, kernel: "psycho-agent" } as const

/**
 * Binds `sh` (a shell that has ended) and `sub` (a subagent on the scripted model, its turn held until the scenario
 * opens `url`, kit.ts `gate`), so their states at the end of this cell are the same however long its steps took.
 */
const bind = (url: string) => [
  'const sh = await tools.shell({ command: "true", background: true, description: "Ends at once" })',
  "await sh.wait()",
  `const sub = await tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Probe", prompt: ${quote(`${kernelCall(`await tools.shell({ command: ${quote(`curl -s ${url}`)}, description: "Turn holder" })`)}\nverify: say SUBDONE`)} })`,
  'console.log("SUB" + "=" + sub.sessionID)',
].join("; ")

/** Whether the subagent `bind` started in `id` has ended: its report is in that session. */
const ended = (server: Server, id: string) =>
  until(context(server, id), (text) => Option.exists(Option.fromNullishOr(/SUB=(ses_[A-Za-z0-9]+)/.exec(plain(text))), (found) => reportsOf(text, found[1] ?? "") > 0), 60_000)

/** Each method's answer, joined by " | ": the handle's state, or the failure's name and words. */
const METHODS = [
  "const tried = async (method) => { try { return (await method()).state } catch (error) { return error.name + ': ' + error.message } }",
  "const answers = [await tried(() => sh.refresh()), await tried(() => sub.refresh()), await tried(() => sub.read())].join(' | ')",
].join("; ")

/** Runs `code`, then the methods, as one cell printing `<mark>=<their answers>`; answers the text, or "(none)". */
const shown = (server: Server, id: string, mark: string, code: string) =>
  Effect.map(cell(server, id, `${code}; ${METHODS}; console.log(${quote(mark)} + "=" + answers)`, mark), (answer) => Option.getOrElse(answer, () => "(none)"))

/** The notes in the session's text that name a binding not kept across restarts, or lost by a new kernel. */
const namedLines = (text: string) => [...plain(text).matchAll(/\[(?:not kept across restarts|new kernel); [^\]]*\]|\[not kept across restarts: [^\]]*\]/g)].map((found) => found[0])

/** Whether `notes` name binding `name`. */
const names = (notes: ReadonlyArray<string>, name: string) => notes.some((note) => new RegExp(`[:,] ${name} \\(`).test(note))

/** A method's answer that is a failure without a name or words: what the restart must never give. */
const wordless = (answer: string) => answer.split(" | ").some((each) => /^Error: ?$/.test(each.trim()))

export const psychoHandles: Scenario = {
  name: "psycho-handles",
  covers: ["mods/kernel/", "cmd/kernel/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const page = yield* gate
    return yield* Effect.gen(function* () {
      yield* server.restart(KNOBS)
      const psycho = yield* session(server, SIM, PSYCHO_AGENT)
      const worker = yield* session(server, SIM, "worker")
      const bun = yield* session(server)
      const bound = { psycho: yield* shown(server, psycho, "PBOUND", bind(page.url("sub"))), worker: yield* shown(server, worker, "WBOUND", bind(page.url("sub"))), bun: yield* shown(server, bun, "BBOUND", bind(page.url("sub"))) }
      // Let go now, each subagent ends and reports: the next cell finds it done.
      yield* page.open("sub")
      yield* Effect.forEach([psycho, bun], (id) => ended(server, id))
      const before = { psycho: yield* shown(server, psycho, "PBEFORE", "0"), worker: yield* shown(server, worker, "WBEFORE", "0"), bun: yield* shown(server, bun, "BBEFORE", "0") }
      yield* server.restart(KNOBS)
      const after = { psycho: yield* shown(server, psycho, "PAFTER", "0"), bun: yield* shown(server, bun, "BAFTER", "0") }
      const named = { psycho: namedLines(yield* context(server, psycho)), bun: namedLines(yield* context(server, bun)) }
      const shAfter = (answer: string) => answer.split(" | ")[0] ?? ""
      const refused = "Error: subagents is not a tool here."
      return outcomeOf([
        [/^exited \| running \| running$/.test(bound.psycho) && /^exited \| running \| running$/.test(bound.bun), `each engine binds a shell handle and a subagent handle (psycho: ${bound.psycho}; bun: ${bound.bun})`],
        [before.psycho === "exited | done | done" && before.bun === "exited | done | done", `a cell later, with subagents offered, every method answers on both engines (psycho: ${before.psycho}; bun: ${before.bun})`],
        [before.worker.split(" | ").slice(1).every((each) => each.startsWith(refused)), `a worker's session, offered no subagents tool, reads the named refusal on psychoscript (${before.worker})`],
        [!wordless(after.psycho) && !wordless(after.bun), `after the restart no method fails without its name and words (psycho: ${after.psycho}; bun: ${after.bun})`],
        [shAfter(after.psycho).startsWith("Error: The handle sh_") && shAfter(after.psycho).includes("was lost: its server went"), `psychoscript: the shell's method says it was lost with its server, with its id (${shAfter(after.psycho)})`],
        [names(named.psycho, "sh"), `psychoscript names the shell handle the agent can no longer use (${named.psycho.join(" / ")})`],
        [!names(named.psycho, "sub") && after.psycho.split(" | ").slice(1).every((each) => each === "done"), `psychoscript keeps the subagent handle usable and unnamed (${after.psycho})`],
        [names(named.bun, "sh") && names(named.bun, "sub"), `Bun names both handles, whose methods a restart drops (${named.bun.join(" / ")})`],
      ])
    }).pipe(Effect.ensuring(page.open("sub")), Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
