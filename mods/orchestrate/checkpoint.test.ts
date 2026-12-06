// RED (planner memory-compaction r1, row M3): the code spec of mods/orchestrate/checkpoint.ts, which does not exist yet.
// What a session holds after a compaction is derived from rows and from its own stored turns; no model writes it, and
// it is never made from the checkpoint before it. So a compaction cannot lose an open directive: whatever was recorded
// and is still open is in the text with the reference that opens its turn, in the owner's words while the budget
// allows and as a head with the reference when it does not. An ended row is never shown as open. A turn of his that no
// row cites is listed too. Facts that only a fresh read can give (the time, bindings, heads, what runs) are not in the
// input, so they cannot be in the text; the text ends with how to read each. With no rows to read it still has the
// cursor and his turns.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { checkpointOf, type Cursor, HEADINGS, MIN_BUDGET, NEVER_CARRIED, type Row, type Turn, UNREAD } from "./checkpoint.ts"

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

/** A choice between two made values; neither side draws from the generator. */
const when = <A>(test: boolean, yes: A, no: A): A => {
  if (test) return yes
  return no
}

const CURSOR: Cursor = { session: "host:ses_a", first: "msg_0001", last: "msg_0400", count: 400, ledgerSeq: 39 }
const ref = (index: number) => "host:ses_a/msg_" + String(index).padStart(4, "0")
const words = (next: () => number, id: string) => "WORDS-" + id + " " + Array.from({ length: 3 + Math.floor(next() * 60) }, (_, k) => "w" + k).join(" ")

const KINDS = ["directive", "rule", "ask", "work"] as const
const STATES = ["open", "open", "open", "done", "withdrawn", "superseded"] as const

/** Rows as a run leaves them: some open, some ended, each citing the turn that made it. */
const rowsOf = (seed: number): ReadonlyArray<Row> => {
  const next = seeded(seed)
  return Array.from({ length: 1 + Math.floor(next() * 40) }, (_, index) => {
    const id = "r" + seed + "-" + index
    return { id, kind: KINDS[Math.floor(next() * KINDS.length)] ?? "work", state: STATES[Math.floor(next() * STATES.length)] ?? "open", words: words(next, id), refs: [ref(index + 1)], waitsOn: when(next() < 0.2, ["q1"], []), askedAt: when(next() < 0.3, Option.some("2026-12-05T23:06:53Z"), Option.none()), replaces: [] }
  })
}
const turnsOf = (seed: number): ReadonlyArray<Turn> => {
  const next = seeded(seed + 1000)
  return Array.from({ length: Math.floor(next() * 12) }, (_, index) => ({ ref: ref(500 + index), text: words(next, "t" + seed + "-" + index) }))
}
const open = (rows: ReadonlyArray<Row>) => rows.filter((row) => row.state === "open")
const roomy = 1_000_000

describe("checkpointOf", () => {
  test("at any budget every open row is in the text by id and by each reference", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rows = rowsOf(seed)
      for (const budget of [MIN_BUDGET, 2_000, 8_000, roomy]) {
        const text = checkpointOf({ rows: Option.some(rows), turns: turnsOf(seed), cursor: CURSOR }, budget)
        for (const row of open(rows)) {
          expect(text).toContain(row.id)
          for (const each of row.refs) expect(text).toContain("[" + each + "]")
        }
      }
    }
  })

  test("within the budget every open row is in the owner's words, whole", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rows = rowsOf(seed)
      const text = checkpointOf({ rows: Option.some(rows), turns: turnsOf(seed), cursor: CURSOR }, roomy)
      for (const row of open(rows)) expect(text).toContain(row.words)
    }
  })

  test("a turn of his that no row cites is listed with its reference; one a row cites is not repeated", () => {
    const rows: ReadonlyArray<Row> = [{ id: "d1", kind: "directive", state: "open", words: "do all seven", refs: [ref(12)], waitsOn: [], askedAt: Option.none(), replaces: [] }]
    const turns: ReadonlyArray<Turn> = [{ ref: ref(12), text: "do all seven" }, { ref: ref(395), text: "after the rest, run the audit" }]
    const text = checkpointOf({ rows: Option.some(rows), turns, cursor: CURSOR }, roomy)
    const bare = text.slice(text.indexOf(HEADINGS.turns))
    expect(bare).toContain("[" + ref(395) + "]")
    expect(bare).toContain("after the rest, run the audit")
    expect(bare.slice(0, bare.indexOf(HEADINGS.never))).not.toContain("[" + ref(12) + "]")
  })

  test("an ended row is never above the ended heading, and its words are nowhere", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rows = rowsOf(seed)
      const text = checkpointOf({ rows: Option.some(rows), turns: [], cursor: CURSOR }, roomy)
      const above = text.slice(0, text.indexOf(HEADINGS.ended))
      for (const row of rows.filter((each) => each.state !== "open")) {
        expect(above).not.toContain(row.id + " ")
        expect(text).not.toContain(row.words)
      }
    }
  })

  test("an ask that work waits on is under the owed heading with the time it was asked", () => {
    const rows: ReadonlyArray<Row> = [{ id: "q1", kind: "ask", state: "open", words: "Start units 2-7?", refs: [ref(40)], waitsOn: [], askedAt: Option.some("2026-12-05T23:06:53Z"), replaces: [] }, { id: "units-2-7", kind: "directive", state: "open", words: "start unit 2 only after I say go", refs: [ref(12)], waitsOn: ["q1"], askedAt: Option.none(), replaces: [] }]
    const text = checkpointOf({ rows: Option.some(rows), turns: [], cursor: CURSOR }, roomy)
    const owed = text.slice(text.indexOf(HEADINGS.owed), text.indexOf(HEADINGS.directives))
    expect(owed).toContain("q1")
    expect(owed).toContain("2026-12-05T23:06:53Z")
    expect(owed).toContain("units-2-7")
  })

  test("the text is the same for the same rows in any order, and it comes from no checkpoint before it", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const rows = rowsOf(seed)
      const input = { turns: turnsOf(seed), cursor: CURSOR }
      expect(checkpointOf({ ...input, rows: Option.some([...rows].reverse()) }, 8_000)).toBe(checkpointOf({ ...input, rows: Option.some(rows) }, 8_000))
    }
    expect(checkpointOf.length).toBe(2)
  })

  test("a run of compactions never drops a directive that is still open", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const next = seeded(seed + 77)
      let rows: ReadonlyArray<Row> = []
      for (let step = 0; step < 60; step++) {
        const id = "d" + seed + "-" + step
        if (next() < 0.5) rows = [...rows, { id, kind: "directive", state: "open", words: words(next, id), refs: [ref(step + 1)], waitsOn: [], askedAt: Option.none(), replaces: [] }]
        else if (rows.length > 0) rows = rows.map((row, index) => when(index === Math.floor(next() * rows.length), { ...row, state: "withdrawn" as const }, row))
        if (next() < 0.3) {
          const text = checkpointOf({ rows: Option.some(rows), turns: [], cursor: { ...CURSOR, ledgerSeq: step } }, 4_000)
          for (const row of open(rows)) expect(text).toContain("[" + row.refs[0] + "]")
        }
      }
    }
  })

  test("it ends with how to read what is never carried, and holds the cursor", () => {
    const text = checkpointOf({ rows: Option.some(rowsOf(3)), turns: turnsOf(3), cursor: CURSOR }, 8_000)
    expect(text.endsWith(NEVER_CARRIED + "\n")).toBe(true)
    for (const each of [CURSOR.session, CURSOR.first, CURSOR.last, String(CURSOR.count)]) expect(text).toContain(each)
  })

  test("with no rows to read it still has the cursor and his turns, and says the rows were not read", () => {
    const turns = turnsOf(5)
    const text = checkpointOf({ rows: Option.none(), turns, cursor: CURSOR }, roomy)
    expect(text).toContain(UNREAD)
    expect(text).toContain(CURSOR.first)
    for (const turn of turns) expect(text).toContain(turn.text)
  })
})
