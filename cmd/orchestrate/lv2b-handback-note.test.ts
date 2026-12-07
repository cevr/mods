// LV-2b: a step's hand-back moves its unit on the ledger, and the only message that says so is one silent line to the
// root that started the step: one note per move, carrying the rows the ledger wrote as a `unit.rows` record in its
// metadata, waking nothing (it waits in the root's inbox for its next turn).
import { describe } from "bun:test"
import { Context, Effect, Layer, Option, Predicate } from "effect"
import { expect, it } from "effect-bun-test"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { platform as ownPlatform } from "@dotfiles/opencode-orchestrate/node/platform"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import * as BunServices from "@effect/platform-bun/BunServices"
import { makeUnitRowsLog, unitRowRecordOf } from "../../mods/log-view/orchestrate-records.ts"
import { unitOpen, unitPlan } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as Plugins from "../../sim/plugins.ts"
import { boot, HAND_BACK, ORCHESTRATE, putDoc, requestHeadFor, suffixOf, WORK } from "./orch-tools-world.ts"

const UNIT = "unit-note"

/** The orchestrate notes a session holds, delivered or waiting, and whether each still waits. */
const notesIn = (session: { readonly inbox: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly metadata?: unknown }>; readonly messages: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly metadata?: unknown }> }) =>
  [...session.inbox.map((item) => ({ item, waiting: true })), ...session.messages.map((item) => ({ item, waiting: false }))].filter(
    ({ item }) => item.type === "synthetic" && Predicate.isObject(item.metadata) && "source" in item.metadata && item.metadata.source === "orchestrate",
  )

describe("LV-2b hand-back note", () => {
  it.scopedLive("an implementor's hand-back leaves one silent line in its root, its record the unit row the ledger wrote", () =>
    Effect.gen(function* () {
      const run = yield* boot(1, true, { unitsAnswer: true })
      yield* run.world.load(Plugins.queue(), { directory: WORK })
      yield* run.world.load(Plugins.questions, { directory: WORK })
      const root = yield* run.world.session(WORK, { title: "LV-2b note" })
      const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: UNIT })
      expect(laned.error).toBe(false)
      putDoc(run, UNIT, requestName(1), `Head: ${requestHeadFor(UNIT, 1)}\n`, run.world.now())
      const started = yield* run.probe(root, "subagent", {
        agent: "implementor",
        description: `implementor ${UNIT} r1 ${laneNote(suffixOf(laned.text))}`,
        prompt: `${HAND_BACK} implementor ${UNIT} r1: ready ${requestName(1)}`,
        background: true,
      })
      expect(started.error).toBe(false)
      const turns = () => Option.match(Option.fromUndefinedOr(run.world.sessions.get(root)), { onNone: () => 0, onSome: (each) => each.messages.filter((message) => message.type === "assistant").length })
      const before = turns()
      yield* run.world.until(run.settled, 60_000)
      const session = yield* Effect.orDie(Effect.fromOption(Option.fromUndefinedOr(run.world.sessions.get(root))))
      const notes = notesIn(session)
      expect(notes.map(({ item }) => item.text)).toEqual([`${UNIT}: verify r1`])
      // It woke nothing: the root is idle and ran the turns the subagent's start and completion woke it for (2 at this
      // seed, as without the note; a note that woke the root makes it 3).
      expect([session.running, turns() - before]).toEqual([false, 2])
      // Its record is the row the ledger wrote, whole.
      const ledger = Context.get(yield* Layer.build(MemoryLedgerStore.layerOn(run.ledger)), LedgerStore)
      const written = (yield* Effect.orDie(ledger.units("world"))).filter((row) => row.id === UNIT).map(unitRowRecordOf)
      expect(notes.map(({ item }) => (Predicate.isObject(item.metadata) && "record" in item.metadata ? item.metadata.record : undefined))).toEqual([
        expect.objectContaining({ v: 1, t: "unit.rows", rows: written }),
      ])
    }).pipe(Effect.provide(Layer.merge(BunServices.layer, ownPlatform))),
  )

  it.effect("the rows a record carries are each unit's changed rows, once: a write repeated changes nothing to carry", () =>
    Effect.gen(function* () {
      const inner = Context.get(yield* Layer.build(MemoryLedgerStore.layer), LedgerStore)
      const log = yield* makeUnitRowsLog(inner)
      const key = { repo: "world", run: "run-a", unit: "u1" }
      yield* log.store.write([unitOpen(key, Option.none(), Option.none())])
      const first = yield* log.take
      expect(first.map((row) => [row.id, row.phase, row.round])).toEqual([["u1", "new", 0]])
      expect(yield* log.take).toEqual([])
      yield* log.store.write([unitOpen(key, Option.none(), Option.none())])
      expect(yield* log.take).toEqual([])
      yield* log.store.write([unitPlan(key, "implement", 1)])
      expect((yield* log.take).map((row) => [row.id, row.phase, row.round])).toEqual([["u1", "implement", 1]])
    }).pipe(Effect.scoped),
  )
})
