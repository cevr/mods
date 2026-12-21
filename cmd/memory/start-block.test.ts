// Which notes a root starts with: a property of the memory model over generated
// stores, on the SQLite store in memory. With a note tagged `start` in sight the
// block holds tagged notes alone, within START_CHARS of note text, and leaves
// one out only when it does not fit; with none it is the block ranked by use,
// byte for byte. Either way every request of the session carries the same text.
import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { HEADING, lineOf, rank } from "@dotfiles/opencode-memory/digest"
import * as Model from "@dotfiles/opencode-memory/model"
import { bucketOf, type Draft, type Note, type Scope, visible } from "@dotfiles/opencode-memory/note"
import { NoteStore, Sessions } from "@dotfiles/opencode-memory/service"
import * as SqliteStore from "@dotfiles/opencode-memory/sqlite/store"
import { below, generator } from "../../sim/runtime.ts"

const CASES = 200
/** The most characters of note text a chosen block holds: the owner's figure, written out so a changed constant is red. */
const CEILING = 1_500
const PROJECTS: Arr.NonEmptyReadonlyArray<string> = ["p1", "p2"]
const SCOPES: Arr.NonEmptyReadonlyArray<Scope> = ["global", "project"]
/** Tags near `start` are not it. */
const TAGS: Arr.NonEmptyReadonlyArray<string> = ["gate", "started", "re-start", "phone"]
const LENGTHS: Arr.NonEmptyReadonlyArray<number> = [8, 60, 200, 380]

/** One store: 0 to 40 notes, `start` on none, few or most of them, of any scope, length, use and age. */
const caseOf = (seed: number) => {
  const random = generator(`start-block:${seed}`)
  const pick = <A>(from: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(from, below(random, from.length)), () => Arr.headNonEmpty(from))
  const tenths = pick([0, 2, 8])
  const longest = pick(LENGTHS)
  return Array.from({ length: below(random, 41) }, (_, index): Draft => ({
    ...bucketOf(pick(SCOPES), pick(PROJECTS)),
    text: `fact ${index} ${"x".repeat(below(random, longest))}`,
    tags: [...Arr.filter(["start"], () => below(random, 10) < tenths), ...Array.from({ length: below(random, 3) }, () => pick(TAGS))],
    created: 0,
    updated: below(random, 1_000),
    uses: below(random, 20),
    shown: 0,
    used: 0,
    session: "s",
    place: "/work",
  }))
}

/** The block of `notes`, laid out: global first, then the project's, each oldest id first. */
const laidOut = (notes: ReadonlyArray<Note>) => {
  const section = (scope: Scope, title: string) => {
    const lines = notes.filter((note) => note.scope === scope).sort((a, b) => a.id - b.id).map(lineOf)
    return Arr.filter([[title, ...lines].join("\n")], () => lines.length > 0)
  }
  return Arr.match([...section("global", "## About the user, in every project"), ...section("project", "## This project")], {
    onEmpty: () => "",
    onNonEmpty: (sections) => [HEADING, ...sections].join("\n\n"),
  })
}

/** The block as it was chosen before notes were tagged for it (d6d67aea): by rank, 30 notes, 4,000 characters of lines. */
const ranked = (notes: ReadonlyArray<Note>, now: number) => {
  const byRank = [...notes].sort((a, b) => rank(b, now) - rank(a, now) || a.id - b.id)
  return laidOut(
    Arr.reduce(byRank, { chosen: Arr.empty<Note>(), used: 0 }, (block, note) => {
      const used = block.used + lineOf(note).length + 1
      if (block.chosen.length >= 30 || used > 4_000) return block
      return { chosen: [...block.chosen, note], used }
    }).chosen,
  )
}

const world = Model.layer().pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SqliteStore.layer(":memory:"),
      Layer.succeed(
        Sessions,
        Sessions.of({
          facts: () => Effect.succeed({ project: "p1", directory: "/work", child: false, held: Option.none() }),
          hold: () => Effect.void,
        }),
      ),
    ),
  ),
)

/** What a root of p1 sees in a store of `drafts`, and its block at its first request and after the store changed. */
const meet = (drafts: ReadonlyArray<Draft>) =>
  Effect.gen(function* () {
    const store = yield* NoteStore
    const model = yield* Model.MemoryModel
    for (const draft of drafts) yield* store.add(draft)
    const seen = yield* store.list({ within: visible("p1") })
    const now = yield* Clock.currentTimeMillis
    const first = yield* model.digest("ses")
    // Later in the session: notes are searched, and another is tagged for the block.
    yield* store.read(seen.map((note) => note.id), "uses", now)
    yield* model.save("ses", { text: "a later convention", tags: ["start"] })
    return { seen, now, first, again: yield* model.digest("ses") }
  }).pipe(Effect.provide(world))

const textOf = (notes: ReadonlyArray<Note>) => notes.reduce((sum, note) => sum + note.text.length, 0)

describe("the block a root starts with", () => {
  it.effect("over any store: the notes tagged for it within 1,500 characters, or the ranked block when none is, the same all session", () =>
    Effect.gen(function* () {
      const met = { tagged: 0, over: 0, untagged: 0 }
      for (let seed = 0; seed < CASES; seed++) {
        const { seen, now, first, again } = yield* meet(caseOf(seed))
        const tagged = seen.filter((note) => note.tags.includes("start"))
        const lines = first.split("\n")
        const held = seen.filter((note) => lines.includes(lineOf(note)))
        const left = tagged.filter((note) => !held.includes(note))
        expect({ seed, again }).toEqual({ seed, again: first })
        if (tagged.length === 0) {
          met.untagged++
          expect({ seed, first }).toEqual({ seed, first: ranked(seen, now) })
          continue
        }
        met.tagged++
        if (left.length > 0) met.over++
        expect({ seed, untagged: held.filter((note) => !note.tags.includes("start")).map((note) => note.id) }).toEqual({ seed, untagged: [] })
        // Nothing in the block but its notes, each once.
        expect({ seed, first }).toEqual({ seed, first: laidOut(held) })
        expect({ seed, over: textOf(held) > CEILING }).toEqual({ seed, over: false })
        // A tagged note is left out only for want of room.
        expect({ seed, room: left.filter((note) => textOf(held) + note.text.length <= CEILING).map((note) => note.id) }).toEqual({ seed, room: [] })
      }
      // The generator meets each kind of store often.
      expect(Math.min(met.tagged, met.over, met.untagged)).toBeGreaterThan(10)
    }),
  )

  it.effect("how often a note was found moves neither the notes nor their order", () =>
    Effect.gen(function* () {
      for (let seed = 0; seed < 40; seed++) {
        const drafts = caseOf(seed).map((draft): Draft => ({ ...draft, tags: ["start"] }))
        const plain = yield* meet(drafts)
        const found = yield* meet(drafts.map((draft, index) => ({ ...draft, uses: (index * 7) % 20, updated: (index * 13) % 1_000 })))
        expect({ seed, first: found.first }).toEqual({ seed, first: plain.first })
      }
    }),
  )

  it.effect("a tagged note counts however many notes were updated after it", () =>
    Effect.gen(function* () {
      const note = (text: string, updated: number, tags: ReadonlyArray<string>): Draft => ({ scope: "global", project: "", text, tags, created: 0, updated, uses: 0, shown: 0, used: 0, session: "s", place: "/work" })
      const { first } = yield* meet([note("the chosen one", 0, ["start"]), ...Array.from({ length: 600 }, (_, index) => note(`later ${index}`, index + 1, []))])
      expect(first).toBe(`${HEADING}\n\n## About the user, in every project\n- #1 the chosen one [start]`)
    }),
  )
})
