// The words of the frame around the transcript, without rendering: the top
// bar's cost, the splash's model line, the tray's model and usage, the
// dock's counts and the loader's spinner.
import { Option } from "effect"
import type { Session } from "./session.ts"

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

/** A session's cost as the top bar shows it: `$0.42`. */
export function cost(dollars: number) {
  return money.format(dollars)
}

/** The model the prompt sends to, as the host's model picker holds it. */
export type CurrentModel = { readonly providerID: string; readonly modelID: string; readonly variant?: string | undefined }

/**
 * The splash's model line: a subagent runs its own model, not the prompt's,
 * so its session's model shows; any other session shows the prompt's.
 */
export function splashModel(session: Session | undefined, current: CurrentModel | undefined) {
  const own = session?.parentID ? session.model : undefined
  if (own) return `${own.providerID}/${own.id}`
  return current ? `${current.providerID}/${current.modelID}` : ""
}

/** The splash's agent line: a subagent's own agent, none for a session the reader drives. */
export function splashAgent(session: Session | undefined) {
  return session?.parentID ? session.agent : undefined
}

/** Token counts the way Prime's tray shows them: `850`, `64k`, `1.2M`. */
export function compactTokens(tokens: number) {
  if (tokens < 1000) return String(tokens)
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`
  return `${(tokens / 1_000_000).toFixed(1)}M`
}

/** How full the context is, as the host counts it; `rate` is the latest step's output tokens per second. */
export type Usage = {
  readonly tokens: number
  readonly percent?: number | undefined
  readonly cache?: number | undefined
  readonly rate?: number
}

/**
 * The tray's usage: `64k`, or `64k (32%)` when the host knows the window,
 * then ` · cache 95%` when the latest turn's cache share is known, then
 * ` · 84 tok/s` for the latest step's output rate (usage.ts).
 */
export function usageLabel(usage: Usage | undefined) {
  if (!usage) return undefined
  const context = usage.percent === undefined ? compactTokens(usage.tokens) : `${compactTokens(usage.tokens)} (${usage.percent}%)`
  const cache = usage.cache === undefined ? "" : ` · cache ${usage.cache}%`
  const rate = Option.fromNullishOr(usage.rate).pipe(
    Option.filter((value) => Number.isFinite(value) && value >= 1),
    Option.match({ onNone: () => "", onSome: (value) => ` · ${value} tok/s` }),
  )
  return `${context}${cache}${rate}`
}

/**
 * The usage's short form: `42%/99%`, the context share then the latest turn's cache share; `42%` with no cache
 * figure yet, and the token count (`64k/0%`) where the host does not know the window.
 */
export function usageShort(usage: Usage) {
  const context = Option.match(Option.fromNullishOr(usage.percent), { onNone: () => compactTokens(usage.tokens), onSome: (percent) => `${percent}%` })
  return Option.match(Option.fromNullishOr(usage.cache), { onNone: () => context, onSome: (cache) => `${context}/${cache}%` })
}

/** The families a model id names, its short form: the first of these that is a whole part of the id. */
const FAMILIES = ["fable", "opus", "sonnet", "haiku", "mythos", "gemini", "grok", "kimi", "glm", "qwen", "deepseek", "llama", "mistral"]

/** Parts of an id that say nothing of the model: versions, dates and release words. */
const NOISE = /^(v?\d[\d.]*[a-z]?|latest|preview|instruct|chat|exp|experimental|thinking|beta|alpha|it|hf|fp\d+)$/

/**
 * A model id's short form, one word: its family where it names one (`claude-fable-5-2` → `fable`,
 * `gemini-2.5-pro` → `gemini`), `gpt-` with its version for OpenAI's (`gpt-5.1-codex` → `gpt-5.1`), else its
 * last part that is not a version, a date or a release word, whole (`acme/models/nova-max-instruct-2025-11-01` →
 * `max`).
 */
export function modelWord(modelID: string) {
  const name = modelID.slice(modelID.lastIndexOf("/") + 1).toLowerCase()
  const parts = name.split(/[-_:\s]+/).filter(Boolean)
  return Option.firstSomeOf([
    Option.map(Option.fromNullishOr(/(?:^|[^a-z])gpt-(\d+(?:\.\d+)?[a-z]?)(?=$|[^a-z0-9.])/.exec(name)), (gpt) => `gpt-${gpt[1]}`),
    Option.fromNullishOr(FAMILIES.find((word) => parts.includes(word))),
    Option.fromNullishOr(parts.filter((part) => !NOISE.test(part)).at(-1)),
    Option.fromNullishOr(parts.at(-1)),
  ]).pipe(Option.getOrElse(() => name))
}

/** The tray's model: `claude-opus:high` with a variant, else the model alone. */
export function trayModel(current: CurrentModel | undefined) {
  if (!current) return ""
  return current.variant ? `${current.modelID}:${current.variant}` : current.modelID
}

/**
 * The tray's model with a queued switch beside it: `claude-opus:high → claude-fable queued`, until the
 * switch applies (at the next compaction, or the wake after the cache expired) or is cancelled; the model alone else.
 */
export function trayModelQueued(now: string, next: Option.Option<string>) {
  return Option.match(next, { onNone: () => now, onSome: (queued) => `${now || "?"} → ${queued} queued` })
}

/** `1 shell`, `2 shells`. */
export function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

/**
 * Whether the dock's count line shows: while a subagent works, a job or shell
 * runs, or an automation is pending. With all of them at zero it is not drawn, not even as a blank row. An
 * unread notice keeps it too, since the dock is where it is counted until the
 * next turn reads it.
 */
export function dockShown(input: {
  readonly subagents: number
  /** The running jobs and shells, counted once (jobs.ts `runningRows`). */
  readonly jobs: number
  /** The pending alarms and monitors, one list (wakes.ts `automationEntries`). */
  readonly automations: number
  readonly notices: number
}) {
  return Object.values(input).some((count) => count > 0)
}
