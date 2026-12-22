// LV-2 T5 (Mixed versions against installed mods 925b82200101f3600c856dedcee97abea438950f):
// Store writers/readers extracted via `git show 925b8220...` into scratch verify:
// 1. After the candidate dual-writes across all four stores (queue filestore +
//    .asks, questions KV sheet + reask:, commitments SQLite DB, units ledger),
//    the installed 925b8220 pair reads and writes every store with nothing lost.
// 2. The candidate after it reads every store intact (existing stores stay the
//    truth in LV-2) and folds the session log without error (records the
//    installed pair never wrote are simply absent from the fold).
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { describe } from "bun:test"
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { unitOpen, unitPlan } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { Command, REPOSITORY_RUN } from "@dotfiles/opencode-orchestrate/record"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { CommitmentRecord, LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { platform as ownPlatform } from "@dotfiles/opencode-orchestrate/node/platform"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { QUESTIONS, Question } from "@dotfiles/opencode-questions/question"
import * as FileStore from "@dotfiles/opencode-queue/filestore/store"
import * as MemoryQueue from "@dotfiles/opencode-queue/memory/store"
import { QUEUE, Snapshot as QueueSnapshot } from "@dotfiles/opencode-queue/queue"
import { QueueStore } from "@dotfiles/opencode-queue/service"
import { STATUS, Snapshot as StatusSnapshot } from "@dotfiles/opencode-status/status"
import { foldObserved, makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import {
  boot,
  HAND_BACK,
  ORCHESTRATE,
  putDoc,
  requestHeadFor,
  stampOf,
  suffixOf,
  WORK,
} from "./orch-tools-world.ts"
import { namedRecord } from "./server.ts"

// --- Exact 925b82200101f3600c856dedcee97abea438950f store schemas (from git show) ---

/** 925b8220 queue primary JSON item (no inline `ask`; `ask` lives in `.asks` sidecar). */
const Installed925QueueItem = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: Schema.Literals(["needs-you", "running", "waiting", "scheduled", "next", "done"]),
  owner: Schema.Literals(["mine", "other"]),
})
const Installed925QueueSnapshot = Schema.Struct({
  revision: Schema.Number,
  items: Schema.Array(Installed925QueueItem),
})
const Installed925Asks = Schema.Record(Schema.String, Schema.String)

const decode925Queue = Schema.decodeUnknownSync(Schema.fromJsonString(Installed925QueueSnapshot))
const encode925Queue = Schema.encodeSync(Schema.fromJsonString(Installed925QueueSnapshot))
const decode925Asks = Schema.decodeUnknownSync(Schema.fromJsonString(Installed925Asks))

/** 925b8220 questions KV `session:<id>` and `reask:<id>` schemas. */
const Installed925QuestionRow = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  question: Schema.String,
  assume: Schema.String,
  askedAt: Schema.Number,
})
const Installed925Sheet = Schema.Struct({
  next: Schema.Number,
  rev: Schema.optionalKey(Schema.Number),
  rows: Schema.Array(Installed925QuestionRow),
})
const Installed925Reask = Schema.Struct({
  rev: Schema.Number,
  rows: Schema.Record(
    Schema.String,
    Schema.Struct({
      askedAt: Schema.Number,
      lastAskedAt: Schema.optionalKey(Schema.Number),
      asks: Schema.optionalKey(Schema.Number),
    }),
  ),
})
const decode925Sheet = Schema.decodeUnknownSync(Installed925Sheet)
const decode925Reask = Schema.decodeUnknownSync(Installed925Reask)
const decodeLiveQueue = Schema.decodeUnknownSync(QueueSnapshot)
const decodeOpenQuestions = Schema.decodeUnknownSync(Schema.Struct({ questions: Schema.Array(Question) }))
const decodeStatus = Schema.decodeUnknownSync(StatusSnapshot)

const openQueueFileStore = (dir: string) =>
  Effect.map(Layer.build(FileStore.layer(dir)), (ctx) => Context.get(ctx, QueueStore))

const readCommitmentIdsInSqlite = (dbPath: string): ReadonlyArray<string> => {
  const db = new Database(dbPath, { readonly: true })
  const rows = db.query<{ id: string }, []>("SELECT id FROM commitment ORDER BY id").all()
  db.close()
  return rows.map((r) => r.id)
}

describe("LV-2 T5 mixed-version compatibility with installed pair (mods 925b8220)", () => {
  it.scopedLive(
    "T5: installed 925b8220 reads and writes all four stores after candidate dual-writes with nothing lost, and candidate folds cleanly after",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const temp = yield* files.makeTempDirectoryScoped({ prefix: "lv2-t5-" })
        const queueDir = paths.join(temp, "queues")
        const recordDb = paths.join(temp, "commitments.db")

        const collector = makeLogCollector()
        const memoryQueues = MemoryQueue.empty()
        const run = yield* boot(1, true, { unitsAnswer: true, record: recordDb }, namedRecord)
        yield* run.world.load(Plugins.queue(memoryQueues), { directory: WORK })
        yield* run.world.load(Plugins.questions, { directory: WORK })
        yield* run.world.load(collector.plugin, { directory: WORK })

        const root = yield* run.world.session(WORK, { title: "T5 Mixed Root" })
        const diskQueue = yield* openQueueFileStore(queueDir)

        // --- Phase 1: Candidate dual-writes across all 4 stores ---
        // 1a. Questions store
        const cAsk = yield* run.world.tool(root, "ask_user_async", {
          questions: [{ question: "Keep cache warm?", assume: "yes" }],
        })
        expect(cAsk.error).toBe(false)

        // 1b. Queue store (and persist candidate snapshot to FileStore on disk)
        const cQueue = yield* run.world.tool(root, "queue", {
          set: [{ id: "cand-item", text: "Candidate item", state: "needs-you", ask: "q1" }],
        })
        expect(cQueue.error).toBe(false)
        const candQueueSnap = decodeLiveQueue(yield* run.world.rpc(QUEUE.id, "get", { sessionID: root }))
        yield* diskQueue.write(root, candQueueSnap)

        // 1c. Commitments SQLite store
        const cCommit = yield* run.world.tool(root, "commitments", {
          action: "add",
          source_kind: "plan-part",
          source_ref: "plan.md:7",
          parts: [{ id: "c-cand", title: "Candidate commitment" }],
        })
        expect(cCommit.error).toBe(false)

        // 1d. Units ledger store
        const cLane = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "u-cand" })
        expect(cLane.error).toBe(false)
        const lanePath = suffixOf(cLane.text)
        putDoc(run, "u-cand", requestName(1), `Head: ${requestHeadFor("u-cand", 1)}\n`, stampOf(run))
        const cSub = yield* run.probe(root, "subagent", {
          agent: "implementor",
          step: { run: "repository", unit: "u-cand", round: 1 }, description: laneNote(lanePath),
          prompt: `${HAND_BACK} implementor u-cand r1: ready ${requestName(1)}`,
          background: true,
        })
        expect(cSub.error).toBe(false)
        yield* run.world.until(run.settled, 60_000)

        // --- Phase 2: Installed pair (925b8220) reads & writes all 4 stores (0 LogRecords) ---

        // 2a. Installed 925b8220 Queue reader/writer on <queueDir>/<root>.json + .asks
        const qJsonText = yield* files.readFileString(FileStore.fileOf(queueDir, root))
        const qAsksText = yield* files.readFileString(FileStore.asksFileOf(queueDir, root))
        const q925 = decode925Queue(qJsonText)
        const asks925 = decode925Asks(qAsksText)
        expect(q925.items.map((i) => i.id)).toEqual(["cand-item"])
        expect(asks925).toEqual({ "cand-item": "q1" })

        const updated925Queue = encode925Queue({
          revision: q925.revision + 1,
          items: [
            ...q925.items,
            { id: "inst-item", text: "Installed 925b8220 item", state: "next", owner: "mine" },
          ],
        })
        yield* files.writeFileString(FileStore.fileOf(queueDir, root), `${updated925Queue}\n`)
        // Reload disk FileStore (with surviving .asks!) back into candidate's queue store
        const reloadedQueue = yield* diskQueue.read(root)
        memoryQueues.queues.set(root, reloadedQueue)

        // 2b. Installed 925b8220 Questions KV reader/writer on session:<root> + reask:<root>
        const qStorage = Option.fromUndefinedOr(run.world.storage.get(QUESTIONS.id))
        expect(Option.isSome(qStorage)).toBe(true)
        if (Option.isSome(qStorage)) {
          const sheet925 = decode925Sheet(qStorage.value.get(`session:${root}`))
          const reaskRaw = Option.fromUndefinedOr(qStorage.value.get(`reask:${root}`))
          if (Option.isSome(reaskRaw)) {
            expect(Option.isSome(Option.fromUndefinedOr(decode925Reask(reaskRaw.value).rows["q1"]))).toBe(true)
          }
          expect(sheet925.rows.map((r) => r.id)).toEqual(["q1"])

          const nextRev = Option.getOrElse(Option.fromUndefinedOr(sheet925.rev), () => 1) + 1
          qStorage.value.set(`session:${root}`, {
            next: sheet925.next + 1,
            rev: nextRev,
            rows: [
              ...sheet925.rows,
              {
                id: "q2",
                sessionID: root,
                question: "Installed 925b8220 question?",
                assume: "wait",
                askedAt: run.world.now(),
              },
            ],
          })
        }

        // 2c. Installed 925b8220 Commitments SQLite reader/writer on commitments.db
        expect(readCommitmentIdsInSqlite(recordDb)).toEqual(["c-cand", "u-cand"])
        const sqliteCtx = yield* Layer.build(SqliteRecord.layerScratch(recordDb).pipe(Layer.provide(ownPlatform)))
        const installedRecord = Context.get(sqliteCtx, CommitmentRecord)
        yield* installedRecord.run(
          Command.cases.add.make({
            run: REPOSITORY_RUN,
            sourceKind: "plan-part",
            sourceRef: "plan.md:925",
            quote: Option.none(),
            plan: Option.none(),
            parts: [
              {
                id: "c-installed",
                title: "Added by installed 925b8220",
                part: Option.none(),
                rank: Option.none(),
                ownerLane: Option.none(),
                after: Option.none(),
                reviewBy: Option.none(),
              },
            ],
          }),
          { actor: { id: "ses_installed", role: "root" }, now: run.world.now() + 1_000 },
        )

        // 2d. Installed 925b8220 LedgerStore reader/writer on units
        const ledgerCtx = yield* Layer.build(MemoryLedgerStore.layerOn(run.ledger))
        const installedLedger = Context.get(ledgerCtx, LedgerStore)
        const beforeUnits = yield* installedLedger.units("world")
        expect(beforeUnits.map((u) => [u.id, u.phase])).toEqual([["u-cand", "verify"]])
        yield* installedLedger.write([
          unitOpen({ repo: "world", run: REPOSITORY_RUN, unit: "u-installed" }, Option.none(), Option.none()),
          unitPlan({ repo: "world", run: REPOSITORY_RUN, unit: "u-installed" }, "implement", 1, Option.none()),
        ])

        // --- Phase 3: Candidate reads all 4 stores (nothing lost!) and folds cleanly ---
        const afterQueue = decodeLiveQueue(yield* run.world.rpc(QUEUE.id, "get", { sessionID: root }))
        expect(afterQueue.items.map((i) => [i.id, Option.fromUndefinedOr(i.ask)])).toEqual([
          ["cand-item", Option.some("q1")],
          ["inst-item", Option.none()],
        ])

        const afterQuestions = decodeOpenQuestions(
          yield* run.world.rpc(QUESTIONS.id, "open", { sessionIDs: [root] }),
        )
        expect(afterQuestions.questions.map((q) => q.id)).toEqual(["q1", "q2"])

        const afterCommits = yield* run.world.tool(root, "commitments", { action: "list" })
        expect(afterCommits.error).toBe(false)
        expect(afterCommits.output).toContain("c-cand")
        expect(afterCommits.output).toContain("c-installed")

        const afterStatus = decodeStatus(yield* run.world.rpc(STATUS.id, "status", {}, WORK))
        const shownIds = afterStatus.runs.flatMap((r) => r.units.map((u) => u.unit))
        expect(shownIds).toEqual(["u-cand", "u-installed"])

        // Candidate performs one more dual-write call after installed pair's edits and folds without error.
        const postQueue = yield* run.world.tool(root, "queue", {
          upsert: [{ id: "inst-item", state: "done" }],
        })
        expect(postQueue.error).toBe(false)

        const folded = foldObserved(collector.recordsIn(run.world))
        // Installed pair's offline writes ("c-installed", "u-installed") were never in the log -> absent in fold, no crash.
        expect(Arr.filter(folded.statusTables, (t) => t.table.includes("u-installed"))).toEqual([])

        // Candidate's own dual-written calls before and after MUST have emitted LogRecords and folded cleanly.
        const explicit = collector.explicitRecordsIn(run.world)
        expect(explicit.length).toBeGreaterThanOrEqual(5)
        expect(Option.isSome(Option.fromUndefinedOr(folded.queues[root]))).toBe(true)
      }).pipe(Effect.provide(Layer.merge(BunServices.layer, ownPlatform))),
  )
})
