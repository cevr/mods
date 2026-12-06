// The setup settle-child-attempts.sim.test.ts and settle-child-sources.sim.test.ts share, split so each file keeps
// its CPU budget: the event types, the fixture's latch tools, the formal model's trace and the inbox traces.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Config, Effect, FileSystem, Option, Schema } from "effect"
import type { make } from "./server.ts"
import { CHILD_ROWS } from "../../mods/kernel/opencode/child-row.ts"

export const WORK = "/scratch/lifecycle"
export const OTHER = "/scratch/unrelated"
export const type = {
  start: "session.execution.started",
  fail: "session.execution.failed",
  step: "session.step.failed",
  retry: "session.retry.scheduled",
  recover: "session.execution.interrupted",
  end: "session.execution.succeeded",
}

export type FixtureEvent = {
  readonly type: string
  readonly id: string
  readonly created: number
  readonly location?: { readonly directory: string; readonly workspaceID?: string }
  readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version: number }
  readonly data: Readonly<Record<string, Schema.Json>>
}

export const LatchInput = Schema.Struct({
  child: Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID")),
  phase: Schema.Literals(["held", "opened", "cancelled"]),
})
export const fixtureLatch = (plugin: ReturnType<typeof make>) =>
  Plugin.define({
    id: plugin.id,
    effect: Effect.fn("LifecycleFixture.install")(function* (ctx) {
      yield* plugin.effect(ctx)
      yield* ctx.tool.transform((editor) => editor.add({
        name: "fixture_latch", description: "Seed the host's latch metadata in the simulator only.", input: LatchInput,
        execute: (input) => {
          const latch = { hold: "pace", reason: "simulated hold", opensAt: 1_600_000, at: 1 }
          const metadata = latchMetadata(input.phase, latch)
          return ctx.session.update({ sessionID: input.child, metadata }).pipe(
            Effect.as({ content: [{ type: "text" as const, text: "fixture updated" }] }),
            Effect.mapError(() => new Tool.Error({ message: "fixture latch update failed" })),
          )
        },
      }))
      yield* ctx.tool.transform((editor) => editor.add({
        name: "fixture_child_row", description: "Read the existing child row owner RPC.", input: Schema.Struct({ child: Schema.String }),
        execute: ({ child }) => ctx.rpc(CHILD_ROWS).read({ children: [child] }).pipe(
          Effect.map((reply) => ({ content: [{ type: "text" as const, text: Schema.encodeSync(Schema.fromJsonString(Schema.Json))(reply) }] })),
          Effect.mapError(() => new Tool.Error({ message: "fixture could not read child row" })),
        ),
      }))
    }),
  })

export const latchMetadata = (
  phase: typeof LatchInput.Type.phase,
  latch: { readonly hold: string; readonly opensAt: number },
): Schema.JsonObject => {
  if (phase === "opened") return {}
  if (phase === "cancelled") return { latch: { ...latch, cancelledAt: 1_400_000 } }
  return { latch }
}

export const QuintTrace = Schema.fromJsonString(Schema.Struct({
  states: Schema.Array(Schema.Struct({
    s: Schema.Struct({ trace: Schema.String, phase: Schema.Struct({ tag: Schema.String }), end: Schema.Struct({ tag: Schema.String }) }),
  })),
}))
export const modelTrace = (variable: string) =>
  Config.schema(Schema.String, variable).pipe(
    Effect.option,
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeed(Option.none()),
      onSome: (path) => Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { states } = yield* Schema.decodeUnknownEffect(QuintTrace)(yield* fs.readFileString(path))
        return Option.some(states.map(({ s }) => [s.trace, `${s.phase.tag}/${s.end.tag}`]))
      }).pipe(Effect.provide(BunServices.layer)),
    })),
  )

export const formalPhase = (line: string) => {
  if (line.includes("undetermined (background command ended")) return "ResultUndetermined/Failed"
  if (line.includes("continuing (shell")) return "ShellWork/Failed"
  if (line.includes("continuing (awaiting host wake")) return "WakePending/Failed"
  if (line.includes("settled: failed")) return "Settled/Failed"
  if (line.includes("settled: succeeded")) return "Settled/Ok"
  if (line.includes(" running")) return "Active/NoEnd"
  return line
}
export const reversed = (reverse: boolean, first: string, second: string) => {
  if (reverse) return { inboxID: second }
  return { inboxID: first }
}

export const foreignLocation = (directory: string) => {
  if (directory === WORK) return {}
  return { location: { directory } }
}

export type Recreation = "created" | "deleted" | "foreign-delete" | "foreign-workspace" | "wrong-aggregate" | "marker" | "same-marker"
export type InboxTrace = "exact" | "reuse" | "hole" | "gap" | "hidden-reuse"
