// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The effort a subagent start runs at, on the simulated host (sim/world.ts), at 20 seeds: the variant its call names,
// else the one its agent's config gives that model, else its role's.
import { Array as Arr, Effect, Option } from "effect"
import { below, generator } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { A, B, boot, type Entry, FAMILY, ROOT } from "./agent-models.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrate-effort.sim.test.ts")

/** Every catalog model at every effort, and what a start or a config may name of it: nothing, the family or a full id. */
const EVERY = [ROOT, A, B].map((each): Entry => ({ ...each, variants: ["low", "medium", "high", "max"].map((id) => ({ id })) }))
const NAMES = [Option.none<string>(), Option.some(FAMILY), Option.some(A.id), Option.some(B.id)]
const VARIANTS = [Option.none<string>(), Option.some("low"), Option.some("medium"), Option.some("high"), Option.some("max")]
/** The effort of every role that names none (orchestrator.md's role table). */
const ROLE_EFFORT = "medium"
/** The model of each role that names none: a verifier's the newest Opus, any other's its parent's. */
const UNNAMED = { implementor: ROOT.id, verifier: B.id, worker: ROOT.id }

// The owner (2026-12-21) starts implementors as `anthropic/claude-opus-5-6#medium`: the effort a start names is its own.
// The one exception is the worker's ceiling: at max, unless its work is mechanical, it runs at the role's effort and says so.
seeded("over generated starts the effort sent is the variant named, else the role's, and only a worker's max is lowered", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`effort:${seed}`)
    const oneOf = <T>(items: ReadonlyArray<T>) => Arr.getUnsafe(items, below(random, items.length))
    for (let round = 0; round < 12; round += 1) {
      const role = oneOf(["implementor", "verifier", "worker"] as const)
      const [config, call] = [oneOf(NAMES), oneOf(NAMES)]
      const configAt = Option.flatMap(config, () => oneOf(VARIANTS))
      const callAt = Option.flatMap(call, () => oneOf(VARIANTS))
      const description = oneOf(["Fix the export", "Check the export"])
      const mechanical = oneOf([true, false])
      const own = Option.match(config, {
        onNone: () => ({}),
        onSome: (id) => ({ [role]: { providerID: "anthropic", id, ...Option.match(configAt, { onNone: () => ({}), onSome: (variant) => ({ variant }) }) } }),
      })
      const { start, lines } = yield* boot(seed, EVERY, own)
      const { ran } = yield* start(role, {
        description,
        mechanical,
        ...Option.match(call, {
          onNone: () => ({}),
          onSome: (id) => ({ model: `anthropic/${id}${Option.getOrElse(Option.map(callAt, (variant) => `#${variant}`), () => "")}` }),
        }),
      })
      const newest = (name: string) => name.replace(new RegExp(`^${FAMILY}$`), B.id)
      const [configured, called] = [Option.map(config, newest), Option.map(call, newest)]
      // The config's variant is that of the model it names: a call for another model does not take it.
      const configs = Option.filter(configAt, () => Option.isNone(called) || Option.exists(called, (id) => Option.contains(configured, id)))
      const named = Option.orElse(callAt, () => configs)
      const lowered = Option.filter(named, (variant) => variant === "max" && role === "worker" && !mechanical)
      const variant = Option.getOrElse(Option.filter(named, () => Option.isNone(lowered)), () => ROLE_EFFORT)
      const id = Option.getOrElse(Option.orElse(called, () => configured), () => UNNAMED[role])
      const world = { role, config, configAt, call, callAt, description }
      expect([world, Option.map(ran, (each) => [each.id, each.variant])]).toEqual([world, Option.some([id, variant])])
      const said = Arr.filter(lines, (line) => line.kind === "call").map((line) => Option.fromUndefinedOr(line.lowered))
      expect([world, said]).toEqual([world, [lowered]])
    }
  }),
)
