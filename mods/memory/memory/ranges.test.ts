// A note carries the turns it was drawn from (its ranges), through the memory model on the SQLite store in memory, a
// save's range made as the plugin makes it (recall.ts `savedRange`) from its session's messages, which grow as a
// generated run of turns and saves goes. The law: each saved note's every range names turns that exist, of the saving
// session, the saving turn among them, and no owner turn after the first (the smallest range since his last turn); a
// correction by id keeps the old ranges and adds the new one. And memory_search's lines print each range in brackets,
// as sessions_read takes it, while the start-of-session block is the same text with ranges as without.
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { digestOf } from "../digest.ts"
import * as Model from "../model.ts"
import { type MessageView, type Note, rangesOf } from "../note.ts"
import { foundText, OPEN_LINE, type Saved } from "../notebook.ts"
import * as OpenCodeSessions from "../opencode/sessions.ts"
import { namedIn, parseRange, savedRange } from "../recall.ts"
import { NoteStore } from "../service.ts"
import * as SqliteStore from "../sqlite/store.ts"

const ROOTS = ["ses_a", "ses_b", "ses_c"] as const
const VIEW: OpenCodeSessions.SessionView = { projectID: "p1", location: { directory: "/work/p1" } }

const layer = Model.layer().pipe(
  Layer.provideMerge(Layer.merge(SqliteStore.layer(":memory:"), OpenCodeSessions.layer(() => Effect.succeed(VIEW), () => Effect.void))),
)

/** A small deterministic generator (seeded). */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state % below
  }
}

/** Where a save was made: its session and its message, the saving turn. */
interface Saving {
  readonly sessionID: string
  readonly messageID: string
}

/** Whether `range`, of a note saved at `saving`, keeps the law against the sessions' messages. */
const lawful = (range: string, saving: Saving, messages: ReadonlyMap<string, ReadonlyArray<MessageView>>): boolean =>
  Option.match(parseRange(range), {
    onNone: () => false,
    onSome: ({ host, sessionID, first, last }) => {
      const held = Option.getOrElse(Option.fromUndefinedOr(messages.get(sessionID)), (): ReadonlyArray<MessageView> => [])
      const at = (id: string) => held.findIndex((message) => message.id === id)
      const [from, to, saved] = [at(first), at(last), at(saving.messageID)]
      return host === "mac" && sessionID === saving.sessionID && from >= 0 && from <= saved && saved <= to && held.slice(from + 1, saved + 1).every((message) => message.type !== "user")
    },
  })

const TYPES = ["user", "synthetic", "assistant"] as const
const SCOPES = ["global", "project"] as const

/** One generated run: its turns and saves, then every note checked against where each of its saves was made. */
const runOf = (seed: number) =>
  Effect.gen(function* () {
    const draw = randomOf(seed)
    const model = yield* Model.MemoryModel
    const messages = new Map<string, Array<MessageView>>(ROOTS.map((id) => [id, []]))
    const savings = new Map<number, Array<Saving>>()
    for (let step = 1; step <= 30; step++) {
      const sessionID = ROOTS[draw(ROOTS.length)] ?? "ses_a"
      const held = messages.get(sessionID) ?? []
      const id = `msg_${String(step).padStart(4, "0")}`
      const kind = draw(6)
      held.push({ id, type: TYPES[Math.min(kind, 2)] ?? "assistant" })
      if (kind < 3) continue
      // A save, or (half the time, once a note is kept) a correction of a kept note by its id.
      const target = Option.filter(Option.fromUndefinedOr([...savings.keys()][draw(Math.max(1, savings.size))]), () => kind === 5)
      const input = Option.match(target, { onNone: () => ({ text: `fact ${step} word${step}` }), onSome: (noteID) => ({ text: `fact ${step} word${step}`, id: noteID }) })
      const saved: Saved = yield* model.save(sessionID, input, Option.none(), savedRange("mac", sessionID, held, id))
      savings.set(saved.note.id, [...(savings.get(saved.note.id) ?? []), { sessionID, messageID: id }])
    }
    const notes = yield* (yield* NoteStore).list({})
    return notes.map((note) => {
      const saves = savings.get(note.id) ?? []
      return { seed, id: note.id, count: rangesOf(note).length === saves.length, lawful: rangesOf(note).every((range, at) => lawful(range, saves[at] ?? { sessionID: "", messageID: "" }, messages)) }
    })
  }).pipe(Effect.provide(layer))

describe("a note carries the turns it was drawn from", () => {
  it.effect("law, 40 generated runs: every range names turns of the saving session, the saving turn among them, since the owner's last turn; a correction keeps the old ones", () =>
    Effect.forEach(Array.from({ length: 40 }, (_, at) => at + 1), (seed) =>
      Effect.map(runOf(seed), (checked) => {
        for (const each of checked) expect(each).toEqual({ ...each, count: true, lawful: true })
      }),
    ),
  )

  it.effect("a save keeps its range, a correction adds another, and a search line prints each in brackets", () =>
    Effect.gen(function* () {
      const model = yield* Model.MemoryModel
      const turns: ReadonlyArray<MessageView> = [{ id: "msg_1", type: "user" }, { id: "msg_2", type: "assistant" }, { id: "msg_3", type: "user" }, { id: "msg_4", type: "assistant" }]
      yield* model.save("ses_a", { text: "Deploys need a changeset" }, Option.none(), savedRange("mac", "ses_a", turns, "msg_4"))
      // A correction naming its turns in its text, as the save handler reads it: the reference leaves the text.
      const named = namedIn("Deploys need a changeset and a green gate [mac:ses_b/msg_7]")
      expect(named.text).toBe("Deploys need a changeset and a green gate")
      yield* model.save("ses_a", { id: 1, text: named.text }, Option.none(), named.range)
      const found = foundText("deploys", yield* model.search("ses_a", { query: "deploys" }))
      const [heading, line, open, ...rest] = found.split("\n")
      expect([heading, open, rest]).toEqual(['1 note for "deploys":', OPEN_LINE, []])
      expect(line).toMatch(/^#1 \[project\] Deploys need a changeset and a green gate \[mac:ses_a\/msg_3\.\.msg_4\] \[mac:ses_b\/msg_7\.\.msg_7\] · updated \d{4}-\d{2}-\d{2}$/)
      // A result set with no note that names its turns prints as before: no line on how to open one.
      yield* model.save("ses_a", { text: "Lint with oxlint" })
      expect(foundText("oxlint", yield* model.search("ses_a", { query: "oxlint" }))).not.toContain(OPEN_LINE)
      // A save whose turn is not among its session's messages keeps no range.
      expect(savedRange("mac", "ses_a", turns, "msg_9")).toEqual(Option.none())
      // Brackets that hold no reference stay in the text and name nothing.
      expect(namedIn("Use [bun] not npm")).toEqual({ text: "Use [bun] not npm", range: Option.none() })
    }).pipe(Effect.provide(layer)),
  )

  test("the start-of-session block is the same text for a store's notes with their ranges as without", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const draw = randomOf(seed)
      const notes: ReadonlyArray<Note> = Array.from({ length: 1 + draw(40) }, (_, at) => ({
        id: at + 1,
        scope: SCOPES[draw(2)] ?? "project",
        project: "p1",
        text: `note ${at} ${"w".repeat(draw(300))}`,
        tags: Array.from({ length: draw(2) }, () => "t"),
        created: 0,
        updated: draw(1_000_000_000),
        uses: draw(9),
        shown: draw(9),
        used: 0,
        session: "ses_a",
        place: "/work/p1",
        ranges: Array.from({ length: draw(3) }, (_, k) => `mac:ses_a/msg_${at}..msg_${at + k}`),
      }))
      const bare = notes.map(({ ranges: _ranges, ...note }) => note)
      expect(digestOf(notes, 2_000_000_000).text).toBe(digestOf(bare, 2_000_000_000).text)
    }
  })
})
