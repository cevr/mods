// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A role's start carries its step as a field, on the simulated host (orch-tools-world.ts; the held start on a world of
// its own): `step: { run, unit, round }` of the `subagent` call moves that unit of that run to that round, whatever the
// call's description says. The description is for people, so each test writes one that names nothing, or another unit.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { type LedgerWrite, sessionsWhere, unitOpen } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { SIM_OPUS } from "./models.fixture.ts"
import { boot, PIN, type Run, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/step-field.sim.test.ts")

/** The unit both runs hold, so only the step's `run` says which of the two moves. */
const UNIT = "billing"

/** Descriptions that name no step, or a wrong one: none of them may decide anything. */
const DESCRIPTIONS = ["zz", "Do it", "implementor audit r7", "audit r3 verifier (Opus)"]

const onLedger = <A, E>(ledger: MemoryLedgerStore.Memory, use: Effect.Effect<A, E, LedgerStore>) => use.pipe(Effect.provide(MemoryLedgerStore.layerOn(ledger)), Effect.orDie)

const opened = (ledger: MemoryLedgerStore.Memory, runs: ReadonlyArray<string>, unit: string) => {
  const writes: ReadonlyArray<LedgerWrite> = runs.map((run) => unitOpen({ repo: "world", run, unit }, Option.none(), Option.none()))
  return onLedger(ledger, LedgerStore.use((store) => store.write(writes)))
}

/** Each unit of the ledger as `<run>/<unit>` with its phase and round. */
const moves = (ledger: MemoryLedgerStore.Memory) =>
  onLedger(ledger, LedgerStore.use((store) => store.units("world"))).pipe(Effect.map((rows) => Object.fromEntries(rows.map((row) => [`${row.run}/${row.id}`, `${row.phase} r${row.round}`]))))

/** The steps the session rows of `parent`'s children hold. */
const steps = (ledger: MemoryLedgerStore.Memory, parent: string) =>
  onLedger(ledger, LedgerStore.use((store) => store.sessions(sessionsWhere({ parent })))).pipe(
    Effect.map((rows) => rows.map((row) => [Option.getOrUndefined(row.role), Option.getOrUndefined(row.run), Option.getOrUndefined(row.unit), Option.getOrUndefined(row.round)])),
  )

/** A start in `root`, waited out until every session rests. */
const start = Effect.fn("StepField.start")(function* (run: Run, root: string, input: { readonly [key: string]: string | boolean | { readonly [key: string]: string | number } }) {
  const answer = yield* run.probe(root, "subagent", { prompt: "Work on it.", background: true, ...input })
  yield* run.world.until(run.settled, 60_000)
  yield* run.world.advance(2_000)
  return answer
})

seeded("a start moves the unit, run and round its step names, whatever its description says", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const description = DESCRIPTIONS[seed % DESCRIPTIONS.length] ?? "zz"
    const [named, other] = [["pc", "ops"], ["ops", "pc"]][seed % 2] ?? []
    yield* opened(run.ledger, ["pc", "ops"], UNIT)
    yield* opened(run.ledger, ["pc"], "audit")
    const before = yield* moves(run.ledger)
    const answer = yield* start(run, root, { agent: "implementor", description, step: { run: named, unit: UNIT, round: 2 } })
    expect([answer.error, answer.text]).toEqual([false, expect.any(String)])
    expect(yield* moves(run.ledger)).toEqual({ ...before, [`${named}/${UNIT}`]: "implement r2" })
    expect(before[`${other}/${UNIT}`]).not.toBe("implement r2")
    // Its session row holds the step whole, the run too: what a hand-back is read against.
    expect(yield* steps(run.ledger, root)).toEqual([["implementor", named, UNIT, 2]])
  }),
)

seeded("an orchestrate role's start without a step is refused by name and starts nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* opened(run.ledger, ["pc"], UNIT)
    const before = yield* moves(run.ledger)
    for (const agent of ["implementor", "verifier"]) {
      // The old prose form carries nothing: it is refused as any description is.
      const answer = yield* start(run, root, { agent, description: `${agent} ${UNIT} r1` })
      expect([agent, answer.error, answer.text]).toEqual([agent, true, expect.stringContaining(`the ${agent} needs \`step\``)])
    }
    expect(run.children(root)).toEqual([])
    expect(yield* moves(run.ledger)).toEqual(before)
  }),
)

seeded("a step in a run that does not hold the unit is refused with the run that does", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* opened(run.ledger, ["pc"], UNIT)
    const before = yield* moves(run.ledger)
    const answer = yield* start(run, root, { agent: "implementor", description: "zz", step: { run: "ops", unit: UNIT, round: 1 } })
    expect([answer.error, answer.text]).toEqual([true, expect.stringContaining(`unit ${UNIT} is open in run pc, not ops`)])
    expect(run.children(root)).toEqual([])
    expect(yield* moves(run.ledger)).toEqual(before)
  }),
)

seeded("a worker keeps max for work its start marks mechanical by field, never by its description", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { models: [{ ...SIM_OPUS, variants: [{ id: "medium" }, { id: "max" }] }] })
    const root = yield* run.world.session(WORK)
    const model = "anthropic/claude-opus-sim#max"
    const marked = yield* start(run, root, { agent: "worker", model, description: "zz", mechanical: true })
    const said = yield* start(run, root, { agent: "worker", model, description: "Rename the rows (mechanical)" })
    expect([marked.error, marked.text.includes("effort, not max")]).toEqual([false, false])
    expect([said.error, said.text.includes("effort, not max")]).toEqual([false, true])
  }),
)

/** A pool that holds each new agent once, for six seconds, then admits. */
const holdsOnce = (now: () => number) => {
  const asked: Array<number> = []
  return Plugin.define({
    id: "fixture.pool",
    effect: (ctx) =>
      ctx.rpc
        .register({ ...POOL_STATUS, methods: { pace: POOL_STATUS.methods.pace, started: POOL_STATUS.methods.started } }, {
          pace: () =>
            Effect.sync(() => {
              asked.push(now())
              const left = (asked[0] ?? now()) + 6_000 - now()
              if (left <= 0) return { ok: true, measured: true, reason: "room" }
              return { ok: false, measured: true, reason: "the window is full", retryAt: Date.parse(PIN) + left }
            }),
          started: () => Effect.succeed({}),
        })
        .pipe(Effect.orDie, Effect.asVoid),
  })
}

seeded("a held start keeps its step: its unit moves when the latch opens", ({ seed, expect }) =>
  Effect.gen(function* () {
    const ledger = MemoryLedgerStore.empty()
    const lines: Array<CallLine> = []
    yield* opened(ledger, ["pc", "ops"], UNIT)
    const before = yield* moves(ledger)
    const call = { agent: "implementor", description: "zz", prompt: "Work on it.", background: true, step: { run: "pc", unit: UNIT, round: 3 } }
    const script: World.Script = (request) => {
      if (request.kind === "title") return World.say("held step")
      if (request.agent === "implementor") return World.say("Working.")
      if (!request.text.includes("call_start")) return World.call("call_start", "subagent", call)
      return World.say("Started.")
    }
    const world = World.make({ seed, start: Date.parse(PIN), script, models: [World.SIM_MODEL, SIM_OPUS] })
    yield* world.load(Plugins.orchestrate({ ledger, lines }), { directory: WORK, options: { now: PIN } })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(holdsOnce(() => world.now()), { directory: WORK })
    const root = yield* world.session(WORK)
    yield* world.prompt(root, "Start it.")
    yield* world.until(() => lines.some((line) => line.kind === "latched"), 60_000)
    expect(yield* moves(ledger)).toEqual(before)
    yield* world.until(() => lines.some((line) => line.kind === "call"), 60_000)
    yield* world.advance(5_000)
    expect(yield* moves(ledger)).toEqual({ ...before, [`pc/${UNIT}`]: "implement r3" })
    const step = { role: "implementor", run: "pc", unit: UNIT, round: 3 }
    expect(Arr.filter(lines, (line) => line.kind !== "done")).toEqual([expect.objectContaining({ kind: "latched", step }), expect.objectContaining({ kind: "call", step })])
    expect(yield* steps(ledger, root)).toEqual([["implementor", "pc", UNIT, 3]])
  }),
)
