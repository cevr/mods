// The host laws on the world, at every seed: the law probe (sim/server.ts)
// loaded into the world runs each law from inside it, as tests/host-laws.test.ts
// runs it in real OpenCode. And no operation the world's context offers stands
// without a law: every one of them is named by one.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Predicate, Schema, Stream } from "effect"
import { OPERATIONS } from "./context.ts"
import { HOST_LAWS, type Law, LAWS, probeOf } from "./host-laws.ts"
import { lawLine, lawsOn } from "./law-world.ts"
import { simulationRunner, simulationTest } from "./seed.ts"
import { BROKEN, DONE, KEPT, LAW_FOLDER, LAW_LIMIT_MS, NAMES, outcome } from "./law-names.ts"
import { runLaws } from "./server.ts"
import * as World from "./world.ts"

const { seeded } = simulationRunner("sim/host-laws.test.ts")

simulationTest("session.context has only fork messages; each terminal tool event sees its already committed tool part", Effect.gen(function* () {
  const evidence: Array<string> = []
  const decode = Schema.decodeUnknownEffect(Schema.toType(Schema.Array(SessionMessage.Info)))
  const probe = Plugin.define({
    id: "sim-context-shape",
    effect: (ctx) => Effect.gen(function* () {
      const read = (sessionID: Parameters<typeof ctx.session.context>[0]["sessionID"], call: string) =>
        ctx.session.context({ sessionID }).pipe(
          Effect.flatMap((messages) => decode(messages, { onExcessProperty: "error" })),
          Effect.map((messages) => messages.filter((message) => message.type === "assistant").flatMap((message) => message.content)),
          Effect.flatMap((parts) => Effect.fromOption(Arr.findFirst(parts, (part): part is SessionMessage.AssistantTool => part.type === "tool" && part.id === call))),
          Effect.map((part) => part.state.status),
          Effect.orDie,
        )
      yield* ctx.tool.transform((editor) => editor.add({
        name: "context_probe",
        description: "Read its own context.",
        input: Schema.Struct({ refuse: Schema.Boolean }),
        execute: ({ refuse }, call) => read(call.sessionID, call.id).pipe(
          Effect.tap((status) => Effect.sync(() => void evidence.push(`${call.id} during ${status}`))),
          Effect.flatMap(() => {
            if (refuse) return Effect.fail(new Tool.Error({ message: "probe failed" }))
            return Effect.succeed({ content: [{ type: "text", text: "probe passed" }] as const })
          }),
        ),
      }))
      yield* ctx.event.subscribe({ types: ["session.tool.success", "session.tool.failed"] }).pipe(
        Stream.runForEach(({ type, data }) => read(data.sessionID, data.id).pipe(
          Effect.map((status) => void evidence.push(`${data.id} ${type} ${status}`)),
        )),
        Effect.forkScoped({ startImmediately: true }),
      )
    }),
  })
  const directory = "/scratch/context-law"
  const world = World.make({
    seed: 1,
    script: ({ kind, text }) => {
      if (kind === "title") return World.say("Context law")
      if (text.includes("tool call_bad")) return World.say("Done")
      if (text.includes("tool call_ok")) return World.call("call_bad", "context_probe", { refuse: true })
      return World.call("call_ok", "context_probe", { refuse: false })
    },
  })
  yield* world.load(probe, { directory })
  const session = yield* world.session(directory)
  yield* world.prompt(session, "Check success, then error")
  yield* world.until(() => evidence.length >= 4, 30_000)
  expect(evidence).toEqual([
    "call_ok during running",
    "call_ok session.tool.success completed",
    "call_bad during running",
    "call_bad session.tool.failed error",
  ])
}))

describe("the host laws on the world", () => {
  // One world per seed runs every law but the kernel's (sim/host-laws-kernel.test.ts runs those); each law's test reads
  // its own line of that run, as the real run's tests do.
  for (const law of HOST_LAWS)
    seeded(law.name, ({ seed, expect: check }) =>
      Effect.gen(function* () {
        const lines = yield* lawsOn(HOST_LAWS, seed)
        check(outcome(lines, law.name)).toEqual([`${KEPT}${law.name}`])
      }),
    )

  simulationTest(
    "the real run names the same laws, in the same order",
    Effect.sync(() => expect(LAWS.map((law) => law.name)).toEqual([...NAMES])),
  )

  simulationTest(
    "every operation the world's context offers is named by a law, and the context offers nothing else",
    Effect.gen(function* () {
      const named = new Set(LAWS.flatMap((law) => law.operations))
      expect(OPERATIONS.filter((operation) => !named.has(operation))).toEqual([])
      const offered: Array<string> = []
      const world = World.make({ seed: 1, script: () => World.say("") })
      const walker: Plugin.Plugin = {
        id: "dotfiles-opencode.sim-walker",
        effect: (ctx) => Effect.sync(() => void offered.push(...operationsOf(ctx))),
      }
      yield* world.load(walker, { directory: "/scratch/walk" })
      expect(offered.toSorted()).toEqual([...OPERATIONS].toSorted())
    }),
  )

  simulationTest(
    "a law that never ends breaks on its time limit, naming it, and the laws after it still run",
    Effect.gen(function* () {
      const world = World.make({ seed: 1, script: () => World.say("") })
      const laws: ReadonlyArray<Law> = [
        { name: "hangs", operations: [], check: () => Effect.never },
        { name: "after", operations: [], check: () => Effect.void },
      ]
      const runner: Plugin.Plugin = {
        id: "dotfiles-opencode.sim-law-limit",
        effect: (ctx) =>
          Effect.gen(function* () {
            const probe = yield* probeOf(ctx)
            yield* Effect.forkScoped(runLaws(laws, ctx, probe))
          }),
      }
      yield* world.load(runner, { directory: `/scratch/${LAW_FOLDER}` })
      const took = yield* world.until(() => world.logs().some((line) => line.message === DONE), 20 * 60_000, 1_000)
      expect(world.logs().flatMap(lawLine)).toEqual([`${BROKEN}hangs: ran past its limit of ${LAW_LIMIT_MS / 1000} s on the host's clock`, `${KEPT}after`])
      // A hang names itself within about two minutes of the host's clock, not after the real run's 300 s.
      expect(took).toBeLessThan(125_000)
    }),
  )
})

/** The paths of what a context offers: its data, its domains' operations, and an operation that is itself a domain (`rpc`). */
const operationsOf = (ctx: Plugin.Context) =>
  Object.entries(ctx).flatMap(([key, value]): ReadonlyArray<string> => {
    if (key === "options" || key === "location") return [key]
    const inner = Object.keys(value).map((name) => `${key}.${name}`)
    if (Predicate.isFunction(value)) return [key, ...inner]
    return inner
  })
