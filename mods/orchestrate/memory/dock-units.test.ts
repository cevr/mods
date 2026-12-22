// What one dock read costs: the rows the ledger gives and the size of the answer follow the root's live children, however
// many have ended. Rows are counted, never timed.
import { DockUnits, stepsOf } from "@dotfiles/decider/dock-record"
import { expect } from "bun:test"
import { Array as Arr, Effect, Ref, Schema } from "effect"
import { it } from "effect-bun-test"
import { dockUnits } from "../dock-units.ts"
import { type LedgerWrite, type SessionFields, sessionReport, type SessionFilter } from "../ledger-store.ts"
import { LedgerStore } from "../service.ts"
import * as MemoryLedgerStore from "./ledger-store.ts"

const encoded = Schema.encodeSync(Schema.fromJsonString(DockUnits))
const LIVE = 40
const ROOT = "ses_root"
const BEGAN = "2026-11-04T15:01:00.000Z"
const ENDED = "2026-11-04T15:02:00.000Z"
const child = (id: string, fields: SessionFields): LedgerWrite =>
  sessionReport(id, 1, "call", { repo: "world", parent: ROOT, agent: "implementor", role: "implementor", unit: `unit-${id}`, round: 1, started: BEGAN, ...fields })
const live = (n: number) => `ses_live_${n}`
const RUNNING = Arr.makeBy(LIVE, live).toSorted()

/** One read of a root with `ended` children behind it and `LIVE` running: its steps' children, the rows read and its size. */
const readWith = (ended: number, children: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    yield* store.write([
      ...Arr.makeBy(ended, (n) => child(`ses_old_${n}`, { ended: ENDED, outcome: "succeeded" })),
      ...Arr.makeBy(LIVE, (n) => child(live(n), {})),
    ])
    const rows = yield* Ref.make(0)
    const sessions = (filter: SessionFilter) => Effect.tap(store.sessions(filter), (found) => Ref.update(rows, (count) => count + found.length))
    const answer = yield* dockUnits({ units: store.units, sessions }, "world", { sessionID: ROOT, children })
    return { named: [...stepsOf(answer).keys()].toSorted(), rows: yield* Ref.get(rows), bytes: encoded(answer).length }
  }).pipe(Effect.provide(MemoryLedgerStore.layerOn(MemoryLedgerStore.empty())))

it.effect("the rows a dock read takes and its answer's size are the same with 100 and with 3,000 ended children", () =>
  Effect.gen(function* () {
    const few = yield* readWith(100)
    expect(few.named).toEqual(RUNNING)
    expect(few.rows).toBe(LIVE)
    expect(yield* readWith(3_000)).toEqual(few)
  }),
)

it.effect("an ended child the dock names has its step, at the cost of its own row", () =>
  Effect.gen(function* () {
    const read = yield* readWith(3_000, ["ses_old_7", "ses_nowhere"])
    expect(read.named).toEqual([...RUNNING, "ses_old_7"].toSorted())
    expect(read.rows).toBe(LIVE + 1)
  }),
)
