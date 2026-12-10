// What a child's news does to its parent: whether it wakes the parent now or rides with the parent's next real wake.
//
// A parent hears of its subagent through the host's inbox. A hand-back, a question, a failure and a death are each
// something the parent acts on, so each wakes it at once. A child that ends its turn while its own background work
// still runs ("waiting") has nothing for the parent to act on: its report follows when that work ends. Waking the
// parent for it starts a turn that only waits again, so that news is held: the parent's dock and subagent list show
// the child waiting (subagent-row.ts), and the held notice is delivered with the parent's next real wake, at most the
// latest one per child. A child's own report, question, failure or death supersedes its held "waiting".
//
// The host admits the waiting notice today (the fork's session/execution/subagent-report.ts `tellWaiting`, a steer a
// running parent turn takes at its next step boundary); this is the rule that admission is to follow.
/** Every kind of news a child gives its parent, for the tests that hold the rule over each. */
export const KINDS = ["handed-back", "asked", "failed", "died", "waiting"] as const
export type ChildNewsKind = (typeof KINDS)[number]

/** What a child told its parent: a waiting notice carries its text and when it was told. */
export type ChildNews =
  | { readonly kind: Exclude<ChildNewsKind, "waiting">; readonly child: string }
  | { readonly kind: "waiting"; readonly child: string; readonly text: string; readonly at: number }

/** What the news does to the parent: wake it now, or hold it for the parent's next real wake. */
export type Delivery = "wake" | "hold"

/** The rule: only a child's waiting is held; everything the parent acts on wakes it. */
export const delivery = (kind: ChildNewsKind): Delivery => {
  if (kind === "waiting") return "hold"
  return "wake"
}

/** A held waiting notice of one child. */
export interface Held {
  readonly child: string
  readonly text: string
  readonly at: number
}

/** The waiting notices one parent holds, by child: at most one each. */
export type Holds = ReadonlyMap<string, Held>

export const empty: Holds = new Map<string, Held>()

/** The parent's holds after `news`: a waiting notice replaces its child's older one; any other news of a child drops its held one. */
export const fold = (holds: Holds, news: ChildNews): Holds => {
  const next = new Map(holds)
  if (news.kind !== "waiting") {
    next.delete(news.child)
    return next
  }
  const older = [...next.values()].some((was) => was.child === news.child && was.at > news.at)
  if (!older) next.set(news.child, { child: news.child, text: news.text, at: news.at })
  return next
}

/**
 * The parent wakes for a real reason (any input that is not a held child's waiting): the held notices go with that
 * wake, oldest first, and the parent holds nothing after it.
 */
export interface Released {
  /** The held notices that go with the wake, oldest first. */
  readonly deliver: ReadonlyArray<Held>
  /** What the parent holds after it. */
  readonly holds: Holds
}

export const release = (holds: Holds): Released => ({
  deliver: [...holds.values()].toSorted((a, b) => a.at - b.at),
  holds: empty,
})
