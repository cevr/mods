// The stored format changes additively only. The installed build (6fecc6b4) is held as its statements, verbatim
// (store-6fecc6b4.fixture.json): a file it made opens here with every note read and no kept value changed; a note this
// build writes, its ranges included, reads through the installed build's statements with every column it knows as
// written; and a correction there leaves the ranges in place.
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import type { Draft } from "../note.ts"
import INSTALLED from "./store-6fecc6b4.fixture.json"
import * as Store from "./store.ts"

/** A notes row as the installed build reads it: the columns it knows. */
interface InstalledRow {
  readonly id: number
  readonly scope: string
  readonly project: string
  readonly text: string
  readonly tags: string
  readonly created: number
  readonly updated: number
  readonly uses: number
  readonly shown: number
  readonly used: number
  readonly session: string
  readonly place: string
  readonly ref: string
}

const DRAFT: Draft = { scope: "project", project: "p1", text: "Deploys need a changeset", tags: ["deploy"], created: 1, updated: 2, uses: 0, shown: 0, used: 0, session: "ses_a", place: "/work/p1", ref: "mac:ses_a/msg_1" }
const FIXED = "Deploys need a changeset and a green gate"

/** The draft's values in the installed insert's order. */
const valuesOf = (draft: Draft, text: string): ReadonlyArray<string | number> => [draft.scope, draft.project, text, '["deploy"]', draft.created, draft.updated, draft.uses, draft.shown, draft.used, draft.session, draft.place, "mac:ses_a/msg_1"]

/** A database as the installed build makes it. */
const installedFile = () => {
  const db = new Database(":memory:", { strict: true })
  for (const statement of INSTALLED.schema) db.run(statement)
  return db
}

const installedRead = (db: Database, id: number) => db.query<InstalledRow, [number]>(INSTALLED.get).get(id)

describe("the stored format, against the installed build 6fecc6b4", () => {
  it.effect("a file the installed build made opens here: its notes read as they were, no kept value changed", () =>
    Effect.gen(function* () {
      const db = installedFile()
      const written = db.query<InstalledRow, Array<string | number>>(INSTALLED.insert).get(...valuesOf(DRAFT, DRAFT.text))
      Store.prepared(db)
      expect(yield* Store.make(db).get(written!.id)).toEqual({ ...DRAFT, id: written!.id })
      // The row as the installed build reads it: every value it wrote, and the added column at its default.
      const withDefault = { ...written!, ranges: "" }
      expect(installedRead(db, written!.id)).toEqual(withDefault)
      db.close()
    }),
  )

  it.effect("a note this build writes, with its ranges, reads through the installed statements; a correction there keeps the ranges", () =>
    Effect.gen(function* () {
      const db = installedFile()
      Store.prepared(db)
      const ranges = ["mac:ses_a/msg_1..msg_2", "mac:ses_b/msg_5..msg_9"]
      const written = yield* Store.make(db).add({ ...DRAFT, ranges })
      expect(installedRead(db, written.id)).toMatchObject({ id: written.id, scope: "project", project: "p1", text: DRAFT.text, tags: '["deploy"]', created: 1, updated: 2, session: "ses_a", place: "/work/p1", ref: "mac:ses_a/msg_1" })
      db.query(INSTALLED.update).run(...valuesOf(DRAFT, FIXED), written.id)
      expect(yield* Store.make(db).get(written.id)).toEqual({ ...written, text: FIXED })
      db.close()
    }),
  )
})
