// Who plans the daily and weekly riffs (the owner's order, 2026-12-16): Gemini 4 Carbon on the Google AI Ultra plan
// first; when that plan refuses or holds the start (its allowance spent, its sign-in expired), Carbon through
// Antigravity's quota (an agy worker); when that refuses or holds too, the root's own model, kept short. Each step's
// refusal or hold moves to the next, and the report's first line says which ran and why. The riff briefs
// (~/.local/state/opencode-riff/daily.md, weekly.md) quote this order and these words; a root runs the steps itself,
// one subagent start each, and reports with `firstLine`.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"

/** One planner, in the order tried. */
export interface Planner {
  readonly id: "ultra" | "antigravity" | "root"
  /** What the report calls it. */
  readonly name: string
  /** The subagent start that runs it: none for the root's own model, which always runs. */
  readonly start: Option.Option<{ readonly agent: string; readonly model: string }>
}

export const PLANNERS: ReadonlyArray<Planner> = [
  { id: "ultra", name: "Gemini 4 Carbon on the Google AI Ultra plan", start: Option.some({ agent: "general", model: "google-ai-plan/gemini-4-carbon" }) },
  { id: "antigravity", name: "Gemini 4 Carbon through Antigravity", start: Option.some({ agent: "agy", model: "antigravity/gemini-4-carbon" }) },
  { id: "root", name: "the root's own model, kept short", start: Option.none() },
]

/** What one start came to: it ran, or it was refused or held, in the words it was given. */
export const Outcome = Schema.TaggedUnion({
  Ran: {},
  Refused: { words: Schema.String },
  Held: { words: Schema.String },
})
export type Outcome = typeof Outcome.Type

/** A start's error or hold, as the subagent tool words it: a hold says "held" (until a time), anything else refuses. */
export const outcomeOf = (words: string): Outcome =>
  Match.value(/\bheld\b|\bhold\b/i.test(words)).pipe(
    Match.when(true, () => Outcome.cases.Held.make({ words: words.trim() })),
    Match.orElse(() => Outcome.cases.Refused.make({ words: words.trim() })),
  )

/** One tried planner and what came of it. */
export interface Step {
  readonly planner: Planner
  readonly outcome: Outcome
}

/** The next planner to try after `trail`: the first not tried while every one tried was refused or held; none once one ran. */
export const nextPlanner = (trail: ReadonlyArray<Step>): Option.Option<Planner> =>
  Option.flatMap(Option.liftPredicate(trail, (steps) => !steps.some((step) => step.outcome._tag === "Ran")), (steps) => Arr.get(PLANNERS, steps.length))

const said = (step: Step): Option.Option<string> =>
  Match.value(step.outcome).pipe(
    Match.tagsExhaustive({
      Ran: () => Option.none<string>(),
      Refused: ({ words }) => Option.some(`${step.planner.name} refused: ${words}`),
      Held: ({ words }) => Option.some(`${step.planner.name} was held: ${words}`),
    }),
  )

/** The report's first line: which planner ran, and why each one before it did not. */
export const firstLine = (trail: ReadonlyArray<Step>): string => {
  const who = Option.match(Arr.findFirst(trail, (step) => step.outcome._tag === "Ran"), { onNone: () => "no planner ran", onSome: (step) => step.planner.name })
  return Arr.match(Arr.getSomes(trail.map(said)), {
    onEmpty: () => `Planned by ${who}.`,
    onNonEmpty: (before) => `Planned by ${who}, because ${before.join("; ")}.`,
  })
}

/** Tries each planner in order with `start` (the root's own model is never started: it always runs): the steps tried and the report's first line. */
export const plan = <E, R>(start: (planner: Planner) => Effect.Effect<Outcome, E, R>): Effect.Effect<{ readonly trail: ReadonlyArray<Step>; readonly line: string }, E, R> =>
  Effect.gen(function* () {
    const trail: Array<Step> = []
    for (let next = nextPlanner(trail); Option.isSome(next); next = nextPlanner(trail)) {
      const planner = next.value
      const outcome = yield* Option.match(planner.start, { onNone: () => Effect.succeed(Outcome.cases.Ran.make({})), onSome: () => start(planner) })
      trail.push({ planner, outcome })
    }
    return { trail, line: firstLine(trail) }
  })
