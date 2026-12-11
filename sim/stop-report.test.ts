// The owner's stop of a session on the simulated host, against the fork's: a running subagent stopped reports
// cancelled to its parent once (packages/core/src/session/execution/subagent-report.ts `resolveBody`: an interrupted
// period reports status "cancelled" with body "Subagent cancelled"; packages/plugin/src/effect/session.ts `stop`: "A
// running subagent reports cancelled to its parent once"). A second stop of it, now idle, reports nothing more, and a
// root's stop reports to no one.
import { expect } from "bun:test"
import { Plugin } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import { Effect, Schema } from "effect"
import { simulationTest } from "./seed.ts"
import { call, make, say } from "./world.ts"
import { CANCELLED } from "./subagents.ts"

const DIRECTORY = "/scratch/stop-report"

/** A probe whose `hang` tool never ends, and that keeps its plugin context for the stops. */
const probe = (ctxs: Array<Plugin.Context>) =>
  Plugin.define({
    id: "sim-stop-probe",
    effect: (ctx) =>
      Effect.sync(() => void ctxs.push(ctx)).pipe(
        Effect.andThen(ctx.agent.transform((editor) => editor.update("prober", (agent) => void (agent.mode = "subagent")))),
        Effect.andThen(ctx.tool.transform((editor) => editor.add({ name: "hang", description: "never ends", input: Schema.Struct({}), execute: () => Effect.never }))),
        Effect.asVoid,
      ),
  })

/** The parent's reports, by child: the host's record of each. */
const ReportLine = Schema.Struct({ kind: Schema.Literal("subagent-report"), childID: Schema.String, state: Schema.String })
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ReportLine))

simulationTest(
  "a running subagent's stop reports cancelled to its parent once; a second stop and a root's stop report nothing",
  Effect.gen(function* () {
    const ctxs: Array<Plugin.Context> = []
    const ids = { root: "" }
    const world = make({
      seed: 1,
      script: (request) => {
        if (request.kind === "title") return say("t")
        if (request.sessionID === ids.root) {
          if (!request.text.includes("call_spawn")) return call("call_spawn", "subagent", { agent: "prober", description: "probe child", prompt: "Hang." })
          return call("call_root_hang", "hang", {})
        }
        return call("call_child_hang", "hang", {})
      },
    })
    yield* world.load(probe(ctxs), { directory: DIRECTORY })
    ids.root = yield* world.session(DIRECTORY)
    yield* world.prompt(ids.root, "go")
    yield* world.advance(20_000)
    const child = world.asked().find((asked) => asked.sessionID !== ids.root)?.sessionID ?? ""
    expect(child).not.toBe("")
    expect([world.sessions.get(ids.root)?.running, world.sessions.get(child)?.running]).toEqual([true, true])
    const reports = () => world.trace().split("\n").flatMap((line) => decodeLine(line).pipe((read) => (read._tag === "Some" ? [read.value] : [])))
    const stop = (sessionID: string) => ctxs[0]!.session.stop({ sessionID: SessionID.make(sessionID) })
    yield* stop(child)
    yield* world.advance(5_000)
    expect(reports().map(({ childID, state }) => [childID, state])).toEqual([[child, "cancelled"]])
    // What the parent is sent: the fork's tag, state cancelled, its body.
    expect(world.trace().split("\n").some((line) => line.includes('"admitted"') && line.includes(ids.root) && line.includes(`state=\\"cancelled\\"`) && line.includes(CANCELLED))).toBe(true)
    // Again, now idle: nothing more.
    yield* stop(child)
    yield* world.advance(5_000)
    expect(reports().length).toBe(1)
    // The root has no parent: its stop reports to no one.
    yield* stop(ids.root)
    yield* world.advance(5_000)
    expect(reports().length).toBe(1)
  }),
)
