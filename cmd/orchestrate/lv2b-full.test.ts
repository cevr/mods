// LV-2b T3 (mods/log-view/SPEC.md, section LV-2b): the commitment record and the orchestrate unit rows, whole.
//
// A run of the orchestrator's tools (commitments add, assign, decide, release, a refused release; orchestrate lane, a
// worker's start and hand-back, a refused land, a queued one, its run) is played in the simulated host, on the
// commitment record production keeps (SQLite, in a scratch file) and on the memory record. After every step the fold
// of the records must equal what each store's own read returns, with NO projection:
//
// - the commitment record: `CommitmentRecord.read`, every field of every commitment and of its history;
// - the unit rows: `LedgerStore.units(repo)`, every field of every row (repo, run, id, status, phase, round, head,
//   landed, lane, branch, updatedAt).
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, type Schema, type Scope } from "effect"
import { expect, it } from "effect-bun-test"
import * as RecordFileLive from "@dotfiles/opencode-orchestrate/filestore/record-file"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { platform as ownPlatform } from "@dotfiles/opencode-orchestrate/node/platform"
import * as Reasons from "@dotfiles/opencode-orchestrate/reasons"
import type * as Rec from "@dotfiles/opencode-orchestrate/record"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { CommitmentRecord, LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { entryOf, jsonOf, liveRecordsIn, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { batchIn, boot, HAND_BACK, lawFor, ORCHESTRATE, putDoc, recorded, requestHeadFor, type Run, stampOf, suffixOf, WORK } from "./orch-tools-world.ts"
import { namedRecord, type RecordLayer } from "./server.ts"

const REPO = "world"
const UNIT = "unit-lv2b"

/** A commitment record for one run: the plugin's layer, the boot option that names it, and the record's own read. */
interface Kind {
  readonly name: string
  readonly make: Effect.Effect<
    { readonly layer: RecordLayer; readonly record: Option.Option<string>; readonly read: Effect.Effect<Rec.Snapshot> },
    never,
    FileSystem.FileSystem | Path.Path | Scope.Scope
  >
}

const memoryKind: Kind = {
  name: "memory",
  make: Effect.map(MemoryRecord.empty, (ref) => ({
    layer: () => Layer.mergeAll(MemoryRecord.layerOn(ref), Reasons.noEvidence, RecordFileLive.layer(Option.none())),
    record: Option.none(),
    read: Effect.map(Ref.get(ref), (held) => held.snapshot),
  })),
}

/** The record `cmd/orchestrate/server.ts` keeps on the host: SQLite, here in a scratch file, read by its own layer. */
const sqliteKind: Kind = {
  name: "SQLite",
  make: Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const db = paths.join(yield* Effect.orDie(files.makeTempDirectoryScoped({ prefix: "lv2b-record-" })), "commitments.db")
    const read = Effect.scoped(
      Effect.flatMap(Layer.build(Layer.provide(SqliteRecord.layerScratch(db), ownPlatform)), (context) => Context.get(context, CommitmentRecord).read),
    )
    return { layer: namedRecord, record: Option.some(db), read: Effect.orDie(read) }
  }),
}

/** What a run leaves after one step: the fold of the records, and each store's own read. */
interface Checkpoint {
  readonly step: string
  readonly commitments: { readonly folded: Option.Option<Rec.Snapshot>; readonly stored: Rec.Snapshot }
  readonly units: { readonly folded: Schema.Json; readonly stored: Schema.Json }
}

const play = Effect.fn("Lv2bOrchestrate.play")(function* (kind: Kind) {
  const made = yield* kind.make
  const collector = makeLogCollector()
  const run: Run = yield* boot(1, true, { unitsAnswer: true, ...Option.match(made.record, { onNone: () => ({}), onSome: (record) => ({ record }) }) }, made.layer)
  yield* run.world.load(Plugins.queue(), { directory: WORK })
  yield* run.world.load(Plugins.questions, { directory: WORK })
  yield* run.world.load(collector.plugin, { directory: WORK })
  const root = yield* run.world.session(WORK, { title: "LV-2b orchestrator" })
  const ledger = Context.get(yield* Layer.build(MemoryLedgerStore.layerOn(run.ledger)), LedgerStore)
  const checkpoints: Array<Checkpoint> = []
  const checkpoint = (step: string) =>
    Effect.gen(function* () {
      const observed = storesObserved(liveRecordsIn(collector, run.world), REPO)
      checkpoints.push({
        step: `${kind.name} ${step}`,
        commitments: { folded: Option.fromUndefinedOr(observed.commitments[WORK]), stored: yield* made.read },
        units: { folded: entryOf(observed.units, REPO, []), stored: jsonOf(yield* ledger.units(REPO)) },
      })
    })
  const commitments = (step: string, input: { readonly [key: string]: Schema.Json }, refused: boolean) =>
    Effect.gen(function* () {
      const answer = yield* run.world.tool(root, "commitments", input)
      expect([step, answer.error]).toEqual([step, refused])
      yield* checkpoint(step)
    })

  expect((yield* run.world.tool(root, "ask_user_async", { questions: [{ question: "May I drop c-alpha: Widen the records?", commitment: "c-alpha", options: [{ label: "Yes, drop c-alpha", closes: true }, { label: "No, keep c-alpha" }], assume: "No, keep c-alpha" }] })).error).toBe(false)
  yield* commitments("add", { action: "add", source_kind: "plan-part", source_ref: "plan.md:7", parts: [{ id: "c-alpha", title: "Widen the records" }, { id: "c-beta", title: "Rebuild the stores" }] }, false)
  yield* commitments("refused release", { action: "release", id: "c-nonexistent" }, true)
  yield* commitments("assign", { action: "assign", id: "c-alpha", owner_lane: "root" }, false)
  yield* commitments("assign the second", { action: "assign", id: "c-beta", owner_lane: "root" }, false)
  yield* commitments("release", { action: "release", id: "c-beta" }, false)
  yield* run.world.rpc(QUESTIONS.id, "answer", { sessionID: root, answers: [{ id: "q1", answer: "Yes, drop c-alpha", picked: 0 }] })
  yield* run.world.until(run.settled, 60_000)
  yield* commitments("decide", { action: "decide", id: "c-alpha", why: "the owner approved it", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } }, false)

  expect((yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: UNIT })).error).toBe(false)
  yield* checkpoint("lane")
  const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: UNIT })
  putDoc(run, UNIT, requestName(1), `Head: ${requestHeadFor(UNIT, 1)}\n`, stampOf(run))
  const started = yield* run.probe(root, "subagent", {
    agent: "implementor",
    step: { run: "repository", unit: UNIT, round: 1 }, description: laneNote(suffixOf(laned.text)),
    prompt: `${HAND_BACK} implementor ${UNIT} r1: ready ${requestName(1)}`,
    background: true,
  })
  expect(started.error).toBe(false)
  yield* run.world.until(run.settled, 60_000)
  yield* checkpoint("hand-back")
  expect((yield* run.probe(root, ORCHESTRATE, { action: "land", units: [UNIT] })).error).toBe(true)
  yield* checkpoint("refused land")
  putDoc(run, UNIT, requestName(1), `Head: ${requestHeadFor(UNIT, 1)}\nLaw: ${lawFor(UNIT)}\n`, stampOf(run))
  const queued = yield* run.probe(root, ORCHESTRATE, { action: "land", units: [UNIT] })
  expect(queued.error).toBe(false)
  yield* checkpoint("queued")
  yield* recorded(run, batchIn(queued.text))
  expect(run.logs.get(UNIT)?.state).toBe("merged")
  // The run's records ride on the root's next call.
  expect((yield* run.probe(root, ORCHESTRATE, { action: "status" })).error).toBe(false)
  yield* checkpoint("landed")
  return checkpoints
})

for (const kind of [sqliteKind, memoryKind]) {
  describe(`LV-2b orchestrate on the ${kind.name} commitment record`, () => {
    it.scopedLive("T3 (commitments): after every step the fold of the records equals the record's own read, every field of every commitment", () =>
      Effect.gen(function* () {
        const checkpoints = yield* play(kind)
        expect(checkpoints).toHaveLength(11)
        // Not vacuous: the record holds the commitments at the end.
        expect(checkpoints.map((each) => each.commitments.stored.commitments.size).at(-1)).toBeGreaterThanOrEqual(2)
        for (const each of checkpoints) expect([each.step, each.commitments.folded]).toEqual([each.step, Option.some(each.commitments.stored)])
      }).pipe(Effect.provide(Layer.merge(BunServices.layer, ownPlatform))),
    )

    it.scopedLive("T3 (units): after every step the fold of the records equals the ledger's own unit rows, every field of every row", () =>
      Effect.gen(function* () {
        const checkpoints = yield* play(kind)
        for (const each of checkpoints) expect([each.step, each.units.folded]).toEqual([each.step, each.units.stored])
      }).pipe(Effect.provide(Layer.merge(BunServices.layer, ownPlatform))),
    )
  })
}
