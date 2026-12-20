// @reads all
// @reads-reason live stand-in host with scratch SQLite commitment record for Laws 2a, 2b and 4
// Laws 2a, 2b and 4 at the plugin seam (cmd/orchestrate/server.ts):
//   - 2a: lane, status, commitments decide and defer do bounded O(1) store reads and RPC calls for N vs 10N
//         past runs, landed commitments, routed hand-backs, events and internal workspaces.
//   - 2b: concurrent writes from different sessions do not block behind retention index publishing or serialize
//         on one another beyond their own store transaction.
//   - 4:  a purpose over 80 characters or any invalid argument is refused before any rift work, RPC/evidence
//         read or store write.
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Deferred, Duration, Effect, Layer, Option, Ref, Schema, Stream } from "effect"
import { it } from "effect-bun-test"
import * as CallLogTest from "@dotfiles/opencode-orchestrate/memory/call-log"
import * as CodexAdmissionTest from "@dotfiles/opencode-orchestrate/memory/codex-admission"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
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
import { Command } from "@dotfiles/opencode-orchestrate/record"
import { CommitmentRecord, Evidence, EvidenceRefused, LedgerPlace, RootHolds } from "@dotfiles/opencode-orchestrate/service"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { RIFT_RPC, type Created, type Lane, type Listed } from "@dotfiles/opencode-work/rpc"
import { scratch as scratchDir } from "../../tests/scratch.ts"
import Orchestrate, { make as makeOrchestrate, noDocuments } from "./server.ts"

type Host = Parameters<(typeof Orchestrate)["effect"]>[0]

const T0 = 1_800_000_000_000
const CHECKOUT = "/scratch/law-repo"

interface AddedTool {
  readonly name: string
  readonly input: Schema.Codec<unknown, unknown>
  readonly execute: (input: unknown, context: { readonly sessionID: string; readonly messageID: string; readonly id: string }) => Effect.Effect<{ readonly content: ReadonlyArray<{ readonly text?: string }> }, { readonly message?: string }>
}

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

/** Opens a counted scratch SQLite commitment record DB. */
const openCountedDb = (file: string, counts: SeamCounts) => {
  const db = new Database(file, { create: true })
  db.run("PRAGMA foreign_keys = ON")
  db.run("PRAGMA journal_mode = WAL")
  for (const stmts of SqliteRecord.MIGRATIONS) for (const sql of stmts) db.run(sql)
  db.run(`PRAGMA user_version = ${SqliteRecord.MIGRATIONS.length}`)

  const rawQuery = db.query.bind(db)
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string) => {
          const stmt = rawQuery(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === "all") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.sqliteStatements += 1
                  const out = (sTarget.all as (...a: ReadonlyArray<unknown>) => Array<unknown>)(...args)
                  counts.sqliteRowsRead += out.length
                  return out
                }
              }
              if (sProp === "get") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.sqliteStatements += 1
                  const out = (sTarget.get as (...a: ReadonlyArray<unknown>) => unknown)(...args)
                  counts.sqliteRowsRead += out === null || out === undefined ? 0 : 1
                  return out
                }
              }
              if (sProp === "run") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.sqliteStatements += 1
                  return (sTarget.run as (...a: ReadonlyArray<unknown>) => unknown)(...args)
                }
              }
              return Reflect.get(sTarget, sProp, sReceiver)
            },
          })
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return {
    db,
    store: SqliteRecord.make(wrapped, Option.none()),
    eventCount: () => Number((rawQuery("SELECT count(*) AS c FROM event").get() as { c: number }).c),
  }
}

/** Boots the real orchestrate plugin on a stand-in host with counted SQLite, RIFT_RPC, Runs, Questions and Evidence. */
const bootPlugin = (opts: {
  readonly dbPath: string
  readonly sessions: ReadonlyArray<string>
  readonly initialLanes?: ReadonlyArray<Lane>
  readonly runs?: ReadonlyArray<{ readonly name: string; readonly units: ReadonlyArray<{ readonly unit: string; readonly state: string }> }>
  readonly beforeSeed?: (store: CommitmentRecord["Service"]) => Effect.Effect<void, unknown>
}) =>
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
    if (opts.beforeSeed) yield* opts.beforeSeed(opened.store)

    const lanes = new Map<string, Lane>((opts.initialLanes ?? []).map((l) => [l.path, l]))
    let listGate: Option.Option<Deferred.Deferred<void>> = Option.none()
    const storage = new Map<string, unknown>()
    const addedTools = new Map<string, AddedTool>()

    const riftHandlers = {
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
      create: (raw: unknown) =>
        Effect.sync((): Created => {
          counts.riftCreate += 1
          const input = raw as { readonly branch: string; readonly name?: string; readonly purpose?: string }
          const name = input.name ?? input.branch.split("/").at(-1) ?? "lane"
          const path = `/scratch/.work/law-repo/${name}`
          const lane: Lane = {
            path,
            branch: input.branch,
            head: "1234567",
            state: "clean",
            ...(input.purpose ? { purpose: input.purpose } : {}),
            madeOn: input.branch,
          }
          lanes.set(path, lane)
          return { outcome: "answered", text: `Created ${path}`, rift: lane }
        }),
      inspect: (raw: unknown) =>
        Effect.sync(() => {
          counts.riftInspect += 1
          const input = raw as { readonly path: string }
          const found = lanes.get(input.path)
          if (!found) return { outcome: "failed", message: `no lane ${input.path}` }
          return { outcome: "answered", text: "", rift: found }
        }),
      describe: (raw: unknown) =>
        Effect.sync(() => {
          counts.riftDescribe += 1
          const input = raw as { readonly path: string; readonly purpose: string }
          const found = lanes.get(input.path)
          if (!found) return { outcome: "failed", message: `no lane ${input.path}` }
          const next = { ...found, purpose: input.purpose }
          lanes.set(input.path, next)
          return { outcome: "answered", text: "", rift: next }
        }),
      land: () => Effect.succeed({ outcome: "failed", message: "unused" }),
    }

    const questionsHandlers = {
      answered: () =>
        Effect.sync(() => {
          counts.questionsCalls += 1
          return {
            state: "answered" as const,
            question: "May I drop open-u: land unit open-u?",
            answer: "Yes, drop open-u",
            at: T0,
          }
        }),
      kept: () =>
        Effect.sync(() => {
          counts.questionsCalls += 1
          return { answered: [] }
        }),
    }

    const host = {
      options: { now: "2026-11-04T15:00:00Z", indexTrigger: true },
      location: { directory: CHECKOUT },
      agent: { transform: () => Effect.succeed({ dispose: Effect.void }), reload: () => Effect.void },
      shell: { hook: () => Effect.succeed({ dispose: Effect.void }) },
      session: {
        hook: () => Effect.succeed({ dispose: Effect.void }),
        get: ({ sessionID }: { readonly sessionID: string }) => Effect.succeed({ id: sessionID, location: { directory: CHECKOUT }, time: {} }),
        list: () => Effect.succeed({ data: opts.sessions.map((id) => ({ id })), cursor: {} }),
        context: () => Effect.succeed([]),
        synthetic: () => Effect.void,
        update: () => Effect.void,
      },
      event: { subscribe: () => Stream.empty },
      storage: {
        get: (key: string) => Effect.sync(() => Option.fromUndefinedOr(storage.get(key))),
        set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)),
        scan: () =>
          Effect.sync(() => ({
            entries: [...storage.entries()].map(([key, value]) => ({ key, value })),
          })),
      },
      tool: {
        hook: () => Effect.succeed({ dispose: Effect.void }),
        transform: (cb: (editor: unknown) => void) =>
          Effect.sync(() => {
            cb({
              add: (def: AddedTool) => void addedTools.set(def.name, def),
              update: () => {},
              remove: () => {},
            })
            return { dispose: Effect.void }
          }),
      },
      rpc: Object.assign(
        (def: { readonly id: string }) => {
          if (def.id === RIFT_RPC.id) return riftHandlers
          if (def.id === QUESTIONS.id) return questionsHandlers
          return new Proxy({}, { get: () => () => Effect.fail({ message: "unavailable" }) })
        },
        { register: () => Effect.succeed({ dispose: Effect.void, events: { emit: () => Effect.void } }) },
      ),
    } as unknown as Host

    const memory = MemoryLedgerStore.empty()
    const docs = RunDocsTest.empty()
    const evidence = Layer.succeed(
      Evidence,
      Evidence.of({
        receipt: () =>
          Effect.suspend(() => {
            counts.evidenceCalls += 1
            return Effect.fail(new EvidenceRefused({ reason: "no receipt" as never }))
          }),
        document: () =>
          Effect.suspend(() => {
            counts.evidenceCalls += 1
            return Effect.fail(new EvidenceRefused({ reason: "no doc" as never }))
          }),
      }),
    )

    const plugin = makeOrchestrate(
      (_ctx, _options, start) =>
        Layer.mergeAll(
          CallLogTest.layer([]),
          SessionsTest.layer({}),
          ModelsTest.layer(undefined, [], [], {}),
          PoolPaceTest.layer({}),
          CodexAdmissionTest.layer(() => undefined),
          OpenCodeLatches.layer(() => Effect.succeed({ outcome: "refused", reason: "none" }), start),
          StepLogTest.layer({}),
          OpenCodeRuns.layer(() =>
            Effect.sync(() => {
              counts.runsList += 1
              return { agents: [], runs: opts.runs ?? [], errors: [] }
            }),
          ),
          Layer.succeed(RootHolds, { of: () => Effect.succeed(NO_HOLDS), held: () => Effect.succeed(NOTHING_HELD) }),
          OpenCodeSteer.layer(() => Effect.void),
          OpenCodeSteer.remindLayer(() => Effect.void),
          OpenCodeSteer.tellLayer(() => Effect.void),
          SkillTest.skill({ history: [] }),
          FleetTest.layer([]),
          MainLineTest.layer(() => Option.some({ branch: "main", line: ["1234567".padEnd(40, "0")] })),
          WorkGitTest.layer(WorkGitTest.world()),
        ),
      undefined,
      () => Layer.mergeAll(Layer.succeed(CommitmentRecord, opened.store), evidence, RecordFileLive.layer(Option.some(opts.dbPath))),
      () => Layer.mergeAll(MemoryLedgerStore.layerOn(memory), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "law-repo", host: "test" })), RunDocsTest.layer(docs)),
      noDocuments,
    )

    yield* plugin.effect(host)
    // Allow startup background publish to settle before armed assertions.
    yield* Effect.sleep("50 millis")

    let callSeq = 0
    const callTool = (toolName: string, sessionID: string, rawInput: Record<string, unknown>) =>
      Effect.gen(function* () {
        const tool = addedTools.get(toolName)
        if (!tool) return yield* Effect.die(`tool ${toolName} not registered`)
        callSeq += 1
        const decoded = yield* Schema.decodeUnknownEffect(tool.input)(rawInput)
        return yield* tool.execute(decoded, { sessionID, messageID: `msg_${callSeq}`, id: `call_${callSeq}` }).pipe(
          Effect.map((res) => ({ error: false, output: res.content.map((c) => c.text ?? "").join("") })),
          Effect.catch((err) => Effect.succeed({ error: true, output: String(err?.message ?? err) })),
        )
      })

    return {
      counts,
      resetCounts,
      callTool,
      eventCount: opened.eventCount,
      ledgerUnits: () => Ref.getUnsafe(memory).units.size,
      pauseList: () =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>()
          listGate = Option.some(gate)
          return gate
        }),
      resumeList: (gate: Deferred.Deferred<void>) =>
        Effect.gen(function* () {
          listGate = Option.none()
          yield* Deferred.succeed(gate, undefined)
        }),
      indexEntry: () =>
        Option.flatMap(Option.fromUndefinedOr(storage.get(RetentionIndex.keyOf(CHECKOUT))), Schema.decodeUnknownOption(RetentionIndex.Entry)),
    }
  })

describe("Orchestrate performance & validation laws (2a, 2b, 4)", () => {
  it.scopedLive("Law 2b: concurrent writes from different sessions do not block on publishIndex or queue behind one another", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("perf-law-2b-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const sessionA = "ses_rootA0000001"
      const sessionB = "ses_rootB0000002"
      const env = yield* bootPlugin({
        dbPath: `${dir.path}/record.db`,
        sessions: [sessionA, sessionB],
        beforeSeed: (store) =>
          Effect.gen(function* () {
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "dep-open", startHead: Option.none(), path: Option.none() }), { actor: { id: sessionA, role: "root" }, now: T0 })
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "item-a", startHead: Option.none(), path: Option.none() }), { actor: { id: sessionA, role: "root" }, now: T0 + 1 })
            yield* store.run(Command.cases.lane.make({ run: "r1", unit: "item-b", startHead: Option.none(), path: Option.none() }), { actor: { id: sessionB, role: "root" }, now: T0 + 2 })
          }),
      })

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
      const root = "ses_rootScale001"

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
            sessions: [root],
            initialLanes: pastLanes,
            runs: [{ name: "current", units: [{ unit: "open-u", state: "implement" }] }],
            beforeSeed: (store) =>
              Effect.gen(function* () {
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
                    Command.cases.pass.make({ onMain: [head], gone: [], root: Option.none() }),
                    { actor: { id: "orchestrate-pass", role: "plugin" }, now: T0 + i * 100 + 20 },
                  )
                }
                yield* store.run(Command.cases.lane.make({ run: "current", unit: "open-dep", startHead: Option.none(), path: Option.none() }), { actor: { id: root, role: "root" }, now: T0 + 900_000 })
              }),
          })

          // 1. lane
          env.resetCounts()
          const laned = yield* env.callTool("orchestrate", root, { action: "lane", unit: "open-u", purpose: "Bounded lane" })
          expect(laned.error).toBe(false)
          const laneCounts = { ...env.counts }

          // Let background publish settle so its reads are not attributed to the next call.
          yield* Effect.sleep("50 millis")

          // 2. status
          env.resetCounts()
          const st = yield* env.callTool("orchestrate", root, { action: "status" })
          expect(st.error).toBe(false)
          const statusCounts = { ...env.counts }

          yield* Effect.sleep("50 millis")

          // 3. commitments defer
          env.resetCounts()
          const deferred = yield* env.callTool("commitments", root, { action: "defer", id: "open-u", reason_class: "dependency", referent: { kind: "commitment", id: "open-dep" } })
          expect(deferred.error).toBe(false)
          const deferCounts = { ...env.counts }

          yield* Effect.sleep("50 millis")

          // 4. commitments decide
          env.resetCounts()
          const decided = yield* env.callTool("commitments", root, { action: "decide", id: "open-u", why: "closed", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } })
          expect(decided.error).toBe(false)
          const decideCounts = { ...env.counts }

          return { laneCounts, statusCounts, deferCounts, decideCounts }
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
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("Law 4: purpose over 80 chars and any invalid argument is refused before any work, RPC read or store write", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("perf-law-4-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const root = "ses_rootValidate1"
      const env = yield* bootPlugin({
        dbPath: `${dir.path}/validate.db`,
        sessions: [root],
        beforeSeed: (store) =>
          store.run(Command.cases.lane.make({ run: "r1", unit: "dep-1", startHead: Option.none(), path: Option.none() }), { actor: { id: root, role: "root" }, now: T0 }),
      })

      const invalidCases: ReadonlyArray<{ readonly label: string; readonly tool: string; readonly input: Record<string, unknown> }> = [
        { label: "purpose > 80 chars", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "x".repeat(81) } },
        { label: "multiline purpose", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "line one\nline two" } },
        { label: "blank purpose", tool: "orchestrate", input: { action: "lane", unit: "billing", purpose: "   " } },
        { label: "invalid unit name", tool: "orchestrate", input: { action: "lane", unit: "Bad Unit" } },
        { label: "invalid run name", tool: "orchestrate", input: { action: "lane", unit: "billing", run: "bad run!" } },
        { label: "invalid branch syntax", tool: "orchestrate", input: { action: "lane", unit: "billing", branch: "bad branch/billing" } },
        { label: "stray field on lane", tool: "orchestrate", input: { action: "lane", unit: "billing", units: ["billing"] } },
        { label: "invalid verify batch", tool: "orchestrate", input: { action: "verify", batch: "Bad Batch" } },
        { label: "invalid commitment id on defer", tool: "commitments", input: { action: "defer", id: "bad id!", reason_class: "dependency", referent: { kind: "commitment", id: "dep-1" } } },
        { label: "invalid commitment id on decide", tool: "commitments", input: { action: "decide", id: "bad id!", why: "ok", reason_class: "guarantee", referent: { kind: "owner-question", id: "q1" } } },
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
