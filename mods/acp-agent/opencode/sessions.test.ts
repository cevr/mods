import { expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { NOTE_KEY } from "@dotfiles/decider/child-note"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { Sessions } from "../service.ts"
import * as OpenCodeSessions from "./sessions.ts"

/**
 * A host session's metadata as this adapter reads and replaces it whole. Every read and write yields, as the host's
 * own calls do: two writers that both read before either writes are what the lock is for.
 */
const host = () => {
  const state: { metadata: Record<string, unknown> } = { metadata: {} }
  const session = {
    get: ({ sessionID }: { sessionID: string }) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow
        return { id: sessionID, location: { directory: "/nonexistent/loop-probe-x" }, title: Option.some("worker"), metadata: { ...state.metadata } }
      }),
    update: ({ metadata }: { sessionID: string; metadata?: Record<string, unknown> }) =>
      Effect.gen(function* () {
        yield* Effect.yieldNow
        state.metadata = { ...(metadata ?? {}) }
      }),
    context: () => Effect.succeed([]),
  }
  return { ctx: { session } as unknown as Plugin.Context, state }
}

const sessionsOf = (ctx: Plugin.Context) =>
  Effect.map(Layer.build(OpenCodeSessions.layer(ctx)), (services) => Context.get(services, Sessions))

const LINE = "agy: the pool tracks no agy login here, so it started unpaced on login main"

effectTest(
  "two starts writing the same unpaced note set it once: the second reads the first's line and is told so",
  Effect.gen(function* () {
    const { ctx, state } = host()
    const sessions = yield* sessionsOf(ctx)
    const [first, second] = yield* Effect.all([sessions.note("ses_kid", Option.some(LINE)), sessions.note("ses_kid", Option.some(LINE))], { concurrency: 2 })
    expect([first, second].sort()).toEqual([false, true])
    expect(state.metadata).toEqual({ [NOTE_KEY]: LINE })
  }).pipe(Effect.scoped),
  hangGuard("in-memory"),
)

effectTest(
  "a note set beside the model claim keeps both fields: neither write drops the other's",
  Effect.gen(function* () {
    const { ctx, state } = host()
    const sessions = yield* sessionsOf(ctx)
    yield* Effect.all([sessions.runsOn("ses_kid", Option.none()), sessions.note("ses_kid", Option.some(LINE))], { concurrency: 2 })
    expect(state.metadata).toEqual({ agy: true, [NOTE_KEY]: LINE })
  }).pipe(Effect.scoped),
  hangGuard("in-memory"),
)
