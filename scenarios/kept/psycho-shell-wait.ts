// Every way a cell waits for a shell, on psychoscript and on Bun (the reference), on the scratch server whose cells
// wait 4 s (KERNEL_WAIT_MS): a run and a wait under and past that bound, the handle from `.handle` and from
// `tools.start`, `wait(ms)` and `wait()`, refresh then wait, a wait in a later cell, four waits at once, a wait started
// in one cell and awaited in the next, a wait after a server restart, and a shell behind a subagent's turn. The law: a
// wait answers only when the command exited (its exit code present), or it says in words that it did not: a lost handle
// or a second look is an error with its words. A cell outlives its turn, so a run and a wait past the bound end with the
// command, never before it, the cell running on meanwhile. Never a silent early return, which is how a wait could read as
// done while four heavy runs went on at once.
import { Effect, Option, Schema } from "effect"
import { cell, context, kernelCall, marked, printed, quote, session, SIM, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, PSYCHO_AGENT, type Server } from "../runner/server.ts"

type Gate = Effect.Success<typeof gate>
const KNOBS = { ...DEFAULT_KNOBS, kernel: "psycho-agent" } as const

/** A handle's state in a few fields, and the ms since `t0` (a global each cell sets). */
const SUM = "globalThis.sum = (h) => JSON.stringify({ s: h.state, x: h.exitCode, ms: Date.now() - t0, note: h.note, timedOut: h.timedOut, bg: h.backgrounded, out: String(h.output ?? '').trim().slice(-40) })"
const T0 = "globalThis.t0 = Date.now()"

const run = (server: Server, id: string, mark: string, body: string) =>
  Effect.map(cell(server, id, `${T0}; ${printed(mark, body)}`, mark, 90_000), (answer) => Option.getOrElse(answer, () => "(none)"))

/** The cases; `hold` is a command that runs until the scenario opens its gate (kit.ts), once BGMS answered. */
const casesOf = (hold: string): ReadonlyArray<readonly [string, string]> => [
  ["SUMDEF", "(() => { " + SUM + "; return 'ok' })()"],
  ["FGUNDER", "tools.shell({ command: 'sleep 1; echo U' }).then(sum)"],
  ["FGPAST", "tools.shell({ command: 'sleep 6; echo P' }).then((h) => { globalThis.fg = h; return sum(h) })"],
  ["LATERWAIT", "fg.wait().then(sum)"],
  ["DOTHANDLE", "(async () => { const h = await tools.shell({ command: 'sleep 6; echo H' }).handle; globalThis.dh = h; return JSON.stringify({ keys: Object.keys(h), id: h.id, state: h.state }) })()"],
  ["DOTHANDLEWAIT", "(async () => { const w = await dh.wait(); return JSON.stringify(w && typeof w === 'object' ? { id: w.id, state: w.state, disposition: w.disposition, s: w.value?.state ?? w.state, x: w.value?.exitCode ?? w.exitCode, ms: Date.now() - t0 } : w) })()"],
  ["STARTED", "(async () => { try { const h = await tools.start.shell({ command: 'sleep 6; echo S' }); return 'value ' + JSON.stringify({ id: h.id, state: h.state }) } catch (e) { globalThis.se = e; return 'threw ' + e.name + ': ' + e.message.slice(0, 120) + ' handle=' + (e.handle ? e.handle.id : 'none') } })()"],
  ["BGMS", `tools.shell({ command: '${hold}; echo M', background: true }).then(async (h) => { globalThis.bm = h; return sum(await h.wait(500)) })`],
  ["BGNOARG", "bm.wait().then(sum)"],
  ["REFRESHWAIT", "tools.shell({ command: 'sleep 3; echo R', background: true }).then(async (h) => { await h.refresh(); return sum(await h.wait()) })"],
  ["SAMECELLPAST", "tools.shell({ command: 'sleep 6; echo C', background: true }).then(async (h) => { globalThis.sc = h; return sum(await h.wait()) })"],
  ["ALLUNDER", "Promise.all([1, 2, 3, 2].map((n) => tools.shell({ command: 'sleep ' + n + '; echo A' + n, background: true }))).then((hs) => Promise.all(hs.map((h) => h.wait()))).then((ws) => ws.map(sum).join(' | '))"],
  ["ALLPAST", "Promise.all([6, 7, 6, 7].map((n) => tools.shell({ command: 'sleep ' + n + '; echo B' + n, background: true }))).then((hs) => { globalThis.four = hs; return Promise.all(hs.map((h) => h.wait())) }).then((ws) => ws.map(sum).join(' | '))"],
  ["ALLLATER", "Promise.all(four.map((h) => h.wait())).then((ws) => ws.map(sum).join(' | '))"],
  ["PENDSTART", "tools.shell({ command: 'sleep 8; echo Q', background: true }).then((h) => { globalThis.pq = h; globalThis.pw = h.wait(); return 'started ' + h.id })"],
  ["PENDAWAIT", "pw.then(sum)"],
]

/** The answer `text` parsed as summaries (`SUM`, several joined by " | "), or none. */
const Summary = Schema.fromJsonString(Schema.Struct({ s: Schema.optionalKey(Schema.String), x: Schema.optionalKey(Schema.Number), ms: Schema.optionalKey(Schema.Number), note: Schema.optionalKey(Schema.String) }))
const decodeSummary = Schema.decodeUnknownOption(Summary)
const parsed = (text: string): ReadonlyArray<Schema.Schema.Type<typeof Summary>> => Option.getOrElse(Option.all(text.split(" | ").map((each) => decodeSummary(each))), () => [])

/** Ended with its exit code. */
const ended = (text: string) => parsed(text).length > 0 && parsed(text).every((each) => each.s === "exited" && each.x === 0)
/** Ended with its exit code, no sooner than its command of at least `ms` could end. */
const endedAfter = (text: string, ms: number) => ended(text) && parsed(text).every((each) => (each.ms ?? 0) >= ms)
/** Still running, and says so. */
const saysRunning = (text: string) => parsed(text).length > 0 && parsed(text).every((each) => each.s === "running" && String(each.note).startsWith("still running"))
/** Ended, or says in words that it did not. */
const lawful = (text: string) => ended(text) || saysRunning(text) || /^(ERR|threw) .*\S/.test(text)

const laws = (out: Record<string, Record<string, string>>, after: Record<string, string>, sub: Record<string, string>): ReadonlyArray<readonly [boolean, string]> =>
  Object.entries(out).flatMap(([engine, got]) => [
    [["FGUNDER", "LATERWAIT", "DOTHANDLEWAIT", "REFRESHWAIT", "ALLUNDER", "ALLLATER"].every((mark) => ended(got[mark] ?? "")), `${engine}: each wait within the bound, or in a later cell, answers the command's end with its exit code (${["FGUNDER", "LATERWAIT", "DOTHANDLEWAIT", "REFRESHWAIT", "ALLUNDER", "ALLLATER"].map((mark) => `${mark} ${got[mark]}`).join("; ")})`] as const,
    [["FGPAST", "SAMECELLPAST", "ALLPAST"].every((mark) => endedAfter(got[mark] ?? "", 6_000)), `${engine}: a run and a wait past the bound, alone or four at once, answer the command's end and no sooner (${["FGPAST", "SAMECELLPAST", "ALLPAST"].map((mark) => `${mark} ${got[mark]}`).join("; ")})`] as const,
    [parsed(got.BGMS ?? "")[0]?.s === "running" && lawful(got.BGNOARG ?? ""), `${engine}: wait(500) answers running at its own limit, and the next wait() ends or says it did not (BGMS ${got.BGMS}; BGNOARG ${got.BGNOARG})`] as const,
    [lawful(got.PENDAWAIT ?? ""), `${engine}: a wait started in one cell and awaited in the next ends, or says it did not (${got.PENDAWAIT})`] as const,
    [(after[engine] ?? "").startsWith("threw ") && (after[engine] ?? "").includes("sh_"), `${engine}: after a restart, the shell's wait fails naming it (${after[engine]})`] as const,
    [/^exited\/undefined then exited\/0\/undefined/.test(sub[engine] ?? ""), `${engine}: a subagent's shell past its bound answers the command's end, and a wait after it its exit code (${sub[engine]})`] as const,
  ])

/** The cases on one engine's session, in order. */
const cases = (server: Server, page: Gate, engine: string, id: string) =>
  Effect.gen(function* () {
    const got: Record<string, string> = {}
    for (const [mark, body] of casesOf(`curl -s ${page.url(engine)}`)) {
      got[mark] = yield* run(server, id, engine.slice(0, 1).toUpperCase() + mark, body)
      // The wait at its own limit answered while the command runs: only now may it end.
      if (mark === "BGMS") yield* page.open(engine)
    }
    return got
  })

export const psychoShellWait: Scenario = {
  name: "psycho-shell-wait",
  covers: ["mods/kernel/", "cmd/kernel/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const page = yield* gate
    return yield* Effect.gen(function* () {
      yield* server.restart(KNOBS)
      const ids = { psycho: yield* session(server, SIM, PSYCHO_AGENT), bun: yield* session(server) }
      // A shell bound before a restart, waited on after it: it runs until the restart ends it, however long the other
      // engine's cases take.
      const bind = `tools.shell({ command: 'curl -s ${page.url("bound")}', background: true }).then((h) => { globalThis.rs = h; return h.state })`
      // The engines side by side, each session's cells one after another.
      const each = (engine: "psycho" | "bun", mark: string) =>
        Effect.gen(function* () {
          const got = yield* cases(server, page, engine, ids[engine])
          return { got, bound: yield* run(server, ids[engine], `${mark}RSBIND`, bind) }
        })
      const [p, b] = yield* Effect.all([each("psycho", "P"), each("bun", "B")], { concurrency: 2 })
      const out = { psycho: p.got, bun: b.got }
      const bound = { psycho: p.bound, bun: b.bound }
      yield* server.restart(KNOBS)
      const waitAfter = "(async () => { try { const h = typeof rs.wait === 'function' ? rs : await tools.shell.handle(rs.id); return sum(await h.wait()) } catch (e) { return 'threw ' + e.name + ': ' + e.message.slice(0, 160) } })()"
      const [afterP, afterB] = yield* Effect.all([run(server, ids.psycho, "PRSAFTER", `(${SUM}, ${waitAfter})`), run(server, ids.bun, "BRSAFTER", `(${SUM}, ${waitAfter})`)], { concurrency: 2 })
      const after = { psycho: afterP, bun: afterB }
      // A shell behind a subagent turn: the child's cell runs a shell past its bound and waits on it.
      const child = "const t0 = Date.now(); const h = await tools.shell({ command: 'sleep 6; echo K' }); const a = h.state + '/' + h.note; let b; try { await h.wait(); b = h.state + '/' + h.exitCode + '/' + h.note } catch (e) { b = 'threw ' + e.message.slice(0, 40) }; console.log('CHILD' + 'W=' + a + ' then ' + b)"
      const spawn = (agent: string) => `tools.subagent({ agent: ${quote(agent)}, model: "sim/sim-model", description: "Probe", prompt: ${quote(kernelCall(child) + "\nverify: say SUBDONE")} }).then((s) => s.sessionID)`
      // The child's cell prints its line in the child's own session (its mark written apart, so the prompt never holds it).
      const kid = (id: string, mark: string, agent: string) =>
        Effect.gen(function* () {
          const child = yield* run(server, id, `${mark}SPAWN`, spawn(agent))
          const seen = yield* Effect.option(until(context(server, child), (text) => Option.isSome(marked(text, "CHILDW")), 45_000))
          return Option.getOrElse(Option.flatMap(seen, (text) => marked(text.value, "CHILDW")), () => `(none from ${child})`)
        })
      const [subP, subB] = yield* Effect.all([kid(ids.psycho, "PSUB", "worker"), kid(ids.bun, "BSUB", "general")], { concurrency: 2 })
      const sub = { psycho: subP, bun: subB }
      const notes = [
        ...Object.entries(out).flatMap(([engine, got]) => Object.entries(got).map(([mark, text]) => `${engine} ${mark}: ${text}`)),
        ...Object.entries({ bound, after, sub }).flatMap(([what, byEngine]) => Object.entries(byEngine).map(([engine, text]) => `${engine} ${what}: ${text}`)),
      ]
      return outcomeOf(laws(out, after, sub), notes)
    }).pipe(Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
