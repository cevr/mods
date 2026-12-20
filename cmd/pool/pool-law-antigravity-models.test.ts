// Antigravity runs only Gemini Helium, Neon and Carbon (the owner's rule, 2026-12-16; Helium replaced Hydrogen on 2026-12-19).
// One check (decider/agy-models.ts `planRefusal`) refuses any other model at every entry point of an agy worker
// before anything is spent: the acp agent's start and follow-up (its named model, and the model a conversation opens
// or is loaded on when none is named), and the antigravity tool's gate. The words name the three and the model asked.
// A worker already running on another model is not killed: the turn it runs ends as it would; its next turn is
// refused before its prompt is sent, and a follow-up that names one of the three runs it again on that model.
import { describe } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "effect-bun-test"
import { PLAN_MODELS, planRefusal } from "@dotfiles/decider/agy-models"
import { done, layer as doubles, makeSeen } from "@dotfiles/opencode-acp-agent/memory/doubles"
import * as Model from "@dotfiles/opencode-acp-agent/model"
import type { Source } from "@dotfiles/opencode-pool/antigravity/source"
import { answer } from "@dotfiles/opencode-pool/antigravity/tool"

const THREE = "Gemini Helium, Neon and Carbon"
const NOW = Date.parse("2026-12-02T17:00:00Z")
const PREFIXES = ["", "agy/", "external/agy/", "antigravity/"]
const EFFORTS = ["", "-low", "-medium", "-high", "-xhigh", "#medium"]
const ADMITTED = ["gemini-helium", "gemini-4-neon", "gemini-4-carbon"]

/** A child session the host stored before Helium replaced Hydrogen: agy reports it running on this model when loaded. */
const STORED_SESSION = { sessionID: "ses_kid", agyModel: "gemini-4-hydrogen-high" }

describe("the one check", () => {
  it.effect("admits the three, at any effort and under any prefix", () =>
    Effect.sync(() => {
      expect(PLAN_MODELS).toEqual(["gemini-helium", "gemini-4-neon", "gemini-4-carbon"])
      for (const prefix of PREFIXES)
        for (const base of ADMITTED)
          for (const effort of EFFORTS)
            expect(planRefusal(`${prefix}${base}${effort}`)).toEqual(Option.none())
    }))

  it.effect("refuses every other model, Hydrogen in every prefix and effort form, with words that name the three and the model asked", () =>
    Effect.sync(() => {
      for (const model of ["gemini-4-argon-high", "claude-opus-5-5", "gpt-5", "gemini-fake", "gemini-4-neonx", "gemini-3-pro", "gemini-4-helium"])
        {
          const words = Option.getOrThrow(planRefusal(model))
          expect(words).toContain(THREE)
          expect(words).toContain(`"${model}"`)
        }
      for (const prefix of PREFIXES)
        for (const effort of EFFORTS) {
          const model = `${prefix}gemini-4-hydrogen${effort}`
          const words = Option.getOrThrow(planRefusal(model))
          expect(words).toContain(THREE)
          expect(words).toContain(`"${model}"`)
        }
    }))
})

/** A worker turn on the doubles, with the conversation agy opens on `current` when no model is named. */
const turnOn = (asked: Option.Option<string>, current: string) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const seen = yield* makeSeen
    yield* Ref.set(seen.current, current)
    const services = yield* Layer.build(Layer.provide(Model.layer(), doubles(seen, [done("Wrote it.", 100, 10)])))
    const workers = Context.get(services, Model.Workers)
    const exit = yield* Effect.exit(workers.turn({ model: asked, sessionID: "ses_kid", prompt: "write it", text: () => Effect.void, hold: () => Effect.void }))
    return { exit, prompts: yield* Ref.get(seen.prompts), turns: yield* Ref.get(seen.turns) }
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

const refusedWith = (exit: Exit.Exit<unknown, { readonly message: string }>, model: string) => {
  const message = Option.getOrElse(Option.map(Exit.findErrorOption(exit), (failed) => failed.message), () => "no failure")
  expect(message).toContain(THREE)
  expect(message).toContain(`"${model}"`)
}

describe("the acp agent's worker", () => {
  it.effect("a start naming another model, Hydrogen included, is refused before agy is asked anything", () =>
    Effect.forEach(["gemini-4-hydrogen-high", "gemini-4-argon-high", "claude-opus-5-5"], (model) =>
      Effect.map(turnOn(Option.some(model), "gemini-4-neon-high"), (ran) => {
        refusedWith(ran.exit, model)
        expect([ran.prompts, ran.turns]).toEqual([[], []])
      }), { discard: true }))

  it.effect("a start naming none runs on agy's default when it is one of the three", () =>
    Effect.map(turnOn(Option.none(), "gemini-helium-high"), (ran) => {
      expect(Exit.isSuccess(ran.exit)).toBe(true)
      expect(ran.prompts).toEqual(["write it"])
    }))

  it.effect("a conversation agy opens or loads on another model (its default, or a worker running from before) sends no prompt", () =>
    Effect.map(turnOn(Option.none(), "gemini-4-argon-high"), (ran) => {
      refusedWith(ran.exit, "gemini-4-argon-high")
      expect([ran.prompts, ran.turns]).toEqual([[], []])
    }))

  it.effect("a stored session that ran on Hydrogen loads without a crash and its follow-up is refused in words", () =>
    Effect.map(turnOn(Option.none(), STORED_SESSION.agyModel), (ran) => {
      refusedWith(ran.exit, STORED_SESSION.agyModel)
      expect([ran.prompts, ran.turns]).toEqual([[], []])
    }))

  it.effect("a follow-up naming one of the three runs, whatever agy's default", () =>
    Effect.map(turnOn(Option.some("gemini-helium-high"), "claude-opus-5-5"), (ran) => {
      expect(Exit.isSuccess(ran.exit)).toBe(true)
      expect(ran.prompts).toEqual(["write it"])
    }))
})

describe("the antigravity tool's gate", () => {
  it.effect("a gate for another model is refused in words, and the source is never asked", () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make(0)
      const never = Effect.die("a refused gate asks the source nothing")
      const source: Source = {
        lines: never,
        open: () => never,
        record: () => never,
        clear: () => never,
        read: () => never,
        report: never,
        gate: () => Effect.andThen(Ref.update(asked, (n) => n + 1), never),
        heartbeat: () => never,
        release: () => never,
      }
      for (const model of ["gemini-4-hydrogen-high", "gemini-4-argon-high"]) {
        const words = yield* answer(Option.some(source), { action: "gate", model })
        expect(words).toContain(THREE)
        expect(words).toContain(`"${model}"`)
      }
      expect(yield* Ref.get(asked)).toBe(0)
    }))
})
