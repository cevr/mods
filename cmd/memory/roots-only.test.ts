// Who starts with the memory block: a property of the memory model over
// generated notes, on the SQLite store in memory. A root's digest is `digestOf`
// of the notes its project sees, byte for byte; a session with a parent has
// none, whatever the store or the session keeps for it from an earlier version;
// a search answers both the same.
import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Effect, Layer, Match, Option } from "effect"
import { it } from "effect-bun-test"
import { digestOf } from "@dotfiles/opencode-memory/digest"
import * as Model from "@dotfiles/opencode-memory/model"
import { bucketOf, type Draft, type Scope, visible } from "@dotfiles/opencode-memory/note"
import { foundText } from "@dotfiles/opencode-memory/notebook"
import { NoteStore, Sessions, SessionUnreadable } from "@dotfiles/opencode-memory/service"
import * as SqliteStore from "@dotfiles/opencode-memory/sqlite/store"
import { below, generator } from "../../sim/runtime.ts"

const CASES = 60
const WORDS: Arr.NonEmptyReadonlyArray<string> = ["bun", "gate", "deploy", "lint", "owner", "phone", "branch", "commit"]
const PROJECTS: Arr.NonEmptyReadonlyArray<string> = ["p1", "p2"]
const SCOPES: Arr.NonEmptyReadonlyArray<Scope> = ["global", "project"]
/** Where an earlier version left a digest for the session: nowhere, in the store, or on the session itself. */
type Left = "nothing" | "kept" | "held"
const LEFT: Arr.NonEmptyReadonlyArray<Left> = ["nothing", "kept", "held"]

/** One case: any notes (none among them), the session's project, and what an earlier version left for the session. */
const caseOf = (seed: number) => {
  const random = generator(`roots-only:${seed}`)
  const pick = <A>(from: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(from, below(random, from.length)), () => Arr.headNonEmpty(from))
  const word = () => pick(WORDS)
  const notes = Array.from({ length: below(random, 45) }, (_, index): Draft => ({
    ...bucketOf(pick(SCOPES), pick(PROJECTS)),
    text: `${word()} ${word()} ${index} ${"x".repeat(below(random, 200))}`,
    tags: Array.from({ length: below(random, 2) }, word),
    created: 0,
    updated: 0,
    uses: below(random, 5),
    shown: 0,
    used: 0,
    session: "s",
    place: "/work",
  }))
  return { notes, project: pick(PROJECTS), query: word(), left: pick(LEFT) }
}

/** The case met by one session, a root or a child, on a store of its own. */
const meet = ({ notes, project, query, left }: ReturnType<typeof caseOf>, child: boolean) =>
  Effect.gen(function* () {
    const store = yield* NoteStore
    const model = yield* Model.MemoryModel
    for (const note of notes) yield* store.add(note)
    if (left === "kept") yield* store.keepDigest("ses", "# Memory\n\nkept", 0)
    const seen = yield* store.list({ within: visible(project) })
    const now = yield* Clock.currentTimeMillis
    const expected = Match.value(left).pipe(
      Match.when("nothing", () => digestOf(seen, now).text),
      Match.orElse((where) => `# Memory\n\n${where}`),
    )
    const first = yield* model.digest("ses")
    const found = foundText(query, yield* model.search("ses", { query }))
    return { expected, first, again: yield* model.digest("ses"), found }
  }).pipe(
    Effect.provide(
      Model.layer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SqliteStore.layer(":memory:"),
            Layer.succeed(
              Sessions,
              Sessions.of({
                facts: () => Effect.succeed({ project, directory: "/work", child, held: Option.liftPredicate("# Memory\n\nheld", () => left === "held") }),
                hold: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    ),
  )

describe("the memory block is a root's alone", () => {
  it.effect("over any notes: empty exactly for a session with a parent, a root's unchanged, a search the same for both", () =>
    Effect.gen(function* () {
      for (let seed = 0; seed < CASES; seed++) {
        const given = caseOf(seed)
        const root = yield* meet(given, false)
        const child = yield* meet(given, true)
        expect({ seed, first: root.first, again: root.again }).toEqual({ seed, first: root.expected, again: root.expected })
        expect({ seed, first: child.first, again: child.again }).toEqual({ seed, first: "", again: "" })
        expect({ seed, found: child.found }).toEqual({ seed, found: root.found })
      }
    }),
  )

  it.effect("a session the host cannot read for a moment gets the block the store keeps, and none once it reads as a child", () => {
    const host = { down: true }
    const sessions = Layer.succeed(
      Sessions,
      Sessions.of({
        facts: (sessionID) =>
          Effect.suspend(() => {
            if (host.down) return Effect.fail(new SessionUnreadable({ sessionID, message: "busy" }))
            return Effect.succeed({ project: "p1", directory: "/work", child: sessionID === "kid", held: Option.none() })
          }),
        hold: () => Effect.void,
      }),
    )
    return Effect.gen(function* () {
      const store = yield* NoteStore
      const model = yield* Model.MemoryModel
      yield* store.keepDigest("root", "# Memory", 0)
      yield* store.keepDigest("kid", "# Memory", 0)
      expect([yield* model.digest("root"), yield* model.digest("kid")]).toEqual(["# Memory", "# Memory"])
      host.down = false
      expect([yield* model.digest("root"), yield* model.digest("kid")]).toEqual(["# Memory", ""])
    }).pipe(Effect.provide(Model.layer().pipe(Layer.provideMerge(Layer.mergeAll(SqliteStore.layer(":memory:"), sessions)))))
  })
})
