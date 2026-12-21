// Each session's kernel description, frozen at its first request and again at
// the first one after each compaction, so the tool definitions at the front of
// the cached prompt stay byte for byte the same in between. A compaction
// rewrites the prompt anyway, so the session's entry is dropped there
// (`forget`): its next request freezes the current description and direct
// tools, as a new session's does, and no earlier change is told again.
//
// While the kernel is the runtime, its description lists the tools it
// reaches (description.ts). That list moves: an MCP server connects or
// reconnects, a plugin reloads and its tools come back, a tool leaves. A new
// description rewrites the very first segment of the prompt, so every request
// after it writes the whole prompt to the cache again. Here a session keeps
// the description its first request offered. The runtime still reaches every
// live tool, and a change in the tools is told once, in a message
// (`notice`), never by a new description. A subagent is its own session, so
// it freezes its own at its first request.
//
// The tools the host offers directly beside the kernel (the `direct` option)
// are frozen the same way: the set the first request carried is the set every
// later request carries. A request hook can drop a tool but not add one, so a
// direct tool that joins mid-session is reached from a cell only, and one
// that leaves is gone until it comes back.
//
// The runtime writes the live description without knowing the session
// (`describe`); the request hook knows the session and sees that text. So
// `describe` keeps the tools each text it wrote names, by the text, and
// `offer` reads them back from the text the request carries.
import { Array as Arr, Effect, Hash, Option, Order, Schema, Semaphore } from "effect"
import type { Json } from "./frame.ts"
import { firstSentence } from "./summary.ts"
import { pathOf, reachable, type Reached } from "./tools.ts"

/** The storage key prefix of a session's frozen description: `kernel-catalog:<sessionID>`. */
export const FROZEN_PREFIX = "kernel-catalog:"

/** How many live descriptions `describe` remembers: a few registry states are live at once, one per permission set. */
export const REMEMBERED = 32

/**
 * One session's entry: the description its first request offered, the
 * `stamp` of the kernel's words it was written with, the tools the session
 * was last told of, by name, and the tools offered directly beside the kernel
 * at that first request (`direct`; absent in an entry written before them,
 * which offered none).
 */
export const Frozen = Schema.Struct({
  stamp: Schema.String,
  description: Schema.String,
  names: Schema.Array(Schema.String),
  direct: Schema.optional(Schema.Array(Schema.String)),
  told: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.String, at: Schema.Number, anchor: Schema.String }))),
})
export interface Frozen extends Schema.Schema.Type<typeof Frozen> {}

/** The plugin's storage, as the frozen descriptions use it. A read that breaks counts as empty. */
export interface Store {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Json) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
}

/**
 * A notice a session was told, and where it sits in its requests: just before the message whose fingerprint is
 * `anchor`, found nearest to index `at` (-1 while no request has placed it yet). Kept in the session's entry, so a
 * restart or an install finds it: every request after the first that carried it carries the same text at the same
 * place, as any delivered message, and none is ever made for it.
 */
export interface Told {
  readonly text: string
  readonly at: number
  readonly anchor: string
}

/** The most notices a session keeps: older ones drop out of its requests. */
export const TOLD = 16

/** A request's message, as far as placing a notice reads it. */
export interface Sent {
  readonly role: string
  readonly content: unknown
}

const encodeContent = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** A message's fingerprint (its role and content, hashed), so a later request finds the same message. */
export const fingerprint = (message: Sent): string => {
  const text = `${message.role}\u0000${Option.getOrElse(encodeContent(message.content), () => "")}`
  return `${(Hash.string(text) >>> 0).toString(16)}.${text.length.toString(36)}`
}

/**
 * Where `told` sits in a request of `messages`: the index of its anchor nearest to where it sat; else (a new notice,
 * or a compaction rewrote the history) just before the newest user message, which the request was made for, so the
 * notice is never the newest message and never makes a request of its own. None while the request has no user message.
 */
export const placeIn = (messages: ReadonlyArray<Sent>, told: Told): Option.Option<Told> =>
  Option.orElse(
    Option.map(
      Arr.head(
        Arr.sort(
          messages.flatMap((message, index) => Arr.filter([index], () => fingerprint(message) === told.anchor)),
          Order.mapInput(Order.Number, (index: number) => Math.abs(index - told.at)),
        ),
      ),
      (at): Told => ({ ...told, at }),
    ),
    () =>
      Option.flatMap(Arr.findLastIndex(messages, (message) => message.role === "user"), (at) =>
        Option.map(Arr.get(messages, at), (newest): Told => ({ ...told, at, anchor: fingerprint(newest) })),
      ),
  )

/** `messages` with each placed notice inserted as a user message before its anchor, in the order they were told. */
export const withNotices = <M extends Sent>(messages: ReadonlyArray<M>, notices: ReadonlyArray<Told>, make: (text: string) => M): Array<M> => {
  const out = [...messages]
  // From the back, so an insertion never moves an anchor still to place; ties keep the order they were told.
  const placed = Arr.sort(
    notices.flatMap((told, order) => Arr.filter([{ told, order }], () => told.at >= 0 && told.at < messages.length)),
    Order.mapInput(Order.flip(Order.Tuple([Order.Number, Order.Number])), (item: { readonly told: Told; readonly order: number }) => [item.told.at, item.order] as const),
  )
  for (const { told } of placed) out.splice(told.at, 0, make(told.text))
  return out
}

/** A tool as a change names it: its name and first sentence. */
export interface Named {
  readonly name: string
  readonly summary: string
}

/** The tools that joined and left since the session was last told of them. */
export interface Change {
  readonly added: ReadonlyArray<Named>
  readonly removed: ReadonlyArray<string>
}

/**
 * What a request offers: the session's frozen description, the change to
 * tell it of, when there is one, and, when the request named the direct
 * tools it carries, the ones it keeps.
 */
export interface Offer {
  readonly description: string
  readonly change?: Change
  readonly direct?: ReadonlyArray<string>
  /** The notices this request carries, each placed (`at`) in its messages; empty when it passed none. */
  readonly notices: ReadonlyArray<Told>
}

/** The words that tell a session its tools changed while its list stayed as it was. */
export const notice = (change: Change): string =>
  [
    "The kernel's tools changed since this session's tool list was written. The list in the kernel's description stays as it was, so the prompt cache holds; this is the change.",
    ...(change.added.length === 0
      ? []
      : ["New tools, called like the others (read `tools.docs(name)` before the first call):", ...change.added.map((tool) => `- ${pathOf(tool.name)}: ${tool.summary}`)]),
    ...(change.removed.length === 0 ? [] : ["Gone (a call now throws):", ...change.removed.map((name) => `- ${pathOf(name)}`)]),
  ].join("\n")

const decodeFrozen = Schema.decodeUnknownOption(Frozen)
const encodeFrozen = Schema.encodeSync(Frozen)
const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/**
 * The frozen descriptions over `store`. `write` is the live description of
 * the tools; `stamp` names the kernel's own words (its limits and text), so a
 * session frozen under other words takes the new ones once.
 */
export const make = (write: (tools: ReadonlyArray<Reached>) => string, stamp: string, store: Store) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1)
    /** Each live description `describe` wrote, newest last, with the tools it names. */
    const described = new Map<string, ReadonlyArray<Named>>()
    /** The entries read or written, so a request reads storage once per session. */
    const sessions = new Map<string, Frozen>()

    const load = (session: string): Effect.Effect<Option.Option<Frozen>> =>
      Option.match(Option.fromUndefinedOr(sessions.get(session)), {
        onSome: (known) => Effect.succeedSome(known),
        onNone: () => store.get(FROZEN_PREFIX + session).pipe(Effect.map(decodeFrozen), Effect.catchCause(() => Effect.succeedNone)),
      })
    const save = (session: string, frozen: Frozen) =>
      Effect.sync(() => void sessions.set(session, frozen)).pipe(Effect.andThen(store.set(FROZEN_PREFIX + session, encodeFrozen(frozen))))

    /** The runtime's `describe`: the live description, remembered with the tools it names. */
    const describe = (tools: ReadonlyArray<Reached>): string => {
      const text = write(tools)
      const named = reachable(tools)
        .map((tool): Named => ({ name: tool.name, summary: firstSentence(tool.description) }))
        .sort((left, right) => byName(left.name, right.name))
      described.delete(text)
      described.set(text, named)
      while (described.size > REMEMBERED) described.delete(described.keys().next().value!)
      return text
    }

    /**
     * What `session`'s request offers for the `live` description the runtime
     * wrote for it. The first request freezes `live`; a later one offers the
     * frozen text, and when the live tools differ from those the session was
     * last told of, the change, once. A `live` text `describe` did not write
     * (or no longer remembers) changes nothing.
     *
     * `offered` names the tools the request carries directly beside the
     * kernel. The first request freezes them too; a later one keeps only
     * those of them, so a tool that joins mid-session stays off the
     * definitions (a cell still reaches it, and the change tells of it).
     */
    const offer = (session: string, live: string, offered?: ReadonlyArray<string>, messages?: ReadonlyArray<Sent>): Effect.Effect<Offer> =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const tools = Option.fromUndefinedOr(described.get(live))
          const current = Option.filter(yield* load(session), (frozen) => frozen.stamp === stamp)
          const carried = Option.fromUndefinedOr(offered)
          /** The direct tools this request keeps: those it carries that the session froze, or all of them when it freezes now. */
          const keep = (kept: Option.Option<ReadonlyArray<string>>) =>
            Option.match(carried, {
              onNone: () => ({}),
              onSome: (list) => ({ direct: Option.match(kept, { onNone: () => [...list], onSome: (frozen) => list.filter((name) => frozen.includes(name)) }) }),
            })
          if (Option.isNone(current)) {
            yield* Option.match(tools, {
              onNone: () => Effect.void,
              onSome: (list) => save(session, { stamp, description: live, names: list.map((tool) => tool.name), ...keep(Option.none()) }),
            })
            return { description: live, notices: [], ...keep(Option.none()) }
          }
          const entry = current.value
          const names = Option.match(tools, { onNone: () => entry.names, onSome: (list) => list.map((tool) => tool.name) })
          const told = new Set(entry.names)
          const now = new Set(names)
          const added = Option.getOrElse(tools, (): ReadonlyArray<Named> => []).filter((tool) => !told.has(tool.name))
          const removed = entry.names.filter((name) => !now.has(name))
          const change = Option.liftPredicate({ added, removed }, (each: Change) => each.added.length > 0 || each.removed.length > 0)
          const was = Option.getOrElse(Option.fromUndefinedOr(entry.told), (): ReadonlyArray<Told> => [])
          const before = [...was, ...Option.toArray(Option.map(change, (each): Told => ({ text: notice(each), at: -1, anchor: "" })))].slice(-TOLD)
          const sent = Option.fromUndefinedOr(messages)
          const placed = Option.match(sent, { onNone: () => before, onSome: (list) => before.map((item) => Option.getOrElse(placeIn(list, item), () => item)) })
          // Stored when a notice is new or moved to another message; a request that finds every one where it was writes nothing.
          const moved = placed.some((item, index) => !Option.exists(Arr.get(was, index), (earlier) => earlier.anchor === item.anchor))
          if (Option.isSome(change) || moved) yield* save(session, { ...entry, names, told: placed })
          return {
            description: entry.description,
            ...Option.match(change, { onNone: () => ({}), onSome: (each) => ({ change: each }) }),
            notices: Option.match(sent, { onNone: () => [], onSome: () => placed.filter((item) => item.at >= 0) }),
            ...keep(Option.some(Option.getOrElse(Option.fromUndefinedOr(entry.direct), (): ReadonlyArray<string> => []))),
          }
        }),
      )

    /** Drops a session's entry: a deleted one's, or a compacted one's, whose next request then freezes what is live. */
    const forget = (session: string) =>
      Effect.sync(() => void sessions.delete(session)).pipe(Effect.andThen(store.remove(FROZEN_PREFIX + session)))

    return { describe, offer, forget }
  })

export type Catalogs = Effect.Success<ReturnType<typeof make>>
