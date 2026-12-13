// Where an asker stands in its tree, as the letter its root gets says it
// (owner, 2026-12-13: an ask from any depth goes to the root of its tree, and
// the root is told how deep the asker is and whose child it is). Subagents nest
// as deep as the pool allows, so the root may read a question from a session
// many levels down that it never started: the ancestry names each session from
// the root to the asker, in order, with the description its starter gave it
// (the fork titles a subagent with it: core tool/plugin/subagent.ts
// `title: input.description`), its agent and whether it runs, waits or
// finished. A long chain is shown whole up to `MAX_SHOWN` sessions and cut in
// the middle past it, by name: the root, the root's own child, the asker's
// parent and the asker always show.
import { Option, Schema } from "effect"

/** Whether a session runs a turn, waits (idle, its work or a subagent below it still to come), or finished (archived or gone). */
export const LinkState = Schema.Literals(["running", "waiting", "finished"])
export type LinkState = typeof LinkState.Type

/** One session of the chain. */
export const Link = Schema.Struct({
  sessionID: Schema.String,
  /** Its title: for a subagent, the description its starter gave it (its role, unit and round). */
  description: Schema.String,
  agent: Schema.optional(Schema.String),
  state: LinkState,
})
export type Link = typeof Link.Type

/**
 * The asker's place in its tree, as the root reads it: `depth` (1 is the root's own child), `chain` from the root to the
 * asker, `task` what the asker was started to do (its description), and `line`, the same in one readable line.
 */
export const Ancestry = Schema.Struct({
  depth: Schema.Number,
  chain: Schema.Array(Link),
  task: Schema.String,
  line: Schema.String,
})
export type Ancestry = typeof Ancestry.Type

/** The most sessions a line names before it cuts the middle. */
export const MAX_SHOWN = 6

/** A session as a line names it: its description (its id when it has none), with its agent and state. */
const named = (link: Link): string => {
  const description = link.description.replace(/\s+/g, " ").trim()
  const agent = link.agent?.trim() ?? ""
  const shown = Option.getOrElse(Option.liftPredicate(description, (text) => text !== ""), () => link.sessionID)
  return `${shown} (${[agent, link.state].filter((part) => part !== "").join(", ")})`
}

/**
 * The chain as one line, root first: `depth 3 · A (orchestrator, waiting) > B (implementor, waiting) > C (worker, running)`.
 * Past `shown` sessions (at least 4) the middle goes, as `… 7 more …`, keeping the first and last halves: the root and its
 * own child, the asker's parent and the asker.
 */
export const lineOf = (chain: ReadonlyArray<Link>, shown = MAX_SHOWN): string => {
  const depth = Math.max(0, chain.length - 1)
  const keep = Math.max(4, shown)
  if (chain.length <= keep) return `depth ${depth} · ${chain.map(named).join(" > ")}`
  const head = chain.slice(0, Math.ceil(keep / 2))
  const tail = chain.slice(chain.length - Math.floor(keep / 2))
  const cut = chain.length - head.length - tail.length
  return `depth ${depth} · ${[...head.map(named), `… ${cut} more …`, ...tail.map(named)].join(" > ")}`
}

/** The ancestry of the chain's last session, `chain` running from the root to it. */
export const ancestryOf = (chain: ReadonlyArray<Link>): Ancestry => ({
  depth: Math.max(0, chain.length - 1),
  chain: [...chain],
  task: chain.at(-1)?.description ?? "",
  line: lineOf(chain),
})
