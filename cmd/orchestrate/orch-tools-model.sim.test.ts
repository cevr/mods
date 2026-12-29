// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A1 of the `orchestrate` tool on the simulated host (orch-tools-world.ts), model-based, in its own file for its own CPU
// budget: a seeded run of generated starts, hand-backs, lanes, candidate verifies, verifier verdicts (accepted/changes),
// lands, restarts and root handoffs against a reference model of the units' moves on the ledger, lanes, and accepted verdicts.
// `land` refuses any unit lacking an accepted verdict at its current lane head, and lands exactly the verified Rifts
// the model resolves; `status` matches the model's rendering after every command.
import { headsOf } from "@dotfiles/opencode-orchestrate/fleet"
import { batchFindingsName } from "@dotfiles/opencode-orchestrate/run-docs"
import { batchUnitsOf, laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { Array as Arr, Effect, Match, Option, Order, Result, Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import {
  batchOpenedIn,
  boot,
  briefOf,
  implement,
  type Input,
  isClosed,
  laneHeadOf,
  mergedSince,
  ORCHESTRATE,
  promptOf,
  putFindings,
  candidateHeadOf,
  RUN,
  startsOf,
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
const UNITS = ["u1", "u2", "u3", "u4"] as const

interface Lane {
  readonly path: string
  readonly branch: string
}

interface CandidateBatchMade {
  readonly name: string
  readonly batch: { readonly run: string; readonly id: string }
  readonly units: ReadonlyArray<{ readonly unit: string; readonly round: number; readonly head: string }>
}

/**
 * The reference model: each unit's log as the plugin must have written it, each unit's lane, candidate batches
 * created by `verify`, and accepted head per unit (invalidated by newer changes or head change).
 */
interface Model {
  readonly logs: Map<string, UnitLog>
  readonly lanes: Map<string, Lane>
  readonly accepted: Map<string, string>
  readonly candidates: Map<string, CandidateBatchMade>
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

/** Status as the model renders it: the run's open units with their states and lanes, and the one next call. */
const rendered = (model: Model, headOf: (unit: string) => string): string => {
  const units = [...model.logs].filter(([, log]) => !isClosed(log)).toSorted(([a], [b]) => byName(a, b))
  if (units.length === 0) return NO_UNITS
  const laneOf = (unit: string) =>
    Option.match(Option.fromUndefinedOr(model.lanes.get(unit)), { onNone: () => "no lane", onSome: (lane) => `lane ${lane.path} (branch ${lane.branch})` })
  const isAccepted = (unit: string) => model.lanes.has(unit) && model.accepted.get(unit) === headOf(unit)
  const landable = units.flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => log.state === "verify" && isAccepted(unit))))
  const awaiting = units.flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => log.state === "verify" && model.lanes.has(unit) && !isAccepted(unit))))
  const implementing = units.flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => log.state === "implement")))
  const next = Arr.match(landable, {
    onNonEmpty: (named) => `next: orchestrate({ action: "land" }) (accepted at head: ${named.join(", ")}).`,
    onEmpty: () =>
      Arr.match(awaiting, {
        onNonEmpty: (named) => `next: orchestrate({ action: "verify", units: [${named.map((u) => `"${u}"`).join(", ")}] }) (awaiting verify: ${named.join(", ")}).`,
        onEmpty: () =>
          Arr.match(implementing, {
            onNonEmpty: (named) => `next: wait for the hand-backs of ${named.join(", ")} (implementing).`,
            onEmpty: () => "next: none (no unit is accepted, awaiting verify, or implementing).",
          }),
      }),
  })
  const stateLabel = (unit: string, state: string) => {
    if (state === "verify" && isAccepted(unit)) return "verify (accepted)"
    return state
  }
  return [`orchestrate: run ${RUN}:`, ...units.map(([unit, log]) => `- ${unit}: ${stateLabel(unit, log.state)} · ${laneOf(unit)}`), next].join("\n")
}

seeded("A1: implement → verify → land model-based simulation (land refuses unverified, accepts verified at head, status matches model)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = rng(seed)
    const pick = <A,>(list: ReadonlyArray<A>, fallback: A): A => Option.getOrElse(Arr.get(list, Math.floor(random() * list.length)), () => fallback)
    const coin = () => random() < 0.5
    const run = yield* boot(seed, true)
    const roots = [yield* run.world.session(WORK)]
    const root = () => roots.at(-1) ?? ""
    const model: Model = { logs: new Map(), lanes: new Map(), accepted: new Map(), candidates: new Map(), planned: new Map() }
    const headOf = (unit: string) => laneHeadOf(run.docs, unit)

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
      const unit = pick(UNITS, "u1")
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
      const answer = yield* implement(run, root(), unit, round, [unit, ...suffixes].join(" "), verdict, expected)
      checked(answer, false, `implementor ${unit} r${round}`)
      // A new request head invalidates any prior accepted head if the head changed.
      if (model.accepted.get(unit) !== headOf(unit)) model.accepted.delete(unit)
    })

    const verify = Effect.fn("A1.verify")(function* () {
      const awaiting = [...model.logs]
        .flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => !isClosed(log) && log.state === "verify" && model.lanes.has(unit) && model.accepted.get(unit) !== headOf(unit))))
        .toSorted(byName)
      const answer = yield* run.probe(root(), ORCHESTRATE, { action: "verify" })
      if (awaiting.length === 0) {
        checked(answer, false, "verify nothing")
        expect(answer.text).toContain("no unit is awaiting verify")
        return
      }
      checked(answer, false, `verify ${awaiting.join(",")}`)
      const opened = batchOpenedIn(answer.text)
      expect(Option.isSome(opened)).toBe(true)
      const batch = Option.getOrElse(opened, () => ({ run: "", id: "" }))
      const text = briefOf(run, batch)
      const recorded = batchUnitsOf(text)
      expect(recorded.map((u) => u.unit)).toEqual(awaiting)
      for (const each of recorded) expect(each.head).toBe(headOf(each.unit))
      expect(Result.isSuccess(headsOf(text))).toBe(true)
      model.candidates.set(batch.id, { name: batch.id, batch, units: recorded })
    })

    const verifier = Effect.fn("A1.verifier")(function* () {
      const made = [...model.candidates.values()]
      if (made.length === 0) return
      const chosen = pick(made, made[0]!)
      const verdict = pick(["accepted", "accepted", "changes"] as const, "accepted")
      const findings = batchFindingsName(chosen.name)
      const rows = chosen.units.map((u) => `| ${u.unit} | r${u.round} | ${verdict} |`).join("\n")
      putFindings(run, chosen.batch, `verifier ${chosen.name} r1: ${verdict} ${findings}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n${rows}\n`)
      const prompt = promptOf(verdict, "Verify it.", `verifier ${chosen.name} r1: ${verdict} ${findings}\nHead: ${candidateHeadOf(run, chosen.batch)}`)
      const answer = yield* run.probe(root(), "subagent", { agent: "verifier", step: { run: chosen.batch.run, unit: chosen.name, round: 1 }, description: chosen.name, prompt, background: true })
      checked(answer, false, `verifier ${chosen.name}`)
      yield* run.world.until(run.settled, 60_000)
      for (const u of chosen.units) {
        if (verdict === "accepted") {
          model.accepted.set(u.unit, u.head)
        } else {
          model.accepted.delete(u.unit)
          moved(model, u.unit, "implement", u.round + 1)
        }
      }
      model.candidates.delete(chosen.name)
    })

    const land = Effect.fn("A1.land")(function* () {
      const form = pick(["none", "names", "paths", "unknown", "malformed"] as const, "none")
      const laned = [...model.lanes.keys()].toSorted()
      const named = laned.filter(coin)
      const pathOfLane = (unit: string) => Option.getOrElse(Option.map(Option.fromUndefinedOr(model.lanes.get(unit)), (found) => found.path), () => "")
      const asked: ReadonlyArray<{ readonly unit: string; readonly path: Option.Option<string> }> = Match.value(form).pipe(
        Match.when("names", () => named.map((unit) => ({ unit, path: Option.none<string>() }))),
        Match.when("paths", () => named.map((unit) => ({ unit, path: Option.some(pathOfLane(unit)) }))),
        Match.when("unknown", () => [{ unit: "missing", path: Option.none<string>() }]),
        Match.orElse(() => []),
      )
      const malformed = form === "malformed"
      const input: Input = Match.value(malformed).pipe(
        Match.when(true, (): Input => ({ action: "land", unit: "u1" })),
        Match.orElse((): Input => ({
          action: "land",
          ...Arr.match(asked, {
            onEmpty: () => ({}),
            onNonEmpty: (items) => ({
              units: items.map((each): Schema.Json => Option.match(each.path, { onNone: () => each.unit, onSome: (path) => ({ unit: each.unit, path }) })),
            }),
          }),
        })),
      )
      const isAccepted = (unit: string) => model.lanes.has(unit) && model.accepted.get(unit) === headOf(unit)
      const allAccepted = [...model.logs]
        .flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => !isClosed(log) && log.state === "verify" && isAccepted(unit))))
        .toSorted(byName)
      const allAwaiting = [...model.logs]
        .flatMap(([unit, log]) => Option.toArray(Option.liftPredicate(unit, () => !isClosed(log) && log.state === "verify" && model.lanes.has(unit) && !isAccepted(unit))))
        .toSorted(byName)

      const from = run.memory.landing.steps.length
      const startsBefore = startsOf(run)
      const answer = yield* run.probe(root(), ORCHESTRATE, input)

      if (malformed) {
        checked(answer, true, "land malformed")
        expect(startsOf(run)).toBe(startsBefore)
        return
      }
      if (form === "unknown") {
        checked(answer, true, "land unknown")
        expect(startsOf(run)).toBe(startsBefore)
        return
      }
      if (asked.length === 0) {
        if (allAccepted.length === 0) {
          if (allAwaiting.length > 0) {
            checked(answer, true, "land default refused unverified")
            expect(answer.text).toContain("verify")
          } else {
            checked(answer, false, "land default nothing")
            expect(answer.text).toContain("nothing landed")
          }
          expect(startsOf(run)).toBe(startsBefore)
          return
        }
        checked(answer, false, `land default ${allAccepted.join(",")}`)
        expect(mergedSince(run, from).toSorted()).toEqual(allAccepted.map((u) => Option.getOrElse(Option.map(Option.fromUndefinedOr(model.lanes.get(u)), (l) => l.branch), () => "")).toSorted())
        for (const u of allAccepted) {
          model.lanes.delete(u)
          model.accepted.delete(u)
          Option.map(Option.fromUndefinedOr(model.logs.get(u)), (log) => void model.logs.set(u, { state: "merged", round: log.round }))
        }
        return
      }
      const targets = asked.map((each) => each.unit)
      const unverified = targets.filter((u) => !isAccepted(u))
      if (unverified.length > 0) {
        checked(answer, true, `land refused unverified ${unverified.join(",")}`)
        expect(answer.text).toContain("verify")
        expect(startsOf(run)).toBe(startsBefore)
        return
      }
      checked(answer, false, `land named ${targets.join(",")}`)
      expect(mergedSince(run, from).toSorted()).toEqual(targets.map((u) => Option.getOrElse(Option.map(Option.fromUndefinedOr(model.lanes.get(u)), (l) => l.branch), () => "")).toSorted())
      for (const u of targets) {
        model.lanes.delete(u)
        model.accepted.delete(u)
        Option.map(Option.filter(Option.fromUndefinedOr(model.logs.get(u)), (log) => !isClosed(log)), (log) => void model.logs.set(u, { state: "merged", round: log.round }))
      }
    })

    const commands: ReadonlyArray<readonly [number, () => Effect.Effect<unknown, unknown>]> = [
      [10, lane],
      [14, start],
      [10, verify],
      [10, verifier],
      [12, land],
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
      expect([status.error, status.text]).toEqual([false, rendered(model, headOf)])
    }
  }),
)
