// The one rule that says whether the front of a session's requests is still the one it held: `stillFront`.
//
// Two entries hold a session's front between compactions: held.ts the system prompt and the tool texts, frozen.ts the
// kernel's own description. The provider caches them as one prefix, so once either is another text, keeping the other
// saves nothing and only leaves the session reading old words. So both carry the same `Mark`, and both ask this rule
// at every request: what drops the one drops the other in that request. A compaction and a deletion drop both too,
// each plugin at the host's same event.
//
// The two plugins see the same request event one after the other. `askedAt` gives both the one time it was first asked,
// so neither expires a request before the other.
import { Clock, Effect, Option, Schema } from "effect"

const HOUR_MS = 3_600_000
/** How long an entry outlives its session's last request: past the longest a provider's cache is kept warm. */
export const KEEP_MS = 24 * HOUR_MS
/** How old an entry's `seen` grows before a request writes it again. */
export const TOUCH_MS = HOUR_MS

/** What a request's front was made for: `hosts` counts the host's own instructions parts, `seen` is when it was asked. */
export const Mark = Schema.Struct({ breaking: Schema.Number, agent: Schema.String, model: Schema.String, hosts: Schema.Number, seen: Schema.Number })
export interface Mark extends Schema.Schema.Type<typeof Mark> {}

/** Whether an entry marked `was` still holds for a request marked `now`. */
export const stillFront = (was: Mark, now: Mark): boolean =>
  was.breaking === now.breaking && was.agent === now.agent && was.model === now.model && was.hosts === now.hosts && now.seen - was.seen < KEEP_MS

/** Whether a request marked `now` writes the entry's `seen` again. */
export const due = (was: Mark, now: Mark): boolean => now.seen - was.seen >= TOUCH_MS

/** A system prompt part that is the host's own instructions, which the host keeps per session itself. */
export const isHostPart = Schema.is(Schema.Struct({ metadata: Schema.Struct({ experimental: Schema.Struct({ instructions: Schema.Array(Schema.Unknown) }) }) }))

/** A request event, as far as its mark reads it. */
export interface Asked {
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly system: ReadonlyArray<object>
}

const times = new WeakMap<Asked, number>()

/** When this request event was first asked about. */
const askedAt = (event: Asked): Effect.Effect<number> =>
  Option.match(Option.fromUndefinedOr(times.get(event)), {
    onSome: (at) => Effect.succeed(at),
    onNone: () => Effect.tap(Clock.currentTimeMillis, (at) => Effect.sync(() => void times.set(event, at))),
  })

/** The mark of a request event, under the breaking mark `breaking`. */
export const markOf = (event: Asked, breaking: number): Effect.Effect<Mark> =>
  Effect.map(askedAt(event), (seen) => ({
    breaking,
    agent: event.agent,
    model: `${event.model.providerID}/${event.model.id}`,
    hosts: event.system.filter((part) => isHostPart(part)).length,
    seen,
  }))
