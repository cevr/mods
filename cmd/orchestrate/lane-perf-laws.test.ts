// @reads all
// @reads-reason live sim host with scratch SQLite commitment record for Laws 2a, 2b and 4
// Laws 2a, 2b and 4 at the plugin seam (cmd/orchestrate/server.ts):
//   - 2a: lane, status, commitments decide and defer do bounded O(1) store reads and RPC calls for N vs 10N
//         past runs, landed commitments, routed hand-backs, events and internal workspaces.
//   - 2b: concurrent writes from different sessions do not block behind retention index publishing or serialize
//         on one another beyond their own store transaction.
//   - 4:  a purpose over 80 characters or any invalid argument is refused before any rift work, RPC/evidence
//         read or store write.
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, DateTime, Deferred, Duration, Effect, Layer, Option, Ref, Schema } from "effect"
import { it } from "effect-bun-test"
import * as CallLogTest from "@dotfiles/opencode-orchestrate/memory/call-log"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as HostKeepTest from "@dotfiles/opencode-orchestrate/memory/host-keep"
import * as MainLineTest from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as ModelsTest from "@dotfiles/opencode-orchestrate/memory/models"
import * as PoolPaceTest from "@dotfiles/opencode-orchestrate/memory/pool-pace"
import * as RecordFileLive from "@dotfiles/opencode-orchestrate/filestore/record-file"
import * as RetentionIndex from "@dotfiles/opencode-orchestrate/retention-index"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as SessionsTest from "@dotfiles/opencode-orchestrate/memory/sessions"
import * as SkillTest from "@dotfiles/opencode-orchestrate/memory/skill"
import * as StepLogTest from "@dotfiles/opencode-orchestrate/memory/step-log"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import { NOTHING_HELD } from "@dotfiles/opencode-orchestrate/ledger"
import { NO_HOLDS } from "@dotfiles/opencode-orchestrate/idle"
import * as OpenCodeLatches from "@dotfiles/opencode-orchestrate/opencode/latches"
import * as OpenCodeRuns from "@dotfiles/opencode-orchestrate/opencode/runs"
import * as OpenCodeSteer from "@dotfiles/opencode-orchestrate/opencode/steer"
import { printable } from "@dotfiles/opencode-orchestrate/printable"
import { Command, type RecordRefused } from "@dotfiles/opencode-orchestrate/record"
import { FailedOpen } from "@dotfiles/opencode-orchestrate/pace"
import { CodexAdmission, CommitmentRecord, Evidence, EvidenceRefused, HeavyHost, LedgerPlace, type RecordFailed, RootHolds } from "@dotfiles/opencode-orchestrate/service"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { RIFT_RPC, type Created, type Lane, type Listed } from "@dotfiles/opencode-work/rpc"
import { contextFor, isContext } from "../../sim/context.ts"
import { makeHost, type Session } from "../../sim/host.ts"
import { makeRuntime } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"
import { scratch as scratchDir } from "../../tests/scratch.ts"
import { make as makeOrchestrate, noDocuments } from "./server.ts"

const T0 = 1_800_000_000_000
const CHECKOUT = "/scratch/law-repo"

interface SeamCounts {
  riftList: number
  riftCreate: number
  riftInspect: number
  riftDescribe: number
  runsList: number
  questionsCalls: number
  evidenceCalls: number
  sqliteRowsRead: number
  sqliteStatements: number
}

class CountedDatabase extends Database {
  private readonly wrapped = new WeakSet<object>()
  private readonly seam: SeamCounts

  constructor(path: string, seam: SeamCounts) {
    super(path, { create: true })
    this.seam = seam
  }

  override query<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) {
    const stmt = super.query<ReturnType, ParamsType>(sql)
    if (this.wrapped.has(stmt)) return stmt
    this.wrapped.add(stmt)
    const origAll = stmt.all.bind(stmt)
    const origGet = stmt.get.bind(stmt)
    const origRun = stmt.run.bind(stmt)
    const seam = this.seam
    stmt.all = (...args: Parameters<typeof stmt.all>) => {
      seam.sqliteStatements += 1
      const out = origAll(...args)
      seam.sqliteRowsRead += out.length
      return out
    }
    stmt.get = (...args: Parameters<typeof stmt.get>) => {
      seam.sqliteStatements += 1
      const out = origGet(...args)
      if (Option.isSome(Option.fromNullishOr(out))) seam.sqliteRowsRead += 1
      return out
    }
    stmt.run = (...args: Parameters<typeof stmt.run>) => {
      seam.sqliteStatements += 1
      return origRun(...args)
    }
    return stmt
  }
}

const openCountedDb = (file: string, seam: SeamCounts) => {
  const db = new CountedDatabase(file, seam)
  db.run("PRAGMA foreign_keys = ON")
  db.run("PRAGMA journal_mode = WAL")
  for (const stmts of SqliteRecord.MIGRATIONS) for (const sql of stmts) db.run(sql)
  for (const sql of SqliteRecord.INDEXES) db.run(sql)
  db.run(`PRAGMA user_version = ${SqliteRecord.MIGRATIONS.length}`)

  const countEvents = () => {
    const raw = Option.fromNullishOr(db.prepare("SELECT count(*) AS c FROM event").get())
    const decoded = Option.flatMap(raw, Schema.decodeUnknownOption(Schema.Struct({ c: Schema.Number })))
    return Option.getOrElse(Option.map(decoded, (r) => r.c), () => 0)
  }

  return { db, store: SqliteRecord.make(db, Option.none()), eventCount: countEvents }
}

const CreateAsk = Schema.Struct({
  branch: Schema.String,
  name: Schema.optional(Schema.String),
  purpose: Schema.optional(Schema.String),
})
const InspectAsk = Schema.Struct({ path: Schema.String })
const DescribeAsk = Schema.Struct({ path: Schema.String, purpose: Schema.String })

interface BootOptions {
  readonly dbPath: string
  readonly sessionCount: number
  readonly initialLanes?: ReadonlyArray<Lane>
  readonly runs?: ReadonlyArray<{ readonly name: string; readonly units: ReadonlyArray<{ readonly unit: string; readonly state: string }> }>
  readonly beforeSeed?: (store: ReturnType<typeof SqliteRecord.make>, sessions: ReadonlyArray<Session>) => Effect.Effect<void, RecordRefused | RecordFailed>
}

const bootPlugin = (opts: BootOptions) =>
  Effect.gen(function* () {
    const counts: SeamCounts = {
      riftList: 0,
      riftCreate: 0,
      riftInspect: 0,
      riftDescribe: 0,
      runsList: 0,
      questionsCalls: 0,
      evidenceCalls: 0,
      sqliteRowsRead: 0,
      sqliteStatements: 0,
    }
    const resetCounts = () => {
      counts.riftList = 0
      counts.riftCreate = 0
      counts.riftInspect = 0
      counts.riftDescribe = 0
      counts.runsList = 0
      counts.questionsCalls = 0
      counts.evidenceCalls = 0
      counts.sqliteRowsRead = 0
      counts.sqliteStatements = 0
    }

    const opened = yield* Effect.acquireRelease(
      Effect.sync(() => openCountedDb(opts.dbPath, counts)),
      (each) => Effect.sync(() => each.db.close()),
    )

    const rt = makeRuntime({ seed: 1, start: T0, log: () => {}, fired: () => {} })
    const host = makeHost({ seed: 1, start: T0, script: () => World.say("ok") }, rt, T0)
    const sessions: Array<Session> = []
    for (let i = 0; i < opts.sessionCount; i += 1) {
      sessions.push(yield* host.createSession({ directory: CHECKOUT, title: `root-${i}` }))
    }

    if (Option.isSome(Option.fromUndefinedOr(opts.beforeSeed))) {
      yield* opts.beforeSeed!(opened.store, sessions)
    }

    const lanes = new Map<string, Lane>(Option.getOrElse(Option.fromUndefinedOr(opts.initialLanes), () => Arr.empty<Lane>()).map((l) => [l.path, l]))
    let listGate: Option.Option<Deferred.Deferred<boolean>> = Option.none()

    const riftPlugin = Plugin.define({
      id: "test.rift",
      effect: (ctx) =>
        ctx.rpc
          .register(RIFT_RPC, {
          list: () =>
            Effect.gen(function* () {
              counts.riftList += 1
              if (Option.isSome(listGate)) yield* Deferred.await(listGate.value)
              return {
                outcome: "answered",
                text: "",
                source: CHECKOUT,
                workrift: false,
                rifts: [...lanes.values()],
              } satisfies Listed
            }),
          create: (raw) =>
            Effect.gen(function* () {
              counts.riftCreate += 1
              const input = yield* Schema.decodeUnknownEffect(CreateAsk)(raw).pipe(Effect.orDie)
              const fallback = Option.getOrElse(Arr.last(input.branch.split("/")), () => "lane")
              const name = Option.getOrElse(Option.fromUndefinedOr(input.name), () => fallback)
              const path = `/scratch/.work/law-repo/${name}`
              const lane: Lane = {
                path,
                branch: input.branch,
                head: "1234567",
                state: "clean",
                ...Option.match(Option.fromUndefinedOr(input.purpose), { onNone: () => ({}), onSome: (p) => ({ purpose: p }) }),
                madeOn: input.branch,
              }
              lanes.set(path, lane)
              return { outcome: "answered", text: `Created ${path}`, rift: lane } satisfies Created
            }),
          inspect: (raw) =>
            Effect.gen(function* () {
              counts.riftInspect += 1
              const input = yield* Schema.decodeUnknownEffect(InspectAsk)(raw).pipe(Effect.orDie)
              return Option.match(Option.fromUndefinedOr(lanes.get(input.path)), {
                onNone: () => ({ outcome: "failed" as const, message: `no lane ${input.path}` }),
                onSome: (found) => ({ outcome: "answered" as const, text: "", rift: found }),
              })
            }),
          describe: (raw) =>
            Effect.gen(function* () {
              counts.riftDescribe += 1
              const input = yield* Schema.decodeUnknownEffect(DescribeAsk)(raw).pipe(Effect.orDie)
              return Option.match(Option.fromUndefinedOr(lanes.get(input.path)), {
                onNone: () => ({ outcome: "failed" as const, message: `no lane ${input.path}` }),
                onSome: (found) => {
                  const next = { ...found, purpose: input.purpose }
                  lanes.set(input.path, next)
                  return { outcome: "answered" as const, text: "", rift: next }
                },
              })
            }),
          land: () => Effect.succeed({ outcome: "failed", message: "unused" }),
          })
          .pipe(Effect.asVoid, Effect.orDie),
    })

    const questionsPlugin = Plugin.define({
      id: "test.questions",
      effect: (ctx) =>
        ctx.rpc
          .register(QUESTIONS, {
            askFor: () => Effect.succeed({}),
            asked: () => Effect.succeed({}),
            withdrawFor: () => Effect.succeed({}),
            open: () => Effect.succeed({}),
            answer: () => Effect.succeed({}),
            dismiss: () => Effect.succeed({}),
            put: () => Effect.succeed({}),
            reply: () => Effect.succeed({}),
          answered: () =>
            Effect.sync(() => {
              counts.questionsCalls += 1
              return {
                state: "answered" as const,
                question: "May I drop open-u: land unit open-u?",
                answer: "Yes, drop open-u",
                commitment: "open-u",
                closes: true as const,
                at: T0,
              }
            }),
          kept: () =>
            Effect.sync(() => {
              counts.questionsCalls += 1
              return { answered: [] }
            }),
          })
          .pipe(Effect.asVoid, Effect.orDie),
    })

    const memory = MemoryLedgerStore.empty()
    const docs = RunDocsTest.empty()
    const evidence = Layer.succeed(
      Evidence,
      Evidence.of({
        receipt: () =>
          Effect.suspend(() => {
            counts.evidenceCalls += 1
            return Effect.fail(new EvidenceRefused({ reason: printable("no receipt"), field: "referent.path" }))
          }),
        document: () =>
          Effect.suspend(() => {
            counts.evidenceCalls += 1
            return Effect.fail(new EvidenceRefused({ reason: printable("no doc"), field: "doc_path" }))
          }),
      }),
    )

    const plugin = makeOrchestrate(
      (_ctx, _options, start) =>
        Layer.mergeAll(
          CallLogTest.layer([]),
          SessionsTest.layer({}),
          ModelsTest.layer({ providerID: "test", id: "model" }, [], [], {}),
          PoolPaceTest.layer({}),
          Layer.succeed(CodexAdmission, CodexAdmission.of({ admit: () => Effect.succeed(FailedOpen.make({ why: "test" })) })),
          OpenCodeLatches.layer(() => Effect.succeed({ outcome: "refused", reason: "none" }), start),
          StepLogTest.layer({}),
          OpenCodeRuns.layer(() =>
            Effect.sync(() => {
              counts.runsList += 1
              return { agents: [], runs: Option.getOrElse(Option.fromUndefinedOr(opts.runs), () => []), errors: [] }
            }),
          ),
          Layer.succeed(RootHolds, RootHolds.of({ of: () => Effect.succeed(NO_HOLDS), held: () => Effect.succeed(NOTHING_HELD) })),
          OpenCodeSteer.layer(() => Effect.void),
          OpenCodeSteer.remindLayer(() => Effect.void),
          OpenCodeSteer.tellLayer(() => Effect.void),
          SkillTest.skill({ history: [] }),
          FleetTest.layer([]),
          HostKeepTest.layer(),
          MainLineTest.layer(() => Option.some({ branch: "main", line: [{ sha: "1234567".padEnd(40, "0"), subject: "root", merged: [] }] })),
          WorkGitTest.layer(WorkGitTest.world()),
        ),
      () => Layer.succeed(HeavyHost, HeavyHost.of({ cores: Effect.succeed(4), read: () => Effect.succeed({ host: { load: 0, cores: 4 }, working: 0 }) })),
      () => Layer.mergeAll(Layer.succeed(CommitmentRecord, opened.store), evidence, RecordFileLive.layer(Option.some(opts.dbPath))),
      () => Layer.mergeAll(MemoryLedgerStore.layerOn(memory), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "law-repo", host: "test" })), RunDocsTest.layer(docs)),
      noDocuments,
    )

    const riftCtx = contextFor(host, { plugin: riftPlugin, directory: CHECKOUT, options: {} }, 1, riftPlugin.id)
    if (!isContext(riftCtx)) return yield* Effect.die("rift context incomplete")
    host.directories.set(1, CHECKOUT)
    yield* riftPlugin.effect(riftCtx)

    const qCtx = contextFor(host, { plugin: questionsPlugin, directory: CHECKOUT, options: {} }, 2, questionsPlugin.id)
    if (!isContext(qCtx)) return yield* Effect.die("questions context incomplete")
    host.directories.set(2, CHECKOUT)
    yield* questionsPlugin.effect(qCtx)

    const orchCtx = contextFor(host, { plugin, directory: CHECKOUT, options: { now: "2026-11-04T15:00:00Z", indexTrigger: true } }, 3, plugin.id)
    if (!isContext(orchCtx)) return yield* Effect.die("orchestrate context incomplete")
    host.directories.set(3, CHECKOUT)
    yield* plugin.effect(orchCtx)

    // Deterministically settle startup background publish via TRIGGER RPC (no fixed sleep).
    const flushIndex = () => host.callRpc(RetentionIndex.TRIGGER.id, "publish", {}, CHECKOUT).pipe(Effect.asVoid)
    yield* flushIndex()

    let callSeq = 0
    const callTool = (toolName: string, session: Session, rawInput: Schema.JsonObject) =>
      Effect.suspend(() => {
        callSeq += 1
        return host.runTool(session, `msg_${callSeq}`, { id: `call_${callSeq}`, name: toolName, input: rawInput })
      })

    return {
      sessions,
      counts,
      resetCounts,
      callTool,
      flushIndex,
      getRow: (id: string) => Option.match(Option.fromUndefinedOr(opened.store.get), { onNone: () => Effect.succeedNone, onSome: (get) => get(id) }),
      eventCount: opened.eventCount,
      ledgerUnits: () => Ref.getUnsafe(memory).units.size,
      pauseList: () =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<boolean>()
          listGate = Option.some(gate)
          return gate
        }),
      resumeList: (gate: Deferred.Deferred<boolean>) =>
        Effect.gen(function* () {
          listGate = Option.none()
          yield* Deferred.succeed(gate, true)
        }),
    }
  })

describe("Orchestrate performance & validation laws (2a, 2b, 4)", () => {
  it.scopedLive("Law 2b: concurrent writes from different sessions do not block on publishIndex or queue behind one another", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("perf-law-2b-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const env = yield* bootPlugin({
        dbPath: `${dir.path}/record.db`,
        sessionCount: 2,
        beforeSeed: (store, sessions) =>
          Effect.gen(function* () {
            const [sA, sB] = sessions
            if (Option.isNone(Option.fromUndefinedOr(sA)) || Option.isNone(Option.fromUndefinedOr(sB))) return
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "dep-open", startHead: Option.none(), path: Option.none() }), { actor: { id: sA.id, role: "root" }, now: T0 })
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "item-a", startHead: Option.none(), path: Option.none() }), { actor: { id: sA.id, role: "root" }, now: T0 + 1 })
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "item-b", startHead: Option.none(), path: Option.none() }), { actor: { id: sB.id, role: "root" }, now: T0 + 2 })
          }),
      })
      const [sessionA, sessionB] = env.sessions
      if (Option.isNone(Option.fromUndefinedOr(sessionA)) || Option.isNone(Option.fromUndefinedOr(sessionB))) return yield* Effect.die("missing sessions")

      // Block RIFT_RPC.list (which publishIndex calls) behind a closed gate.
      const gate = yield* env.pauseList()

      // Fire overlapping defer calls from two distinct sessions while publishIndex cannot finish.
      const both = yield* Effect.all(
        [
          env.callTool("commitments", sessionA, { action: "defer", id: "item-a", reason_class: "dependency", referent: { kind: "commitment", id: "dep-open" } }),
          env.callTool("commitments", sessionB, { action: "defer", id: "item-b", reason_class: "dependency", referent: { kind: "commitment", id: "dep-open" } }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeoutOption(Duration.millis(800)))

      // Release gate before asserting so clean teardown always succeeds.
      yield* env.resumeList(gate)

      // Both sessions MUST have completed while the publishIndex gate was closed.
      expect(Option.isSome(both)).toBe(true)
      if (Option.isSome(both)) {
        expect(both.value[0].error).toBe(false)
        expect(both.value[1].error).toBe(false)
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("Law 2a: lane, status, defer and decide seam counts stay bounded for N vs 10N past runs, units, events and internal lanes", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("perf-law-2a-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )

      const measure = (pastCount: number) =>
        Effect.gen(function* () {
          const pastLanes: Array<Lane> = Arr.range(1, pastCount).map((i) => ({
            path: `/scratch/.work/law-repo/verify-batch-past-${i}`,
            branch: `verify-batch-past-${i}`,
            head: "1234567",
            state: "clean",
          }))
          const env = yield* bootPlugin({
            dbPath: `${dir.path}/scale-${pastCount}.db`,
            sessionCount: 1,
            initialLanes: pastLanes,
            runs: [{ name: "current", units: [{ unit: "open-u", state: "implement" }] }],
            beforeSeed: (store, sessions) =>
              Effect.gen(function* () {
                const root = Option.getOrThrow(Arr.head(sessions))
                for (let i = 0; i < pastCount; i += 1) {
                  const head = i.toString(16).padStart(40, "a")
                  yield* store.run(
                    Command.cases.lane.make({ run: `past-${i}`, unit: `past-u-${i}`, startHead: Option.some(head), path: Option.some(`/scratch/.work/law-repo/past-u-${i}`) }),
                    { actor: { id: `old-root-${i}`, role: "root" }, now: T0 + i * 100 },
                  )
                  yield* store.run(
                    Command.cases.hand_back.make({ run: `past-${i}`, ownerLane: `past-u-${i}`, role: "implementor", round: Option.some(1), session: `w-${i}`, verdict: "ready", head: Option.some(head), file: Option.none(), claims: [`past-u-${i}`] }),
                    { actor: { id: `w-${i}`, role: "worker" }, now: T0 + i * 100 + 10 },
                  )
                  yield* store.run(
                    Command.cases.route.make({ handBack: i + 1, as: "routed" }),
                    { actor: { id: `old-root-${i}`, role: "root" }, now: T0 + i * 100 + 15 },
                  )
                  yield* store.run(
                    Command.cases.pass.make({ onMain: [head], gone: [], root: Option.none() }),
                    { actor: { id: "orchestrate-pass", role: "plugin" }, now: T0 + i * 100 + 20 },
                  )
                }
                yield* store.run(Command.cases.lane.make({ run: "current", unit: "open-dep", startHead: Option.none(), path: Option.none() }), { actor: { id: root.id, role: "root" }, now: T0 + 900_000 })
              }),
          })
          const root = Option.getOrThrow(Arr.head(env.sessions))

          // 1. lane
          env.resetCounts()
          const laned = yield* env.callTool("orchestrate", root, { action: "lane", unit: "open-u", purpose: "Bounded lane" })
          expect(laned.error).toBe(false)
          const laneCounts = { ...env.counts }
          yield* env.flushIndex()

          // 2. status
          env.resetCounts()
          const st = yield* env.callTool("orchestrate", root, { action: "status" })
          expect(st.error).toBe(false)
          const statusCounts = { ...env.counts }

          // 3. commitments defer
          env.resetCounts()
          const deferred = yield* env.callTool("commitments", root, { action: "defer", id: "open-u", reason_class: "dependency", referent: { kind: "commitment", id: "open-dep" } })
          expect(deferred.error).toBe(false)
          const deferCounts = { ...env.counts }
          yield* env.flushIndex()

          // 4. commitments decide
          env.resetCounts()
          const decided = yield* env.callTool("commitments", root, { action: "decide", id: "open-u", why: "closed on owner answer", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } })
          expect(decided.error).toBe(false)
          const decideCounts = { ...env.counts }
          yield* env.flushIndex()

          // 5. commitments reopen (reasonBefore reads only this commitment's indexed history)
          env.resetCounts()
          const reopened = yield* env.callTool("commitments", root, { action: "reopen", id: "open-u" })
          expect(reopened.error).toBe(false)
          const reopenCounts = { ...env.counts }
          yield* env.flushIndex()
          const afterReopen = yield* env.getRow("open-u")
          expect(Option.flatMap(afterReopen, (row) => row.reason)).toEqual(
            Option.some({ reasonClass: "dependency", referent: "commitment/open-dep" }),
          )

          // 6. commitments assign carrying waits-on without `after` (waitsKept uses targeted record.get)
          const now = yield* DateTime.now
          const seededAfter = yield* env.callTool("commitments", root, {
            action: "assign",
            id: "open-u",
            owner: "open-u",
            after: [{ kind: "commitment-closed", ref: "open-dep" }],
            review_by: DateTime.formatIso(DateTime.add(now, { days: 1 })),
          })
          expect(seededAfter.error).toBe(false)
          yield* env.flushIndex()
          env.resetCounts()
          const reassigned = yield* env.callTool("commitments", root, {
            action: "assign",
            id: "open-u",
            owner: "open-u",
            review_by: DateTime.formatIso(DateTime.add(now, { days: 2 })),
          })
          expect(reassigned.error).toBe(false)
          const assignCarryCounts = { ...env.counts }
          yield* env.flushIndex()
          const afterAssign = yield* env.getRow("open-u")
          expect(Option.map(afterAssign, (row) => row.after.map((w) => `${w.kind}:${w.ref}`))).toEqual(
            Option.some(["commitment-closed:open-dep"]),
          )

          return { laneCounts, statusCounts, deferCounts, decideCounts, reopenCounts, assignCarryCounts }
        })

      const small = yield* measure(10)
      const large = yield* measure(100)

      // status must call RIFT_RPC.list at most once (not 3 times!) and read O(1) SQLite rows.
      expect(large.statusCounts.riftList).toBeLessThanOrEqual(1)
      expect(large.statusCounts.sqliteRowsRead).toBe(small.statusCounts.sqliteRowsRead)
      expect(large.statusCounts.sqliteRowsRead).toBeLessThanOrEqual(40)

      // lane reads O(1) SQLite rows and does not wait on publishIndex.
      expect(large.laneCounts.sqliteRowsRead).toBe(small.laneCounts.sqliteRowsRead)
      expect(large.laneCounts.sqliteRowsRead).toBeLessThanOrEqual(30)

      // defer and decide read O(1) SQLite rows and make 0 rift/runs calls on their caller path.
      expect(large.deferCounts.riftList).toBe(0)
      expect(large.deferCounts.runsList).toBe(0)
      expect(large.deferCounts.sqliteRowsRead).toBe(small.deferCounts.sqliteRowsRead)
      expect(large.deferCounts.sqliteRowsRead).toBeLessThanOrEqual(25)

      expect(large.decideCounts.riftList).toBe(0)
      expect(large.decideCounts.runsList).toBe(0)
      expect(large.decideCounts.sqliteRowsRead).toBe(small.decideCounts.sqliteRowsRead)
      expect(large.decideCounts.sqliteRowsRead).toBeLessThanOrEqual(25)

      expect(large.reopenCounts.riftList).toBe(0)
      expect(large.reopenCounts.runsList).toBe(0)
      expect(large.reopenCounts.sqliteRowsRead).toBe(small.reopenCounts.sqliteRowsRead)
      expect(large.reopenCounts.sqliteRowsRead).toBeLessThanOrEqual(25)

      expect(large.assignCarryCounts.riftList).toBe(0)
      expect(large.assignCarryCounts.runsList).toBe(0)
      expect(large.assignCarryCounts.sqliteRowsRead).toBe(small.assignCarryCounts.sqliteRowsRead)
      expect(large.assignCarryCounts.sqliteRowsRead).toBeLessThanOrEqual(25)
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("Law 4: purpose over 80 chars and any invalid argument is refused before any work, RPC read or store write", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("perf-law-4-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const env = yield* bootPlugin({
        dbPath: `${dir.path}/validate.db`,
        sessionCount: 1,
        beforeSeed: (store, sessions) =>
          Effect.gen(function* () {
            const root = Option.getOrThrow(Arr.head(sessions))
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "dep-1", startHead: Option.none(), path: Option.none() }), { actor: { id: root.id, role: "root" }, now: T0 })
          }),
      })
      const root = Option.getOrThrow(Arr.head(env.sessions))

      const invalidCases: ReadonlyArray<{ readonly label: string; readonly tool: string; readonly input: Schema.JsonObject }> = [
        { label: "purpose > 80 chars", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "x".repeat(81) } },
        { label: "multiline purpose", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "line one\nline two" } },
        { label: "blank purpose", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "   " } },
        { label: "invalid unit name", tool: "orchestrate", input: { action: "lane", unit: "Bad Unit" } },
        { label: "invalid run name", tool: "orchestrate", input: { action: "lane", unit: "billing", run: "bad run!" } },
        { label: "invalid branch syntax", tool: "orchestrate", input: { action: "lane", unit: "billing", branch: "bad branch/billing" } },
        { label: "stray field on lane", tool: "orchestrate", input: { action: "lane", unit: "billing", units: ["billing"] } },
        { label: "invalid verify batch", tool: "orchestrate", input: { action: "verify", batch: "Bad Batch" } },
        { label: "invalid commitment id on defer", tool: "commitments", input: { action: "defer", id: "bad id!", reason_class: "dependency", referent: { kind: "commitment", id: "dep-1" } } },
        { label: "invalid commitment id on decide", tool: "commitments", input: { action: "decide", id: "bad id!", why: "closed on owner answer", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } } },
        { label: "invalid commitment id on reopen", tool: "commitments", input: { action: "reopen", id: "bad id!" } },
        { label: "invalid commitment id on assign", tool: "commitments", input: { action: "assign", id: "bad id!", owner: "dep-1" } },
        { label: "invalid id on follow_up", tool: "follow_up", input: { id: "bad id!", title: "valid", reason_class: "dependency", referent: { kind: "commitment", id: "dep-1" } } },
      ]

      for (const each of invalidCases) {
        env.resetCounts()
        const eventsBefore = env.eventCount()
        const unitsBefore = env.ledgerUnits()
        const res = yield* env.callTool(each.tool, root, each.input)

        expect({ case: each.label, error: res.error }).toEqual({ case: each.label, error: true })
        expect({ case: each.label, riftCreate: env.counts.riftCreate, riftList: env.counts.riftList, riftDescribe: env.counts.riftDescribe }).toEqual({
          case: each.label,
          riftCreate: 0,
          riftList: 0,
          riftDescribe: 0,
        })
        expect({ case: each.label, eventsWritten: env.eventCount() - eventsBefore, ledgerWritten: env.ledgerUnits() - unitsBefore }).toEqual({
          case: each.label,
          eventsWritten: 0,
          ledgerWritten: 0,
        })
        expect({ case: each.label, questionsCalls: env.counts.questionsCalls, evidenceCalls: env.counts.evidenceCalls }).toEqual({
          case: each.label,
          questionsCalls: 0,
          evidenceCalls: 0,
        })
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
