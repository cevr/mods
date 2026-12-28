// The host's search answer, in each fork's form: one store asked the same questions through both forks' own
// SessionSearch.search, its answers recorded in search-answers.ts: `SPLIT` (hits under `results`, a list
// under `sessions`) and `UNIFIED` (both under `items`). Both read the same; an answer in a form known
// to neither fails, and is never an empty result.
import { describe, expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import * as Recall from "./recall.ts"
import { SPLIT, UNIFIED } from "./search-answers.ts"

const Answers = Schema.Struct({ building: Schema.Json, first: Schema.Json, rest: Schema.Json, alone: Schema.Json, none: Schema.Json, list: Schema.Json })
const recorded = Schema.decodeUnknownSync(Schema.fromJsonString(Answers))
const split = recorded(SPLIT)
const unified = recorded(UNIFIED)
const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const QUERY = Option.some("walrus")
const LIST = Option.none<string>()

/** An answer read, less how its fork matches words. */
const read = (query: Option.Option<string>, output: Schema.Json) => {
  const { matching: _, partial: __, ...search } = Result.getOrThrow(Recall.readSearch(query, output))
  return search
}

describe("the host's search answer", () => {
  test("gives the same hits, ranks, cursor and progress from either fork's form", () => {
    for (const answers of [split, unified]) {
      const first = read(QUERY, answers.first)
      expect((first.results ?? []).map((result) => [result.sessionID, result.matches.map((match) => match.messageID ?? match.type)])).toEqual([
        ["ses_c", ["title"]],
        ["ses_a", ["title", "msg_a2", "msg_a1"]],
      ])
      expect(first.next).toBe(2)
      expect((read(QUERY, answers.rest).results ?? []).map((result) => result.sessionID)).toEqual(["ses_b"])
      expect(read(QUERY, answers.rest).next).toBeUndefined()
      expect((read(QUERY, answers.alone).results ?? []).flatMap((result) => result.matches.map((match) => match.snippet))).toEqual(["Walrus migration plan", "second walrus note"])
      expect((read(LIST, answers.list).sessions ?? []).map((row) => row.sessionID)).toEqual(["ses_a", "ses_b", "ses_c"])
      expect(read(LIST, answers.list).next).toBeNull()
      expect(read(QUERY, answers.building).index).toEqual({ status: "building", processed: 0, total: 6 })
    }
    for (const asked of ["building", "first", "rest", "alone", "none"] as const) expect(read(QUERY, unified[asked])).toEqual(read(QUERY, split[asked]))
    expect(read(LIST, unified.list)).toEqual(read(LIST, split.list))
  })

  test("a search that found nothing is empty, and a blank query is a list", () => {
    for (const answers of [split, unified]) {
      expect(read(QUERY, answers.none)).toEqual({ results: [] })
      expect((read(Option.some("  "), answers.list).sessions ?? []).length).toBe(3)
    }
  })

  test("an answer in a form known to neither fork, or with a field of the wrong type, fails and repeats no value", () => {
    const row = { sessionID: "ses_a", title: "private title", directory: "/w", created: "c", updated: "u" }
    const hits: ReadonlyArray<Schema.Json> = [
      {},
      json("null"),
      [],
      "private title",
      { hits: [row] },
      { sessions: [row] },
      { results: "private title" },
      json('{ "items": null }'),
      { items: [row] },
      { items: [{ ...row, matches: [{ type: "user", time: "t" }] }] },
      { items: [], next: "2" },
      { items: [], partial: "yes" },
      { results: [], index: { status: "building" } },
    ]
    const lists: ReadonlyArray<Schema.Json> = [{}, { results: [] }, { sessions: [{ ...row, title: 3 }] }, { items: ["ses_a"] }]
    for (const [query, answers] of [[QUERY, hits], [LIST, lists]] as const)
      for (const answer of answers) {
        const failed = Option.getOrThrow(Result.getFailure(Recall.readSearch(query, answer)))
        expect(failed).toBeInstanceOf(Recall.ForkSearchUnread)
        expect(failed.message).toContain("in a shape this plugin does not read")
        expect(failed.message).not.toContain("private title")
      }
  })

  test("an answer partial without its index's progress still says it may be missing hits", () => {
    const note = (output: Schema.Json) => Recall.partialNote(Result.getOrThrow(Recall.readSearch(QUERY, output)))
    expect(Option.getOrThrow(note({ partial: true, items: [] }))).toContain("not complete")
    expect(Option.getOrThrow(note(unified.building))).toContain("0 of 6 indexed")
    expect(note(unified.none)).toEqual(Option.none())
  })
})
