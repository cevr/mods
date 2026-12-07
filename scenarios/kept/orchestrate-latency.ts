// orchestrate-latency: the root's orchestrate calls answer on the built pair as fast as the ledger allows them to, and
// the rows the ledger wrote still reach the root's records (LV-2b), through kernel cells as a real root calls them.
// Each call's answer time is taken inside its cell, from the tool's call to its answer, and kept in the evidence
// (`<evidence>/orchestrate-latency.tsv`: action, units, ms, the call's start in epoch ms), `LATENCY_SAMPLES` of each
// kind (5 by default): a lane, a verify of one unit and of two, a land, a status.
// Its laws: every call answers inside the cell's hold (none hands back a handle: a call that waits on the ledger's
// writes landing runs past it under load), and after the calls the fold of the root's records gives the very unit
// rows the scratch ledger holds, every field of every row.
import { Array as Arr, Clock, Config, Effect, FileSystem, Option, Predicate, Schema } from "effect"
import { laneNote, lanePathOf } from "../../mods/orchestrate/tools.ts"
import { batchFindingsName, requestName, SPEC } from "../../mods/orchestrate/run-docs.ts"
import { entryOf, jsonOf, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import { LEDGER_BINARY, ledgerStoreIn, ledgerUnits } from "../../tests/ledger.ts"
import { cell, context, quote, session, until } from "../runner/drive.ts"
import { gitEnv, projectOrigin, REPO } from "./project-origin.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Server, SIM_OPUS } from "../runner/server.ts"
import { gate } from "../runner/kit.ts"
import type { ChildProcessSpawner } from "effect/process"

const ORCHESTRATE_SKILL = "orchestrate"
/** The kernel's cell hold: a call still running past it hands back a handle instead of its answer. */
const HOLD_MS = 4_000

interface Machine {
  readonly server: Server
  readonly root: string
  readonly dir: string
  readonly evidence: string
  readonly git: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, ScenarioFailed, ChildProcessSpawner.ChildProcessSpawner>
  readonly marks: { n: number }
  readonly gate: { readonly url: (tag: string) => string; readonly open: (tag: string) => Effect.Effect<void> }
}

/** One timed call: its kind, the units it names, how long it took to answer, when it began, and its answer. */
interface Timed {
  readonly action: string
  readonly units: number
  readonly ms: number
  readonly at: number
  readonly text: string
}

/** A handle's reading, as the cell that reads it prints it: its state, its runtime, its answer in words. */
const HandleRead = Schema.Struct({ state: Schema.String, ms: Schema.Number, text: Schema.String })
const decodeHandleRead = Schema.decodeUnknownOption(Schema.fromJsonString(HandleRead))

/** A call's handle `id` read in later cells to its end: its whole runtime and its answer. */
const lateEnd = (m: Machine, id: string) =>
  Effect.gen(function* () {
    const read = Effect.gen(function* () {
      m.marks.n += 1
      const mark = `HANDLE${m.marks.n}`
      const code = `const h = await tools.handles.handle(${quote(id)}); const w = await h.wait(3000); const v = w.value ?? w.error ?? null; console.log(${quote(mark)} + "=" + JSON.stringify({ state: w.state, ms: w.runtimeMs, text: typeof v === "string" ? v : JSON.stringify(v) }))`
      return Option.flatMap(yield* cell(m.server, m.root, code, mark, 120_000), decodeHandleRead)
    })
    const ended = yield* until(read, (seen) => Option.exists(seen, (each) => each.state !== "running"), 120_000)
    return Option.map(ended.value, (each) => ({ ms: each.ms, text: each.text }))
  })

/** A call of the root's orchestrate tool from a kernel cell, timed inside the cell: its answer and how long it took. */
const timed = (m: Machine, input: { readonly action: string; readonly unit?: string; readonly units?: ReadonlyArray<string> }, log: Array<Timed>) =>
  Effect.gen(function* () {
    m.marks.n += 1
    const mark = `LAT${m.marks.n}`
    // A call past the hold is awaited on its handle, timed to its end and marked late, so the run goes on with its answer.
    const code = `const t0 = Date.now(); let r; try { r = await tools.orchestrate(${quote(input)}) } catch (e) { r = "ERR " + (e?.message ?? e); if (e?.handle?.wait) { try { const w = await e.handle.wait(60000); r = "LATE " + (typeof w?.value === "string" ? w.value : JSON.stringify(w?.value ?? w)) } catch (e2) { r = r + " / " + (e2?.message ?? e2) } } }; console.log(${quote(mark)} + "=" + (Date.now() - t0) + " " + t0 + " " + (typeof r === "string" ? r : JSON.stringify(r)))`
    const said = Option.getOrElse(yield* cell(m.server, m.root, code, mark, 120_000), () => "-1 0 ERR no answer")
    const found = /^(-?\d+) (\d+) ([\s\S]*)$/.exec(said)
    const first = found?.[3] ?? said
    // A call past the hold runs on as a handle: read in later cells to its end, its time the handle's whole runtime.
    const late = yield* Option.match(Option.fromNullishOr(/^LATE \{"id":"(h_[0-9a-f]+)"/.exec(first)?.[1]), {
      onNone: () => Effect.succeed(Option.none<{ readonly ms: number; readonly text: string }>()),
      onSome: (id) => lateEnd(m, id),
    })
    const each: Timed = {
      action: input.action,
      units: Option.match(Option.fromUndefinedOr(input.units), { onSome: (units) => units.length, onNone: () => Option.match(Option.fromUndefinedOr(input.unit), { onNone: () => 0, onSome: () => 1 }) }),
      ms: Option.match(late, { onNone: () => Number(found?.[1] ?? -1), onSome: (end) => end.ms }),
      at: Number(found?.[2] ?? 0),
      text: Option.match(late, { onNone: () => first, onSome: (end) => `LATE ${end.text}` }),
    }
    log.push(each)
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${m.evidence}/orchestrate-latency.tsv`, `${each.action}\t${each.units}\t${each.ms}\t${each.at}\t${each.text.slice(0, 80).replaceAll("\n", " ")}\n`, { flag: "a" }).pipe(Effect.orDie)
    return each
  })

/** A run's document put on the scratch ledger, as a role puts it. */
const docPut = (m: Machine, run: string, unit: Option.Option<string>, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    m.marks.n += 1
    const file = `${m.dir}/doc-${m.marks.n}.md`
    yield* fs.writeFileString(file, body).pipe(Effect.orDie)
    const args = ["--store", ledgerStoreIn(m.server.ledgerDir), "doc-put", "-actor", "scenario", "-command-id", `scenario-doc-${m.marks.n}`, "-repo", REPO, "-run", run, "-name", name, "--file", file]
    yield* exec(`doc-put ${name}`, LEDGER_BINARY, [...args, ...Option.match(unit, { onNone: () => [], onSome: (each) => ["-unit", each] })], { cwd: m.dir, env: { HOME: m.server.home } })
  })

/** The run the scratch ledger holds `unit` in. */
const runOf = (m: Machine, unit: string) => Effect.sync(() => Arr.findFirst(ledgerUnits(m.server.ledgerDir, REPO), (row) => row.id === unit).pipe(Option.map((row) => row.run)))

/** A unit's document, put in the run its lane opened it in. */
const unitDocPut = (m: Machine, unit: string, name: string, body: string) =>
  Effect.flatMap(runOf(m, unit), (run) => Effect.forEach(Option.toArray(run), (each) => docPut(m, each, Option.some(unit), name, body), { discard: true }))

/** Lanes `unit`, timed, and puts its spec: its lane's path. */
const lane = (m: Machine, unit: string, log: Array<Timed>) =>
  Effect.gen(function* () {
    const said = yield* timed(m, { action: "lane", unit }, log)
    const path = lanePathOf(said.text)
    if (Option.isNone(path)) return yield* new ScenarioFailed({ step: `lane ${unit}`, reason: `no lane in its answer: ${said.text.slice(0, 400)}` })
    yield* unitDocPut(m, unit, SPEC, `# ${unit}\n`)
    return path.value
  })

/** An agent started held on the release gate's `tag`, then saying `line`: its session. */
const startHeld = (m: Machine, agent: string, model: string, description: string, tag: string, line: string) =>
  Effect.gen(function* () {
    const hold = `verify: call kernel ${quote({ code: `await fetch(${quote(m.gate.url(tag))}); console.log("released")` })}`
    const spec = { agent, model, description, prompt: `${hold}\nverify: say ${line}`, background: true }
    m.marks.n += 1
    const mark = `START${m.marks.n}`
    const said = yield* cell(m.server, m.root, `let r; try { r = await tools.subagent(${quote(spec)}).then((h) => h.sessionID) } catch (e) { r = "ERR " + (e?.message ?? e) }; console.log(${quote(mark)} + "=" + r)`, mark, 120_000)
    return Option.getOrElse(said, () => "")
  })

/** Session `child` gone from the active list (at most 120 s). */
const ended = (m: Machine, child: string) => until(m.server.get("/api/session/active"), (text) => !text.includes(child), 120_000)

/** Round 1 of each unit committed in its lane, its request put, its implementor run to its hand-back: the unit at verify r1. */
const implement = (m: Machine, lanes: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const children: Array<string> = []
    for (const [unit, path] of lanes) {
      yield* fs.writeFileString(`${path}/${unit}-r1.txt`, `${unit} r1\n`).pipe(Effect.orDie)
      yield* m.git(path, ["add", "-A"])
      yield* m.git(path, ["commit", "-qm", `feat: ${unit} r1`])
      yield* unitDocPut(m, unit, requestName(1), `Head: ${yield* m.git(path, ["rev-parse", "HEAD"])}\n`)
      children.push(yield* startHeld(m, "implementor", "sim/sim-model", `implementor ${unit} r1 — round 1 ${laneNote(path)}`, `${unit}-i1`, `implementor ${unit} r1: ready ${requestName(1)}`))
    }
    for (const [unit] of lanes) yield* m.gate.open(`${unit}-i1`)
    for (const child of children) yield* ended(m, child)
    for (const [unit] of lanes)
      yield* until(Effect.sync(() => ledgerUnits(m.server.ledgerDir, REPO).some((row) => row.id === unit && row.phase === "verify")), (moved) => moved, 60_000)
  })

/** The batch a verify answer opened. */
const batchOf = (said: Timed) =>
  Effect.gen(function* () {
    const found = Option.fromNullishOr(/Batch opened on the ledger: run (\S+), batch (\S+)\./.exec(said.text))
    if (Option.isNone(found)) return yield* new ScenarioFailed({ step: "verify", reason: `no batch opened in the verify answer (${said.ms} ms): ${said.text.slice(0, 600)}` })
    return { run: found.value[1] ?? "", name: found.value[2] ?? "" }
  })

/** The batch's verifier run to an accepted hand-back, its findings put first. */
const accept = (m: Machine, batch: { readonly run: string; readonly name: string }, units: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const findings = batchFindingsName(batch.name)
    const line = `verifier ${batch.name} r1: accepted ${findings}`
    yield* docPut(m, batch.run, Option.none(), findings, `${line}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n${units.map((unit) => `| ${unit} | r1 | accepted |`).join("\n")}\n`)
    const child = yield* startHeld(m, "verifier", `anthropic/${SIM_OPUS}`, `verifier ${batch.name} r1`, `${batch.name}-v`, line)
    yield* m.gate.open(`${batch.name}-v`)
    yield* ended(m, child)
  })

/** Every record the session's log holds, wherever a part or a note keeps it (`record`, `records`). */
const isJsonObject = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } => Predicate.isObject(value) && !Array.isArray(value)
const isRecord = (value: Schema.Json): boolean => isJsonObject(value) && "t" in value
const recordsIn = (value: Schema.Json, into: Array<Schema.Json> = []): Array<Schema.Json> => {
  if (Array.isArray(value)) {
    for (const each of value) recordsIn(each, into)
    return into
  }
  if (!isJsonObject(value)) return into
  for (const [key, each] of Object.entries(value)) {
    if (key === "record" && isRecord(each)) into.push(each)
    else if (key === "records" && Array.isArray(each)) into.push(...each.filter(isRecord))
    else recordsIn(each, into)
  }
  return into
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** Median and 95th percentile of `values`, ms. */
const spread = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0
  return { n: sorted.length, median: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 }
}

export const orchestrateLatency: Scenario = {
  name: "orchestrate-latency",
  covers: ["mods/orchestrate/", "cmd/orchestrate/", "mods/log-view/", "scenarios/kept/orchestrate-latency.ts"],
  always: false,
  server: true,
  skills: [ORCHESTRATE_SKILL],
  limitMinutes: 12,
  run: Effect.gen(function* () {
    const samples = yield* Config.Int("LATENCY_SAMPLES").pipe(Config.withDefault(5), Effect.orElseSucceed(() => 5))
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const env = gitEnv(server.home)
    yield* projectOrigin(server)
    const known = yield* until(server.get("/api/skill"), (text) => text.includes(`"${ORCHESTRATE_SKILL}"`), 60_000)
    if (!known.held) return yield* new ScenarioFailed({ step: "skill", reason: `the server never listed the ${ORCHESTRATE_SKILL} skill` })
    const m: Machine = {
      server,
      root: yield* session(server),
      dir: scratch.dir,
      evidence: scratch.evidence,
      git: (cwd, args) => Effect.map(exec("git", "git", args, { cwd, env }), (out) => out.trim()),
      marks: { n: 0 },
      gate: yield* gate,
    }
    const log: Array<Timed> = []
    const began = yield* Clock.currentTimeMillis
    // One unit at a time: lane, implement, verify, accept, land.
    for (const i of Arr.range(1, samples)) {
      const unit = `s${i}`
      const path = yield* lane(m, unit, log)
      yield* implement(m, [[unit, path]])
      const batch = yield* batchOf(yield* timed(m, { action: "verify", units: [unit] }, log))
      yield* accept(m, batch, [unit])
      yield* timed(m, { action: "land", units: [unit] }, log)
      // A land that ran past the hold lands all the same: the next unit waits for it on the ledger.
      yield* until(Effect.sync(() => ledgerUnits(m.server.ledgerDir, REPO).some((row) => row.id === unit && row.status === "landed")), (landed) => landed, 60_000)
    }
    // Two units at a time: lane both, implement both, verify the pair.
    for (const i of Arr.range(1, samples)) {
      const pair = [`a${i}`, `b${i}`] as const
      const lanes: Array<readonly [string, string]> = []
      for (const unit of pair) lanes.push([unit, yield* lane(m, unit, log)])
      yield* implement(m, lanes)
      yield* batchOf(yield* timed(m, { action: "verify", units: [...pair] }, log))
    }
    for (const _ of Arr.range(1, samples)) yield* timed(m, { action: "status" }, log)
    const kinds = [["lane", 1], ["verify", 1], ["verify", 2], ["land", 1], ["status", 0]] as const
    const table = kinds.map(([action, units]) => {
      const each = spread(log.flatMap((call) => Option.toArray(Option.map(Option.liftPredicate(call, (found) => found.action === action && found.units === units), (found) => found.ms))))
      return `${action}(${units}): n ${each.n}, median ${each.median} ms, p95 ${each.p95} ms, max ${each.max} ms`
    })
    const late = log.filter((call) => call.ms < 0 || call.ms >= HOLD_MS || call.text.startsWith("ERR") || call.text.startsWith("LATE"))
    // The rows the ledger wrote reach the root's records: the fold of every record its log holds is the ledger's own read.
    const stored = () => jsonOf(ledgerUnits(m.server.ledgerDir, REPO))
    const folded = Effect.map(context(m.server, m.root), (text) => entryOf(storesObserved(recordsIn(Option.getOrElse(decodeJson(text), (): Schema.Json => [])), REPO).units, REPO, []))
    const same = yield* until(folded, (units) => encodeJson(units) === encodeJson(stored()), 60_000)
    const ended = (yield* Clock.currentTimeMillis) - began
    return outcomeOf(
      [
        [log.length === kinds.length * samples + samples * 2 && late.length === 0, `every one of ${log.length} orchestrate calls answered inside the cell's ${HOLD_MS} ms hold (late or failed: ${late.map((call) => `${call.action}(${call.units}) ${call.ms} ms ${call.text.slice(0, 80)}`).join(" / ") || "none"})`],
        [same.held, `the fold of the root's records gives the ledger's unit rows, every field (${ledgerUnits(m.server.ledgerDir, REPO).length} rows; folded ${encodeJson(same.value).length} bytes, stored ${encodeJson(stored()).length} bytes)`],
      ],
      [...table.map((line) => `timing ${line}`), `timing whole run ${ended} ms`],
    )
  }),
}
