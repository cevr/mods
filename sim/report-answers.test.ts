// A child's report on the simulated host, against the fork's: a period that ends answered reports every answer the
// child gave to its task since its last report, joined (packages/core/src/session/execution.ts `answers`: each
// finished reply that called no tool after the first user message past the `told` mark; read by
// packages/core/src/session/execution/subagent-report.ts `resolveBody`, joined with `ANSWER_JOIN`). So a reply the
// child gave mid-period (here: before an idle hook kept its execution going) is in the report with the reply after
// it. A new task after the report is answered alone.
import { expect } from "bun:test"
import { Plugin } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import { Effect, Option, Schema } from "effect"
import { simulationTest } from "./seed.ts"
import { call, make, say } from "./world.ts"
import { ANSWER_JOIN } from "./subagents.ts"

const DIRECTORY = "/scratch/report-answers"

/** A probe that, at the child's first idle, admits one notice that keeps its execution going. */
const probe = (child: { id: string }) =>
  Plugin.define({
    id: "sim-answers-probe",
    effect: (ctx) =>
      Effect.gen(function* () {
        const kept = new Set<string>()
        yield* ctx.agent.transform((editor) => editor.update("prober", (agent) => void (agent.mode = "subagent")))
        yield* ctx.session.hook("experimental.idle", (event) =>
          Effect.when(
            Effect.andThen(
              Effect.sync(() => kept.add(event.sessionID)),
              ctx.session.synthetic({ sessionID: SessionID.make(event.sessionID), text: "GO_ON", description: "go on", delivery: "steer", resume: true }),
            ),
            Effect.sync(() => event.sessionID === child.id && !kept.has(event.sessionID)),
          ).pipe(Effect.ignore),
        )
      }),
  })

const Admitted = Schema.Struct({ kind: Schema.Literal("admitted"), sessionID: Schema.String, text: Schema.String })
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Admitted))

simulationTest(
  "a child's report joins every answer of its task since its last report; a new task's report holds its own answer alone",
  Effect.gen(function* () {
    const ids = { root: "" }
    const child = { id: "" }
    const world = make({
      seed: 1,
      script: (request) => {
        if (request.kind === "title") return say("t")
        if (request.sessionID === ids.root) {
          if (!request.text.includes("call_spawn")) return call("call_spawn", "subagent", { agent: "prober", description: "probe child", prompt: "Answer." })
          return say("root noted")
        }
        child.id = request.sessionID
        if (request.text.includes("SECOND_TASK")) return say("THIRD_ANSWER")
        if (request.text.includes("GO_ON")) return say("SECOND_ANSWER")
        return say("FIRST_ANSWER")
      },
    })
    yield* world.load(probe(child), { directory: DIRECTORY })
    ids.root = yield* world.session(DIRECTORY)
    yield* world.prompt(ids.root, "go")
    yield* world.advance(30_000)
    const reports = () =>
      world
        .trace()
        .split("\n")
        .flatMap((line) => Option.toArray(decodeLine(line)))
        .filter((line) => line.sessionID === ids.root && line.text.includes("<background-result"))
        .map((line) => line.text)
    expect(reports().length).toBe(1)
    expect(reports()[0]).toContain(`FIRST_ANSWER${ANSWER_JOIN}SECOND_ANSWER`)
    yield* world.prompt(child.id, "SECOND_TASK")
    yield* world.advance(30_000)
    expect(reports().length).toBe(2)
    expect(reports()[1]).toContain("THIRD_ANSWER")
    expect(reports()[1]).not.toContain("FIRST_ANSWER")
  }),
)
