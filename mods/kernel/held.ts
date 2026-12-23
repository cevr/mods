// Each session's system prompt and tool texts, held from its first request until its next compaction, so an install
// that changes an agent's prompt, a plugin's section of the system prompt or a tool's description rewrites no live
// session's cached prompt. frozen.ts holds the kernel tool's own description, which lists the tools; this holds
// everything else at the front of the request, and `cmd/held` runs it after every other plugin's request hooks, so it
// sees the system prompt as they leave it.
//
// What is held, in one entry a session (`Held`):
// - every part of the system prompt but the host's own instructions part. The host keeps that one per session itself
//   (its baseline is stored, moves at a compaction or a revert, and is told in a message in between), so it passes as it is;
// - each tool's description and input schema, by name, and their order. A tool that joins is added after them and held
//   from then on; one that leaves is gone, since a request hook cannot offer a tool the host does not.
//
// A change is told once, in one message (`changeNotice`) placed after everything the last request sent (frozen.ts
// `placeIn`), and that message stays at its place byte for byte in every later request.
//
// When an entry goes, and the next request holds the current texts, as a new session's first does:
// - the session compacts or is deleted (`forget`);
// - the session's agent or model changed: the front of the prompt is another one, and no cache of it is lost;
// - `BREAKING` (breaking.ts) moved: the author marked the change as one no session may run without;
// - nothing asked for it in `KEEP_MS`: every provider's cache of the prompt has expired. `sweep` removes those from the
//   storage, so it holds at most the sessions of the last day.
import { Array as Arr, Clock, Effect, Hash, Option, Record as Rec, Schema } from "effect"
import { BREAKING } from "./breaking.ts"
import type { Json } from "./frame.ts"
import { changedLines, placeIn, type Sent, type Store as KeyStore, TOLD, Told } from "./frozen.ts"

/** The storage key prefix of a session's held texts: `held-prompt:<sessionID>`. */
export const HELD_PREFIX = "held-prompt:"

const HOUR_MS = 3_600_000
/** How long an entry outlives its session's last request: past the longest a provider's cache is kept warm. */
export const KEEP_MS = 24 * HOUR_MS
/** How old an entry's `seen` grows before a request writes it again. */
export const TOUCH_MS = HOUR_MS
/** The entries one `sweep` step reads. */
export const SWEEP_PAGE = 8

/** The most characters of changed text one notice carries; the rest is left to the next compaction, and it says so. */
export const NOTICE_CHARS = 12_000

/**
 * Tools whose input schema is written for one request: the host gives `structured_output` the schema the task asked
 * for, so its input is never held.
 */
const PER_REQUEST: ReadonlyArray<string> = ["structured_output"]

/** One system prompt part: its text, or the place of the host's own instructions part. */
const Slot = Schema.Struct({ host: Schema.Boolean, text: Schema.String })
type Slot = typeof Slot.Type
const HeldTool = Schema.Struct({ name: Schema.String, description: Schema.String, input: Schema.String })
type HeldTool = typeof HeldTool.Type

/** One session's entry. `live` is the fingerprint of each changed text the session was last told of, by its source. */
export const Held = Schema.Struct({
  breaking: Schema.Number,
  agent: Schema.String,
  model: Schema.String,
  seen: Schema.Number,
  system: Schema.Array(Slot),
  tools: Schema.Array(HeldTool),
  live: Schema.Record(Schema.String, Schema.String),
  told: Schema.Array(Told),
})
export interface Held extends Schema.Schema.Type<typeof Held> {}

/** The plugin's storage, as the held texts use it. */
export interface Store extends KeyStore {
  readonly scan: (options: {
    readonly prefix: string
    readonly after?: string
    readonly limit?: number
  }) => Effect.Effect<{ readonly entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>; readonly next?: string }>
}

/** What a request carries at its front, as the plugins before this one left it. */
export interface Front {
  readonly agent: string
  readonly model: string
  readonly system: ReadonlyArray<Slot>
  readonly tools: ReadonlyArray<HeldTool>
}

/** What a request offers instead: the held front, and the notices placed in its messages. */
export interface Offer {
  readonly system: ReadonlyArray<Slot>
  readonly tools: ReadonlyArray<HeldTool>
  readonly notices: ReadonlyArray<Told>
}

/** One text that is no longer the held one. */
interface Change {
  readonly source: string
  readonly title: string
  readonly was: string
  readonly now: string
}

const decodeHeld = Schema.decodeUnknownOption(Held)
const encodeHeld = Schema.encodeSync(Held)
const decodeSeen = Schema.decodeUnknownOption(Schema.Struct({ seen: Schema.Number }))
const printOf = (text: string) => `${(Hash.string(text) >>> 0).toString(16)}.${text.length.toString(36)}`
const systemText = (system: ReadonlyArray<Slot>) => system.flatMap((slot) => Arr.filter([slot.text], () => !slot.host)).join("\n\n")
const hostParts = (system: ReadonlyArray<Slot>) => system.filter((slot) => slot.host).length

const changesOf = (held: Held, front: Front): ReadonlyArray<Change> => {
  const pairs = held.tools.flatMap((was) => Option.toArray(Option.map(Arr.findFirst(front.tools, (now) => now.name === was.name), (now) => ({ was, now }))))
  const all: ReadonlyArray<Change> = [
    { source: "system", title: "System prompt", was: systemText(held.system), now: systemText(front.system) },
    ...pairs.flatMap(({ was, now }) => [
      { source: `tool:${was.name}`, title: `Tool \`${was.name}\``, was: was.description, now: now.description },
      ...Arr.filter([{ source: `input:${was.name}`, title: `Input of the tool \`${was.name}\` (JSON Schema)`, was: was.input, now: now.input }], () => !PER_REQUEST.includes(was.name)),
    ]),
  ]
  // One the session was told of and that is back at its held text is a change too.
  return all.filter((each) => Option.getOrElse(Rec.get(held.live, each.source), () => printOf(each.was)) !== printOf(each.now))
}

const sectionOf = (change: Change): string => {
  const lines = changedLines(change.was, change.now)
  if (lines.length === 0) return `## ${change.title}\nAs it stands at the front again; an earlier message's change to it no longer holds.`
  return [`## ${change.title}`, ...lines].join("\n")
}

/** The words that tell a session the texts at its front are out of date, and how. */
export const changeNotice = (changes: ReadonlyArray<Change>): string => {
  const body = changes.map(sectionOf).join("\n\n")
  return [
    "An update changed this session's instructions or tool texts. The ones at the front of this conversation stay as they were until its next compaction, so the prompt cache holds. Where they differ from this message, follow this message. It asks for nothing by itself: carry on with the work at hand.",
    body.slice(0, NOTICE_CHARS),
    ...Arr.filter(["(The change is longer than this message; the rest applies after the next compaction.)"], () => body.length > NOTICE_CHARS),
  ].join("\n\n")
}

/** The held texts over `store`. `breaking` is the mark an entry must carry to be used (`BREAKING`; a test passes its own). */
export const make = (store: Store, breaking: number = BREAKING) => {
  const load = (session: string): Effect.Effect<Option.Option<Held>> => store.get(HELD_PREFIX + session).pipe(Effect.map(decodeHeld), Effect.catchCause(() => Effect.succeedNone))
  const encode = (held: Held): Json => encodeHeld(held)
  const save = (session: string, held: Held) => store.set(HELD_PREFIX + session, encode(held))

  const current = (session: string, front: Front, now: number) =>
    Effect.map(load(session), (found) =>
      Option.filter(found, (held) =>
        held.breaking === breaking && held.agent === front.agent && held.model === front.model && now - held.seen < KEEP_MS && hostParts(held.system) === hostParts(front.system)))

  const offerOf = (held: Held, front: Front, notices: ReadonlyArray<Told>): Offer => {
    const hosts = front.system.filter((slot) => slot.host)
    const names = new Set(held.tools.map((tool) => tool.name))
    return {
      system: held.system.map((slot, index) =>
        Option.getOrElse(Option.filter(Arr.get(hosts, held.system.slice(0, index).filter((each) => each.host).length), () => slot.host), () => slot)),
      tools: [
        ...held.tools.flatMap((tool) => Option.toArray(Option.map(Arr.findFirst(front.tools, (live) => live.name === tool.name), (live) => {
          if (PER_REQUEST.includes(tool.name)) return { ...tool, input: live.input }
          return tool
        }))),
        ...front.tools.filter((tool) => !names.has(tool.name)),
      ],
      notices,
    }
  }

  /** What `session`'s next request in its conversation offers for `front`; it holds `front` when nothing current is held. */
  const offer = (session: string, front: Front, messages: ReadonlyArray<Sent>): Effect.Effect<Offer> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const found = yield* current(session, front, now)
      if (Option.isNone(found)) {
        yield* save(session, { breaking, agent: front.agent, model: front.model, seen: now, system: front.system.map((slot) => ({ host: slot.host, text: hostless(slot) })), tools: [...front.tools], live: {}, told: [] })
        return { system: front.system, tools: front.tools, notices: [] }
      }
      const held = found.value
      const changes = changesOf(held, front)
      const names = new Set(held.tools.map((tool) => tool.name))
      const joined = front.tools.filter((tool) => !names.has(tool.name))
      const before = [...held.told, ...Arr.filter([changes], (each) => each.length > 0).map((each): Told => ({ text: changeNotice(each), at: -1, anchor: "" }))].slice(-TOLD)
      const told = before.map((item) => Option.getOrElse(placeIn(messages, item), () => item))
      const moved = told.some((item, index) => !Option.exists(Arr.get(held.told, index), (earlier) => earlier.anchor === item.anchor))
      const next: Held = {
        ...held,
        seen: now,
        tools: [...held.tools, ...joined],
        live: { ...held.live, ...Object.fromEntries(changes.map((change) => [change.source, printOf(change.now)])) },
        told,
      }
      if (changes.length > 0 || joined.length > 0 || moved || now - held.seen >= TOUCH_MS) yield* save(session, next)
      return offerOf(next, front, told.filter((item) => item.at >= 0))
    })

  /**
   * What a request beside the conversation (a compaction's, a goal check's) offers: the held front and the notices the
   * conversation carries, so it reads the same cache. It holds and tells nothing itself.
   */
  const aside = (session: string, front: Front, messages: ReadonlyArray<Sent>): Effect.Effect<Offer> =>
    Effect.gen(function* () {
      const found = yield* current(session, front, yield* Clock.currentTimeMillis)
      return Option.match(found, {
        onNone: () => ({ system: front.system, tools: front.tools, notices: [] }),
        onSome: (held) => offerOf(held, front, held.told.flatMap((item) => Option.toArray(placeIn(messages, item)))),
      })
    })

  /** Drops a session's entry: a deleted one's, or a compacted one's, whose next request then holds the current texts. */
  const forget = (session: string) => store.remove(HELD_PREFIX + session)

  /** Removes every entry no request used in `KEEP_MS`, a few at a time so other work runs in between. */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const from = (after: Option.Option<string>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const page = yield* store.scan({ prefix: HELD_PREFIX, limit: SWEEP_PAGE, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }) })
        const old = page.entries.filter((entry) => !Option.exists(decodeSeen(entry.value), (each) => now - each.seen < KEEP_MS))
        yield* Effect.forEach(old, (entry) => store.remove(entry.key), { discard: true })
        yield* Option.match(Option.fromUndefinedOr(page.next), {
          onNone: () => Effect.void,
          onSome: (key) => Effect.andThen(Effect.sleep("50 millis"), from(Option.some(key))),
        })
      })
    yield* from(Option.none())
  })

  return { offer, aside, forget, sweep }
}

/** The text an entry keeps for a part: none for the host's own, which every request brings. */
const hostless = (slot: Slot): string => {
  if (slot.host) return ""
  return slot.text
}

export type Holder = ReturnType<typeof make>
