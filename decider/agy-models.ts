// The models an agy worker may run (one rule every reader shares, as sabbath.ts is): Gemini Helium, Neon and Carbon, at any effort (the owner's rule, 2026-12-16:
// "only the three, refuse everything else"). Hydrogen was replaced by Helium on 2026-12-19 (the owner's rule: same class, the next step up).
// Every entry point of an agy worker asks this one check before anything
// is spent: the acp agent's start, follow-up and the conversation it opens, and the antigravity tool's gate. Pure.
import { Option } from "effect"

/** The three, cheapest first (their weights: mods/pool/antigravity/data.ts `weights`). */
export const PLAN_MODELS = ["gemini-helium", "gemini-4-neon", "gemini-4-carbon"] as const

const ADMITTED = /^(?:gemini-helium|gemini-4-(?:neon|carbon))(?:[-#][a-z]+)?$/

/** A model as a caller may write it, its agent's or provider's prefix cut (`agy/…`, `external/agy/…`, `antigravity/…`). */
const bare = (model: string): string => model.trim().toLowerCase().replace(/^(?:external\/)?agy\//, "").replace(/^antigravity\//, "")

/** None when `model` is one of the three; else the words a start or follow-up on it is refused with. */
export const planRefusal = (model: string): Option.Option<string> =>
  Option.map(Option.liftPredicate(model, (asked) => !ADMITTED.test(bare(asked))), (asked) =>
    `Antigravity runs only Gemini Helium, Neon and Carbon (${PLAN_MODELS.join(", ")}, any effort): "${asked}" is refused, and nothing was started or sent.`,
  )
