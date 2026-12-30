// orchestrate-latency: the root's orchestrate calls answer on the built pair as fast as the ledger allows them to, and
// the rows the ledger wrote still reach the root's records (LV-2b), through kernel cells as a real root calls them.
// Each call's answer time is taken inside its cell, from the tool's call to its answer, and kept in the evidence
// (`<evidence>/orchestrate-latency.tsv`: action, units, ms, the call's start in epoch ms), `LATENCY_SAMPLES` of each
// kind (5 by default): a lane, a land of one unit and of two, a status. A land answers once its units are queued; its
// batch's run is waited out on the ledger, on no call's time.
// A call that runs past the cell's hold is followed to its end and timed to the letter it sends. Its laws: every call answers (none fails), and after the calls the fold of the root's records
// gives the very unit rows the scratch ledger holds, every field of every row. Answer time itself is the evidence, not
// a law: on a shared machine it moves with the load (cmd/orchestrate/answer-latency.test.ts holds the count law).
import { Array as Arr, Clock, Config, Effect, FileSystem, Option, Order, Predicate, Schema } from "effect"
import { laneNote } from "../../mods/orchestrate/tools.ts"
import { REPOSITORY_RUN } from "../../mods/orchestrate/record.ts"
import { ORCHESTRATOR } from "../../mods/orchestrate/role.ts"
import { encodeHandBack } from "../../mods/orchestrate/hand-back.ts"
import { handBackName, requestName, SPEC } from "../../mods/orchestrate/run-docs.ts"
import { foldStores } from "../../mods/log-view/stores-fold.ts"
import { LEDGER_BINARY, ledgerStoreIn, ledgerUnits } from "../../tests/ledger.ts"
import { cell, context, lettered, printed, quote, session, settled, until } from "../runner/drive.ts"
import { gitEnv, projectOrigin, queueAtOnce, REPO } from "./project-origin.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Server } from "../runner/server.ts"
import { gate } from "../runner/kit.ts"
import type { ChildProcessSpawner } from "effect/process"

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

/**
 * A call's handle `id`, kept past the hold, followed to its end: its time to the letter its end sends the root (from
 * `at`, the call's start, epoch ms) and its answer, read with `tools.handles.get` as drive.ts `followed` reads one.
 */
const lateEnd = (m: Machine, id: string, at: number) =>
  Effect.gen(function* () {
    const letter = yield* until(context(m.server, m.root), (text) => lettered(text, id), 120_000)
    if (!letter.held) return Option.none<{ readonly ms: number; readonly text: string }>()
    const ms = (yield* Clock.currentTimeMillis) - at
    m.marks.n += 1
    const mark = `HANDLE${m.marks.n}`
    const read = `tools.handles.get(${quote(id)}).then((h) => h.disposition === "succeeded" ? h.value : "ERR " + JSON.stringify(h.value))`
    return Option.map(yield* cell(m.server, m.root, printed(mark, read), mark, 120_000), (text) => ({ ms, text }))
  })

/** A call of the root's orchestrate tool from a kernel cell, timed inside the cell: its answer and how long it took. */
const timed = (m: Machine, input: { readonly action: string; readonly unit?: string; readonly units?: ReadonlyArray<string> }, log: Array<Timed>) =>
  Effect.gen(function* () {
    m.marks.n += 1
    const mark = `LAT${m.marks.n}`
    // A call past the hold is marked late with its handle, followed to its end (`lateEnd`), and the run goes on with its answer.
    const code = `const t0 = Date.now(); let r; try { r = await tools.orchestrate(${quote(input)}) } catch (e) { r = "ERR " + (e?.message ?? e); if (e?.handle?.id) r = "LATE " + JSON.stringify({ id: e.handle.id }) }; console.log(${quote(mark)} + "=" + (Date.now() - t0) + " " + t0 + " " + (typeof r === "string" ? r : JSON.stringify(r)))`
    const said = Option.getOrElse(yield* cell(m.server, m.root, code, mark, 120_000), () => "-1 0 ERR no answer")
    const found = /^(-?\d+) (\d+) ([\s\S]*)$/.exec(said)
    const first = found?.[3] ?? said
    // A call past the hold runs on as a handle: read in later cells to its end, its time the handle's whole runtime.
    const late = yield* Option.match(Option.fromNullishOr(/^LATE \{"id":"(h_[0-9a-f]+)"/.exec(first)?.[1]), {
      onNone: () => Effect.succeed(Option.none<{ readonly ms: number; readonly text: string }>()),
      onSome: (id) => lateEnd(m, id, Number(found?.[2] ?? 0)),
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
const runOf = (m: Machine, unit: string) =>
  until(Effect.sync(() => Arr.findFirst(ledgerUnits(m.server.ledgerDir, REPO), (row) => row.id === unit).pipe(Option.map((row) => row.run))), Option.isSome, 10_000).pipe(Effect.map(({ value }) => value))

/** A unit's document, put in the run its lane opened it in. */
const unitDocPut = (m: Machine, unit: string, name: string, body: string) =>
  Effect.flatMap(runOf(m, unit), (run) => Effect.forEach(Option.toArray(run), (each) => docPut(m, each, Option.some(unit), name, body), { discard: true }))

/** The path a lane's answer ends with, in its last line `(lane: <path>)`. */
const lanePathOf = (answer: string): Option.Option<string> =>
  Option.map(Option.filter(Arr.last(answer.trimEnd().split("\n")), (line) => line.startsWith("(lane: ")), (line) => line.slice("(lane: ".length, -1))

/** Lanes `unit`, timed, and puts its spec: its lane's path. */
const lane = (m: Machine, unit: string, log: Array<Timed>) =>
  Effect.gen(function* () {
    const said = yield* timed(m, { action: "lane", unit }, log)
    const path = lanePathOf(said.text)
    if (Option.isNone(path)) return yield* new ScenarioFailed({ step: `lane ${unit}`, reason: `no lane in its answer: ${said.text.slice(0, 400)}` })
    yield* unitDocPut(m, unit, SPEC, `# ${unit}\n`)
    yield* caughtUp(m)
    return path.value
  })

/** An agent started held on the release gate's `tag`, then saying `line`: its session. */
const startHeld = (m: Machine, agent: string, model: string, step: { readonly run: string; readonly unit: string; readonly round: number }, description: string, tag: string, line: string) =>
  Effect.gen(function* () {
    const hold = `verify: call kernel ${quote({ code: `await fetch(${quote(m.gate.url(tag))}); console.log("released")` })}`
    const spec = { agent, model, step, description, prompt: `${hold}\nverify: say ${line}`, background: true }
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
      const head = yield* m.git(path, ["rev-parse", "HEAD"])
      yield* unitDocPut(m, unit, requestName(1), `Head: ${head}\n`)
      yield* unitDocPut(m, unit, handBackName(1), encodeHandBack({ round: 1, head, law: `test -f ${unit}-r1.txt` }))
      children.push(yield* startHeld(m, "implementor", "sim/sim-model", { run: REPOSITORY_RUN, unit, round: 1 }, `round 1 ${laneNote(path)}`, `${unit}-i1`, `implementor ${unit} r1: ready ${requestName(1)}`))
    }
    for (const [unit] of lanes) yield* m.gate.open(`${unit}-i1`)
    for (const child of children) yield* ended(m, child)
    for (const [unit] of lanes)
      yield* until(Effect.sync(() => ledgerUnits(m.server.ledgerDir, REPO).some((row) => row.id === unit && row.phase === "verify")), (moved) => moved, 60_000)
    yield* caughtUp(m)
  })

/** A land of `units`, timed, then its batch's run waited out: every one of them landed on the ledger. */
const land = (m: Machine, units: ReadonlyArray<string>, log: Array<Timed>) =>
  Effect.gen(function* () {
    const said = yield* timed(m, { action: "land", units }, log)
    const rows = Effect.sync(() => ledgerUnits(m.server.ledgerDir, REPO).filter((row) => units.includes(row.id)))
    const ended = yield* until(rows, (found) => found.filter((row) => row.status === "landed").length === units.length, 120_000)
    if (!ended.held) return yield* new ScenarioFailed({ step: `land ${units.join(", ")}`, reason: `not landed: ${ended.value.map((row) => `${row.id} ${row.status} ${row.phase} r${row.round}`).join(", ")}; the call answered: ${said.text.slice(0, 400)}` })
    yield* caughtUp(m)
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

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** `value` as the plain JSON it stores as: no undefined field, no class. */
const jsonOf = <A>(value: A): Schema.Json => decodeText(encodeText(value))

/** JSON with every object's keys in order. */
const sorted = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(sorted)
  return Option.match(decodeFields(value), {
    onNone: () => value,
    onSome: (fields) => Object.fromEntries(Arr.sort(Object.entries(fields), Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key)).map(([key, each]) => [key, sorted(each)])),
  })
}

/** `value` as bytes: its plain JSON, keys in order (as mods/log-view/lv2b-laws.ts `bytesOf` compares). */
const bytesOf = <A>(value: A): string => encodeJson(sorted(jsonOf(value)))

/** The unit rows the root's records fold to, as the log view folds them (`foldStores`). */
const foldedUnits = (m: Machine) =>
  Effect.map(context(m.server, m.root), (text) =>
    jsonOf(Option.getOrElse(Option.fromUndefinedOr(foldStores(recordsIn(Option.getOrElse(decodeJson(text), (): Schema.Json => []))).units[REPO]), () => [])),
  )

/**
 * The root caught up with the ledger before the next call is typed: no session runs and its records fold to every
 * unit row the ledger holds, every field. A rows note that lands just after a prompt would be the turn's last
 * message, and the sim model answers the last message; waiting here keeps each call's prompt the one it answers. At
 * most 3 s (a held note, as a land's is, folds only with the root's next turn), not a law (the fold's law is checked at the end).
 */
const caughtUp = (m: Machine) =>
  Effect.gen(function* () {
    const stored = () => jsonOf(ledgerUnits(m.server.ledgerDir, REPO))
    const caught = yield* until(foldedUnits(m), (units) => bytesOf(units) === bytesOf(stored()), 3_000)
    // A fold that never caught up is kept as evidence, both sides.
    const fs = yield* FileSystem.FileSystem
    if (!caught.held) yield* fs.writeFileString(`${m.evidence}/orchestrate-latency-behind.jsonl`, `${encodeJson({ folded: caught.value, stored: stored() })}\n`, { flag: "a" }).pipe(Effect.orDie)
    yield* settled(m.server, 30_000)
  })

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
  limitMinutes: 12,
  run: Effect.gen(function* () {
    const samples = yield* Config.Int("LATENCY_SAMPLES").pipe(Config.withDefault(5), Effect.orElseSucceed(() => 5))
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const env = gitEnv(server.home)
    yield* projectOrigin(server)
    yield* queueAtOnce(server)
    const root = yield* session(server)
    // The root runs on the orchestrator agent, whose section carries the rules (mods/orchestrate/orchestrator.md, written
    // into agents.json): no skill is loaded, and the scratch home needs no file from the owner's.
    const agent = yield* until(server.get(`/api/session/${root}`), (text) => text.includes(`"agent":"${ORCHESTRATOR}"`), 30_000)
    if (!agent.held) return yield* new ScenarioFailed({ step: "agent", reason: `the root is not on the ${ORCHESTRATOR} agent: ${agent.value.slice(0, 400)}` })
    const m: Machine = {
      server,
      root,
      dir: scratch.dir,
      evidence: scratch.evidence,
      git: (cwd, args) => Effect.map(exec("git", "git", args, { cwd, env }), (out) => out.trim()),
      marks: { n: 0 },
      gate: yield* gate,
    }
    const log: Array<Timed> = []
    const began = yield* Clock.currentTimeMillis
    // One unit at a time: lane, implement, land.
    for (const i of Arr.range(1, samples)) {
      const unit = `s${i}`
      const path = yield* lane(m, unit, log)
      yield* implement(m, [[unit, path]])
      yield* land(m, [unit], log)
    }
    // Two units at a time: lane both, implement both, land the pair as one batch.
    for (const i of Arr.range(1, samples)) {
      const pair = [`a${i}`, `b${i}`] as const
      const lanes: Array<readonly [string, string]> = []
      for (const unit of pair) lanes.push([unit, yield* lane(m, unit, log)])
      yield* implement(m, lanes)
      yield* land(m, pair, log)
    }
    for (const _ of Arr.range(1, samples)) yield* timed(m, { action: "status" }, log)
    const kinds = [["lane", 1], ["land", 1], ["land", 2], ["status", 0]] as const
    const table = kinds.map(([action, units]) => {
      const each = spread(log.flatMap((call) => Option.toArray(Option.map(Option.liftPredicate(call, (found) => found.action === action && found.units === units), (found) => found.ms))))
      return `${action}(${units}): n ${each.n}, median ${each.median} ms, p95 ${each.p95} ms, max ${each.max} ms`
    })
    const failed = log.filter((call) => call.ms < 0 || call.text.startsWith("ERR") || call.text.startsWith("LATE {"))
    const late = log.filter((call) => call.ms >= HOLD_MS)
    // The rows the ledger wrote reach the root's records: the fold of every record its log holds is the ledger's own read.
    const stored = () => jsonOf(ledgerUnits(m.server.ledgerDir, REPO))
    const same = yield* until(foldedUnits(m), (units) => bytesOf(units) === bytesOf(stored()), 60_000)
    // Both sides kept as evidence, so a fold that differs names the field (compared as bytes, keys in order).
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${m.evidence}/orchestrate-latency-fold.json`, encodeJson({ folded: same.value, stored: stored() })).pipe(Effect.orDie)
    const ended = (yield* Clock.currentTimeMillis) - began
    return outcomeOf(
      [
        [log.length === kinds.length * samples + samples * 2 && failed.length === 0, `every one of ${log.length} orchestrate calls answered (failed: ${failed.map((call) => `${call.action}(${call.units}) ${call.ms} ms ${call.text.slice(0, 80)}`).join(" / ") || "none"})`],
        [same.held, `the fold of the root's records gives the ledger's unit rows, every field (${ledgerUnits(m.server.ledgerDir, REPO).length} rows; folded ${encodeJson(same.value).length} bytes, stored ${encodeJson(stored()).length} bytes)`],
      ],
      [...table.map((line) => `timing ${line}`), `timing past the ${HOLD_MS} ms hold: ${late.map((call) => `${call.action}(${call.units}) ${call.ms} ms`).join(", ") || "none"}`, `timing whole run ${ended} ms`],
    )
  }),
}
