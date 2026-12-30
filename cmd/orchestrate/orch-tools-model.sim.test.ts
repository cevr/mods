// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A1 of the `orchestrate` tool on the simulated host (orch-tools-world.ts), model-based, in its own file for its own CPU
// budget: a seeded run of generated lanes, starts, hand-backs, lands (green, or red on one unit), restarts and root
// handoffs against a reference model of the units' moves on the ledger and their lanes. `land` refuses any unit nobody
// handed back, and its run lands exactly the lanes the model resolves, but for the unit a line blames, which goes back to
// implement; `status` matches the model's rendering after every command.
import { laneNote, NOTHING_TO_LAND } from "@dotfiles/opencode-orchestrate/tools"
import { Array as Arr, Effect, Match, Option, Order, type Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import {
  boot,
  implement,
  type Input,
  isClosed,
  landed,
  lawFor,
  ORCHESTRATE,
  redHolding,
  RUN,
  stateOf,
  suffixOf,
  type UnitLog,
  WORK,
} from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orch-tools-model.sim.test.ts")

/** Words only the deleted batch machine said. */
const MACHINE_WORDS = /refused by the\s+machine|the machine holds no unit|the machine's rule/

/** The Rift a lane of `unit` makes on the Mac, in the run's warm source. */
const pathOf = (unit: string) => `/scratch/.work/work/${unit}`

/** Ascending order of names, by UTF-16 code units. */
const byName = Order.String

/** A seeded generator in [0, 1). */
const rng = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── A1, model-based ──

/** The commands of one seed's run: within the file's CPU budget (sim/seed.ts `BUDGET_MS`) at 20 seeds. */
const STEPS = 16
const UNITS = ["u1", "u2", "u3", "u4", "u5", "u6"] as const

interface Lane {
  readonly path: string
  readonly branch: string
}

/** The reference model: each unit's log as the plugin must have written it, and each unit's lane. */
interface Model {
  readonly logs: Map<string, UnitLog>
  readonly lanes: Map<string, Lane>
  /** Each unit's last plan on the ledger (`<phase> <round>`): the same move again right after it is a no-op, a move back into one after another is a plan of its own. */
  readonly planned: Map<string, string>
}

/** `unit` moved to `state` in `round`, as the ledger plans it: once per unit, state and round; a repeat leaves the log as it was. */
const moved = (model: Model, unit: string, state: string, round: number): void => {
  const key = `${state} ${round}`
  if (model.planned.get(unit) === key) return
  model.planned.set(unit, key)
  model.logs.set(unit, { state, round })
}

const NO_UNITS = `orchestrate: no run of this repository holds a unit; orchestrate({ action: "lane", unit: "<unit>" }) starts one.`

/** The units handed back, by name: what a land with no units looks at. */
const handedBack = (model: Model): ReadonlyArray<string> =>
  [...model.logs].flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => log.state === "verify"))).toSorted(byName)

/** Status as the model renders it: the run's open units with their states and lanes, and the one next call. */
const rendered = (model: Model): string => {
  const units = [...model.logs].filter(([, log]) => !isClosed(log)).toSorted(([a], [b]) => byName(a, b))
  if (units.length === 0) return NO_UNITS
  const laneOf = (unit: string) =>
    Option.match(Option.fromUndefinedOr(model.lanes.get(unit)), { onNone: () => "no lane", onSome: (lane) => `lane ${lane.path} (branch ${lane.branch})` })
  const landable = handedBack(model).filter((unit) => model.lanes.has(unit))
  const implementing = units.flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => log.state === "implement")))
  const next = Arr.match(landable, {
    onNonEmpty: (named) => `next: orchestrate({ action: "land" }) (handed back: ${named.join(", ")}).`,
    onEmpty: () =>
      Arr.match(implementing, {
        onNonEmpty: (named) => `next: wait for the hand-backs of ${named.join(", ")} (implementing).`,
        onEmpty: () => "next: none (no unit is handed back or implementing).",
      }),
  })
  return [`orchestrate: run ${RUN}:`, ...units.map(([unit, log]) => `- ${unit}: ${log.state} · ${laneOf(unit)}`), next].join("\n")
}

seeded("A1: lane, implement and land, model-based: a land refuses what nobody handed back, lands the rest but the unit a line blames, and status matches the model", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = rng(seed)
    const pick = <A,>(list: ReadonlyArray<A>, fallback: A): A => Option.getOrElse(Arr.get(list, Math.floor(random() * list.length)), () => fallback)
    const coin = () => random() < 0.5
    const run = yield* boot(seed, true)
    const roots = [yield* run.world.session(WORK)]
    const root = () => roots.at(-1) ?? ""
    const model: Model = { logs: new Map(), lanes: new Map(), planned: new Map() }

    const checked = (answer: { readonly text: string; readonly error: boolean }, fails: boolean, what: string) => {
      expect([what, answer.error, answer.text]).toEqual([what, fails, expect.any(String)])
      expect(answer.text).not.toMatch(MACHINE_WORDS)
    }

    const lane = Effect.fn("A1.lane")(function* () {
      const unit = pick(UNITS, "u1")
      const branch = pick([Option.none(), Option.some(`custom/${unit}`), Option.some(`${RUN}/${unit}`)], Option.none<string>())
      const answer = yield* run.probe(root(), ORCHESTRATE, Option.match(branch, { onNone: () => ({ action: "lane", unit }), onSome: (named) => ({ action: "lane", unit, branch: named }) }))
      checked(answer, false, `lane ${unit}`)
      expect(suffixOf(answer.text)).toBe(pathOf(unit))
      if (!model.lanes.has(unit)) model.lanes.set(unit, { path: pathOf(unit), branch: Option.getOrElse(branch, () => `feat/${unit}`) })
    })

    const start = Effect.fn("A1.implementor")(function* () {
      // Work after a landing is a unit of its own, so no landed one starts again.
      const open = UNITS.filter((unit) => model.logs.get(unit)?.state !== "merged")
      if (open.length === 0) return
      const unit = pick(open, "u1")
      const currentRound = Option.getOrElse(Option.map(Option.fromUndefinedOr(model.logs.get(unit)), (log) => log.round), () => 0)
      const round = Math.max(1, currentRound + Number(coin()))
      const verdict = pick(["ready", "ready", "blocked", "none"] as const, "ready")
      const suffixes = [
        ...Option.toArray(Option.filter(Option.map(Option.fromUndefinedOr(model.lanes.get(unit)), (found) => pick([laneNote(found.path), `(rift: ${found.path})`], laneNote(found.path))), coin)),
      ]
      // The start moves the unit to implement, its hand-back to the state it says.
      moved(model, unit, "implement", round)
      if (verdict !== "none") moved(model, unit, stateOf(verdict), round)
      const expected = Option.getOrElse(Option.fromUndefinedOr(model.logs.get(unit)), () => ({ state: stateOf(verdict), round }))
      const answer = yield* implement(run, root(), unit, round, [unit, ...suffixes].join(" "), verdict, expected, `Law: ${lawFor(unit)}\n`)
      checked(answer, false, `implementor ${unit} r${round}`)
    })

    /** What the units of a batch became: the one `red` names back to implement in its next round, every other one landed with its lane gone. */
    const became = (units: ReadonlyArray<string>, red: Option.Option<string>) => {
      for (const unit of units) {
        const round = model.logs.get(unit)?.round ?? 1
        if (Option.contains(red, unit)) moved(model, unit, "implement", round + 1)
        else {
          model.lanes.delete(unit)
          model.logs.set(unit, { state: "merged", round })
        }
      }
    }

    const land = Effect.fn("A1.land")(function* () {
      const form = pick(["none", "none", "names", "paths", "unknown", "malformed"] as const, "none")
      const named = [...model.lanes.keys()].toSorted(byName).filter(coin)
      const pathOfLane = (unit: string) => model.lanes.get(unit)?.path ?? ""
      if (form === "malformed" || form === "unknown") {
        const input = Match.value(form).pipe(Match.when("malformed", (): Input => ({ action: "land", unit: "u1" })), Match.orElse((): Input => ({ action: "land", units: ["missing"] })))
        checked(yield* run.probe(root(), ORCHESTRATE, input), true, `land ${form}`)
        return
      }
      const asked: ReadonlyArray<Schema.Json> = Match.value(form).pipe(
        Match.when("names", () => named),
        Match.when("paths", () => named.map((unit) => ({ unit, path: pathOfLane(unit) }))),
        Match.orElse(() => []),
      )
      const waiting = handedBack(model)
      const targets = Arr.match(asked, { onEmpty: () => waiting.filter((unit) => model.lanes.has(unit)), onNonEmpty: () => named })
      const red = Option.filter(Arr.get(targets, Math.floor(random() * targets.length)), coin)
      const green = Option.match(red, { onNone: () => () => {}, onSome: (unit) => redHolding(run, unit, pathOfLane(unit), "types") })
      const before = { steps: run.memory.landing.steps.length, children: run.children(root()).length }
      const answer = yield* landed(run, root(), asked)
      green()
      // A land starts no agent, whatever becomes of its units.
      expect(run.children(root()).length).toBe(before.children)
      if (asked.length > 0 && targets.some((unit) => !waiting.includes(unit))) {
        checked(answer, true, `land of units not handed back ${targets.join(",")}`)
        expect([answer.text, run.memory.landing.steps.length]).toEqual([expect.stringMatching(/not handed back|not queued, no law/), before.steps])
        return
      }
      checked(answer, false, `land ${targets.join(",")}`)
      if (targets.length === 0) {
        expect([answer.text, run.memory.landing.steps.length]).toEqual([expect.stringContaining(NOTHING_TO_LAND), before.steps])
        return
      }
      // The run's last candidate, which its push put on main, holds the units that landed and no other.
      const steps = run.memory.landing.steps.slice(before.steps)
      const last = steps.slice(Math.max(0, steps.findLastIndex((step) => step.startsWith("start "))))
      const pushed = steps.some((step) => step.startsWith("push "))
      const lands = targets.filter((unit) => !Option.contains(red, unit))
      expect(pushed).toBe(lands.length > 0)
      if (pushed) expect(last.filter((step) => step.startsWith("merge ")).map((step) => step.slice("merge ".length)).toSorted()).toEqual(lands.map((unit) => model.lanes.get(unit)?.branch ?? "").toSorted())
      became(targets, red)
    })

    const commands: ReadonlyArray<readonly [number, () => Effect.Effect<unknown, unknown>]> = [
      [10, lane],
      [14, start],
      [16, land],
      [2, () => run.world.restart],
      [2, () => Effect.map(run.world.session(WORK), (next) => void roots.push(next))],
    ]
    const total = commands.reduce((sum, [weight]) => sum + weight, 0)
    for (const _ of Array.from({ length: STEPS })) {
      let roll = random() * total
      const chosen = Option.getOrElse(
        Arr.findFirst(commands, ([weight]) => (roll -= weight) < 0),
        () => commands[0] ?? [0, () => Effect.void],
      )
      yield* chosen[1]()
      const status = yield* run.probe(root(), ORCHESTRATE, { action: "status" })
      expect([status.error, status.text]).toEqual([false, rendered(model)])
    }
  }),
)
