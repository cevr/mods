// The ask_orchestrator tool as installed: a header longer than the questions plugin keeps (30 characters) is cut to
// fit, so the question is delivered, never dropped by the plugin's refusal of the whole call.
import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Exit, Option } from "effect"
import { it } from "effect-bun-test"
import { ASK_ORCHESTRATOR, type AskOrchestratorInput } from "../asking.ts"
import { install, type Questions } from "./asking.ts"

const HEADER_MAX = 30
type Execute = (input: AskOrchestratorInput, context: { readonly sessionID: string }) => Effect.Effect<unknown, unknown>
type Asked = NonNullable<AskOrchestratorInput["questions"]>

/** The ask tool over a questions plugin that refuses a header past its maximum, as the real one does, and the puts it took. */
const asked = (input: AskOrchestratorInput) =>
  Effect.gen(function* () {
    const puts: Array<Asked> = []
    const tools = new Map<string, Execute>()
    const refuses = (sent: Asked) => sent.some((each) => [...Option.getOrElse(Option.fromUndefinedOr(each.header), () => "")].length > HEADER_MAX)
    const questions: Questions = {
      put: (put) =>
        Effect.sync(() => {
          const sent = Option.getOrElse(Option.fromUndefinedOr(put.questions), (): Asked => [])
          if (refuses(sent)) return { ok: false, message: "question 1: the header is longer than 30 characters" }
          puts.push(sent)
          return { ok: true, opened: sent.map((each, at) => ({ id: `q${at + 1}`, question: each.question, assume: each.assume })) }
        }),
      reply: () => Effect.succeed({ ok: true }),
    }
    const editor = { add: (tool: { readonly name: string; readonly execute: Execute }) => void tools.set(tool.name, tool.execute) }
    const ctx: Plugin.Context = Object.assign(Object.create(null), {
      tool: { transform: (edit: (each: typeof editor) => void) => Effect.sync(() => edit(editor)), hook: () => Effect.void },
      agent: { transform: () => Effect.void },
    })
    const family = { parentOf: (id: string) => Effect.succeed(Option.liftPredicate("ses_parent", () => id === "ses_child")), directoryOf: () => Effect.succeed("/nonexistent/asking-probe") }
    yield* install(ctx, questions, family, { look: { exists: () => Effect.succeed(false) } })
    const execute = Option.getOrThrow(Option.fromUndefinedOr(tools.get(ASK_ORCHESTRATOR)))
    const exit = yield* Effect.exit(execute(input, { sessionID: "ses_child" }))
    return { delivered: Exit.isSuccess(exit), puts }
  })

describe("ask_orchestrator's header", () => {
  it.effect("a header over 30 characters is cut to 30 and the question is delivered; one within it goes as written", () =>
    Effect.gen(function* () {
      const long = "A header that runs well past the thirty characters"
      const seen = yield* Effect.scoped(asked({ questions: [{ question: "Which port?", header: long, assume: "8080" }, { question: "Which host?", header: "Host", assume: "local" }] }))
      expect(seen.delivered).toBe(true)
      expect(seen.puts).toEqual([[{ question: "Which port?", header: [...long].slice(0, HEADER_MAX).join("").trimEnd(), assume: "8080" }, { question: "Which host?", header: "Host", assume: "local" }]])
    }),
  )
})
