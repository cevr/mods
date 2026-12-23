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
// An install that changes the kernel's own words (its limits and text, the
// `stamp`) leaves the description alone too, and tells the changed lines in the
// same notice. held.ts holds the system prompt and every other tool's text this
// way, and one rule drops both in the same request (front.ts `stillFront`):
// another agent or model, a change marked breaking, a day without a request.
//
// The runtime writes the live description without knowing the session
// (`describe`); the request hook knows the session and sees that text. So
// `describe` keeps the tools each text it wrote names, by the text, and
// `offer` reads them back from the text the request carries.
import { Array as Arr, Effect, Hash, Option, Order, Schema, Semaphore } from "effect"
import type { Json } from "./frame.ts"
import { due, Mark, stillFront } from "./front.ts"
import { firstSentence } from "./summary.ts"
import { pathOf, reachable, type Reached } from "./tools.ts"

/** The storage key prefix of a session's frozen description: `kernel-catalog:<sessionID>`. */
export const FROZEN_PREFIX = "kernel-catalog:"

/** How many live descriptions `describe` remembers: a few registry states are live at once, one per permission set. */
export const REMEMBERED = 32

/**
 * A notice a session was told, and where it sits in its requests: just before the message whose fingerprint is
 * `anchor`, or just after it (`after`), found nearest to index `at` (-1 while no request has placed it yet). Kept in
 * the session's entry, so a restart or an install finds it: every request after the first that carried it carries the
 * same text at the same place, as any delivered message, and none is ever made for it.
 */
export const Told = Schema.Struct({ text: Schema.String, at: Schema.Number, anchor: Schema.String, after: Schema.optional(Schema.Boolean) })
export interface Told extends Schema.Schema.Type<typeof Told> {}

/**
 * One session's entry: the description its first request offered, the
 * `stamp` of the kernel's words it was last told of, the tools the session
 * was last told of, by name, and the tools offered directly beside the kernel
 * at that first request (`direct`; absent in an entry written before them,
 * which offered none). `mark` is the front it was made for (front.ts); an
 * entry from before marks has none, and takes its next request's.
 */
export const Frozen = Schema.Struct({
  stamp: Schema.String,
  description: Schema.String,
  names: Schema.Array(Schema.String),
  direct: Schema.optional(Schema.Array(Schema.String)),
  told: Schema.optional(Schema.Array(Told)),
  mark: Schema.optional(Mark),
})
export interface Frozen extends Schema.Schema.Type<typeof Frozen> {}

/** The plugin's storage, as the frozen descriptions use it. A read that breaks counts as empty. */
export interface Store {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Json) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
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
 * Where a notice no request placed yet goes: after everything an earlier request sent, so the cached prefix stays. A
 * newest message that is a user's is what this request was made for, and the notice goes just before it, so it is never
 * the newest message and never makes a request of its own. In the middle of a turn the newest message is a tool's
 * result: the user's message before it was sent already, so the notice goes after the result. None without messages.
 */
const placeNew = (messages: ReadonlyArray<Sent>, told: Told): Option.Option<Told> =>
  Option.map(Arr.last(messages), (newest): Told => {
    const place = { text: told.text, at: messages.length - 1, anchor: fingerprint(newest) }
    if (newest.role === "user") return place
    return { ...place, after: true }
  })

/**
 * Where `told` sits in a request of `messages`: at its anchor nearest to where it sat; else (a new notice, or a
 * compaction rewrote the history) where a new one goes. None while the request has no message.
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
    () => placeNew(messages, told),
  )

/** The index a placed notice is inserted at. */
const insertAt = (told: Told): number => told.at + Number(told.after === true)

/** `messages` with each placed notice inserted as a user message beside its anchor, in the order they were told. */
export const withNotices = <M extends Sent>(messages: ReadonlyArray<M>, notices: ReadonlyArray<Told>, make: (text: string) => M): Array<M> => {
  const out = [...messages]
  // From the back, so an insertion never moves an anchor still to place; ties keep the order they were told.
  const placed = Arr.sort(
    notices.flatMap((told, order) => Arr.filter([{ told, order }], () => told.at >= 0 && told.at < messages.length)),
    Order.mapInput(Order.flip(Order.Tuple([Order.Number, Order.Number])), (item: { readonly told: Told; readonly order: number }) => [insertAt(item.told), item.order] as const),
  )
  for (const { told } of placed) out.splice(insertAt(told), 0, make(told.text))
  return out
}

/** The lines `now` has and `was` has not, then those that went, each group under its heading; none when no line changed. */
export const changedLines = (was: string, now: string): ReadonlyArray<string> => {
  const [before, after] = [was.split("\n"), now.split("\n")]
  const [had, has] = [new Set(before), new Set(after)]
  const news = after.filter((line) => line.trim() !== "" && !had.has(line))
  const gone = before.filter((line) => line.trim() !== "" && !has.has(line))
  return [
    ...Arr.filter(["New or changed lines:"], () => news.length > 0),
    ...news,
    ...Arr.filter(["Lines that no longer hold:"], () => gone.length > 0),
    ...gone,
  ]
}

/** A tool as a change names it: its name and first sentence. */
export interface Named {
  readonly name: string
  readonly summary: string
}

/** The tools that joined and left since the session was last told of them, and the changed lines of the kernel's own words. */
export interface Change {
  readonly words?: ReadonlyArray<string>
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
    ...Option.match(Option.fromUndefinedOr(change.words), { onNone: () => [], onSome: (lines) => ["The kernel's own words changed; where they differ from its description, follow these:", ...lines] }),
    ...(change.removed.length === 0 ? [] : ["Gone (a call now throws):", ...change.removed.map((name) => `- ${pathOf(name)}`)]),
  ].join("\n")

const decodeFrozen = Schema.decodeUnknownOption(Frozen)
const encodeFrozen = Schema.encodeSync(Frozen)
const byName = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/**
 * The frozen descriptions over `store`. `write` is the live description of
 * the tools; `stamp` is the kernel's own words (its limits and text), so a
 * session frozen under other words is told the lines that changed, once.
 */
export const make = (write: (tools: ReadonlyArray<Reached>) => string, stamp: string, store: Store) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1)
    const markIn = (frozen: Frozen) => Option.fromUndefinedOr(frozen.mark)
    /**
     * Whether an entry holds for a request marked `now`. One from before marks never does: it names no agent or model,
     * so a switch could not be told from none, and its session takes the live description once at its next request.
     * That request's bytes are those it had unless the kernel's words or tools changed, or it had been told of a tool
     * that joined: then its description is written again once, at the first install that brings marks.
     */
    const holds = (now: Mark) => (frozen: Frozen): boolean => Option.exists(markIn(frozen), (was) => stillFront(was, now))
    /** Whether a request marked `now` writes its mark in the entry: held.ts writes its own at the same requests. */
    const remark = (frozen: Frozen, now: Mark): boolean => !Option.exists(markIn(frozen), (was) => !due(was, now))
    /** Each live description `describe` wrote, newest last, with the tools it names. */
    const described = new Map<string, ReadonlyArray<Named>>()

    // Read from the store at every request: another agent's words are another `make`, over the same entries.
    const load = (session: string): Effect.Effect<Option.Option<Frozen>> =>
      store.get(FROZEN_PREFIX + session).pipe(Effect.map(decodeFrozen), Effect.catchCause(() => Effect.succeedNone))
    const save = (session: string, frozen: Frozen) => store.set(FROZEN_PREFIX + session, encodeFrozen(frozen))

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
    const answer = (freezes: boolean) => (session: string, live: string, mark: Mark, offered?: ReadonlyArray<string>, messages?: ReadonlyArray<Sent>): Effect.Effect<Offer> =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const tools = Option.fromUndefinedOr(described.get(live))
          const current = Option.filter(yield* load(session), holds(mark))
          const carried = Option.fromUndefinedOr(offered)
          /** The direct tools this request keeps: those it carries that the session froze, or all of them when it freezes now. */
          const keep = (kept: Option.Option<ReadonlyArray<string>>) =>
            Option.match(carried, {
              onNone: () => ({}),
              onSome: (list) => ({ direct: Option.match(kept, { onNone: () => [...list], onSome: (frozen) => list.filter((name) => frozen.includes(name)) }) }),
            })
          if (Option.isNone(current)) {
            yield* Option.match(Option.filter(tools, () => freezes), {
              onNone: () => Effect.void,
              onSome: (list) => save(session, { stamp, mark, description: live, names: list.map((tool) => tool.name), ...keep(Option.none()) }),
            })
            return { description: live, notices: [], ...keep(Option.none()) }
          }
          const entry = current.value
          const names = Option.match(tools, { onNone: () => entry.names, onSome: (list) => list.map((tool) => tool.name) })
          const told = new Set(entry.names)
          const now = new Set(names)
          const added = Option.getOrElse(tools, (): ReadonlyArray<Named> => []).filter((tool) => !told.has(tool.name))
          const removed = entry.names.filter((name) => !now.has(name))
          const words = Option.liftPredicate(changedLines(entry.stamp, stamp), (lines) => lines.length > 0)
          const change = Option.liftPredicate({ added, removed, ...Option.match(words, { onNone: () => ({}), onSome: (lines) => ({ words: lines }) }) }, (each: Change) =>
            each.added.length > 0 || each.removed.length > 0 || Option.isSome(words))
          const was = Option.getOrElse(Option.fromUndefinedOr(entry.told), (): ReadonlyArray<Told> => [])
          const before = [...was, ...Option.toArray(Option.map(change, (each): Told => ({ text: notice(each), at: -1, anchor: "" })))].slice(-TOLD)
          const sent = Option.fromUndefinedOr(messages)
          const placed = Option.match(sent, { onNone: () => before, onSome: (list) => before.map((item) => Option.getOrElse(placeIn(list, item), () => item)) })
          // Stored when a notice is new or moved to another message; a request that finds every one where it was writes nothing.
          const moved = placed.some((item, index) => !Option.exists(Arr.get(was, index), (earlier) => earlier.anchor === item.anchor))
          const marked = freezes && remark(entry, mark)
          if (Option.isSome(change) || moved || marked) yield* save(session, { ...entry, ...Option.getOrElse(Option.liftPredicate({ mark }, () => marked), () => ({})), stamp, names, told: placed })
          return {
            description: entry.description,
            ...Option.match(change, { onNone: () => ({}), onSome: (each) => ({ change: each }) }),
            notices: Option.match(sent, { onNone: () => [], onSome: () => placed.filter((item) => item.at >= 0) }),
            ...keep(Option.some(Option.getOrElse(Option.fromUndefinedOr(entry.direct), (): ReadonlyArray<string> => []))),
          }
        }),
      )

    /** What a request of the session's conversation offers. */
    const offer = answer(true)
    /** The same for a request beside the conversation (a compaction's, a generation's): with nothing held it freezes nothing, and it never moves the entry's mark. */
    const aside = answer(false)

    /** Drops a session's entry: a deleted one's, or a compacted one's, whose next request then freezes what is live. */
    const forget = (session: string) => store.remove(FROZEN_PREFIX + session)

    /** A conversation request that carries no kernel (its agent has none): it offers nothing, and drops or keeps the entry as `offer` would. */
    const without = (session: string, mark: Mark): Effect.Effect<void> =>
      lock.withPermits(1)(
        Effect.flatMap(load(session), Option.match({
          onNone: () => Effect.void,
          onSome: (entry) => {
            if (!holds(mark)(entry)) return forget(session)
            if (remark(entry, mark)) return save(session, { ...entry, mark })
            return Effect.void
          },
        })),
      )

    return { describe, offer, aside, without, forget }
  })

export type Catalogs = Effect.Success<ReturnType<typeof make>>
