// LV-2 T4b & T4c (cmd/orchestrate): staged bare-terminal receipts under
// `<git-common-dir>/opencode-receipts/<head>-<tree>.json` are verified against
// git `(head, tree)`, embedded once as a `gate.receipt` LogRecord on the next
// `verify` or `land` and removed; two lands never embed twice; a receipt whose
// `head` or `tree` does not match is refused and kept on disk.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Array as Arr, Effect, FileSystem, Layer, Match, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { expect, it } from "effect-bun-test"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import type * as MemoryMainLine from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import { REPOSITORY_RUN } from "@dotfiles/opencode-orchestrate/record"
import { batchFindingsName, requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import * as MemoryDebts from "@dotfiles/opencode-work/memory/debts"
import * as MemoryLanding from "@dotfiles/opencode-work/memory/landing"
import * as MemoryNotices from "@dotfiles/opencode-work/memory/notices"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import * as MemoryWorkbox from "@dotfiles/opencode-work/memory/workbox"
import * as ProcessLanding from "@dotfiles/opencode-work/process/landing"
import { SessionDirectories, SessionUnreadable } from "@dotfiles/opencode-work/service"
import { foldObserved, makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { GateReceiptRecord } from "../../mods/log-view/record.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import { make as makeWork } from "../work/server.ts"
import { batchOpenedIn, ORCHESTRATE, PIN, shaFor } from "./orch-tools-world.ts"

const GIT_ENV = {
  GIT_AUTHOR_NAME: "LV2 Staged Test",
  GIT_AUTHOR_EMAIL: "lv2@example.invalid",
  GIT_COMMITTER_NAME: "LV2 Staged Test",
  GIT_COMMITTER_EMAIL: "lv2@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

const decodeGateReceipt = Schema.decodeUnknownOption(GateReceiptRecord)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const gitRun = Effect.fn("Lv2OrchStaged.gitRun")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const out = yield* spawner.string(
    ChildProcess.make("git", [...args], {
      cwd,
      env: GIT_ENV,
      extendEnv: true,
      forceKillAfter: "5 seconds",
    }),
  )
  return out.trim()
})

const initSourceRepo = Effect.fn("Lv2OrchStaged.initSourceRepo")(function* (
  sourceDir: string,
  branch: string,
  fileContent: string,
) {
  const files = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  yield* files.makeDirectory(sourceDir, { recursive: true })
  yield* gitRun(sourceDir, ["init", "-q", "-b", branch])
  yield* files.writeFileString(paths.join(sourceDir, "root.txt"), fileContent)
  yield* gitRun(sourceDir, ["add", "root.txt"])
  yield* gitRun(sourceDir, ["commit", "-q", "-m", `init ${branch}`])
  const snap = yield* ProcessLanding.receipts("", GIT_ENV).snapshot(sourceDir)
  const commonDir = yield* gitRun(sourceDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  return { head: snap.head, tree: snap.tree, commonDir }
})

const initLaneWorktree = Effect.fn("Lv2OrchStaged.initLaneWorktree")(function* (
  sourceDir: string,
  laneDir: string,
  branch: string,
  fileContent: string,
) {
  const files = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  yield* files.makeDirectory(paths.dirname(laneDir), { recursive: true })
  yield* gitRun(sourceDir, ["worktree", "add", "-q", "-b", branch, laneDir])
  yield* files.writeFileString(paths.join(laneDir, "unit.txt"), fileContent)
  yield* gitRun(laneDir, ["add", "unit.txt"])
  yield* gitRun(laneDir, ["commit", "-q", "-m", `work on ${branch}`])
  const snap = yield* ProcessLanding.receipts("", GIT_ENV).snapshot(laneDir)
  const commonDir = yield* gitRun(laneDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  return { head: snap.head, tree: snap.tree, commonDir }
})

const writeStagedFile = Effect.fn("Lv2OrchStaged.writeStagedFile")(function* (
  commonDir: string,
  fileStem: string,
  unit: string,
  repoPath: string,
  head: string,
  tree: string,
) {
  const files = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const dir = paths.join(commonDir, "opencode-receipts")
  yield* files.makeDirectory(dir, { recursive: true })
  const target = paths.join(dir, `${fileStem}.json`)
  const payload = encodeJson({
    v: 1,
    t: "gate.receipt",
    repo: repoPath,
    unit,
    head,
    tree,
    kind: "round",
    passed: true,
    commands: [{ command: "bun test unit", exit: 0, ms: 35 }],
    checks: [{ command: "bun test unit", code: 0, seconds: 0, durationMs: 35 }],
    at: PIN,
  })
  yield* files.writeFileString(target, `${payload}\n`)
  return target
})

interface ReadyUnitSpec {
  readonly unit: string
  readonly laneDir: string
  readonly head: string
}

const bootRealGitSource = Effect.fn("Lv2OrchStaged.bootRealGitSource")(function* (
  sourceDir: string,
  specs: ReadonlyArray<ReadyUnitSpec>,
) {
  const collector = makeLogCollector()
  const ledger = MemoryLedgerStore.empty()
  const docs = RunDocsTest.empty()
  const workGit = WorkGitTest.world()
  const baseSha = shaFor("main-root")
  const mergedLine: Array<MemoryMainLine.Entry> = [{ sha: baseSha, subject: "root", merged: [] }]

  const rifts = MemoryRifts.world(
    [sourceDir],
    specs.map((u) => ({ ...MemoryRifts.clean(u.laneDir, `feat/${u.unit}`), head: u.head })),
  )
  rifts.commitOf = (at) =>
    Option.some(
      Match.value(at === "origin/HEAD").pipe(
        Match.when(true, () => Option.getOrElse(Option.map(Arr.last(mergedLine), (e) => e.sha), () => baseSha)),
        Match.orElse(() => at),
      ),
    )

  const landing = MemoryLanding.world({
    [sourceDir]: MemoryLanding.config("main", "bun run gate", "bun run accept"),
  })
  landing.headOf = () => {
    const nextSha = shaFor(`pushed-${mergedLine.length}`)
    mergedLine.push({ sha: nextSha, subject: "Merge unit", merged: specs.map((u) => u.head) })
    return nextSha
  }

  const world = World.make({ seed: 1, start: Date.parse(PIN), script: () => World.say("ok") })
  const directories = Layer.succeed(
    SessionDirectories,
    SessionDirectories.of({
      directoryOf: (sessionID) =>
        Option.match(Option.fromUndefinedOr(world.sessions.get(sessionID)), {
          onNone: () => Effect.fail(new SessionUnreadable({ sessionID, message: `no session ${sessionID}` })),
          onSome: (s) => Effect.succeed(s.directory),
        }),
    }),
  )
  const workPlugin = makeWork(() =>
    Layer.mergeAll(
      MemoryRifts.layer(rifts),
      directories,
      MemoryLanding.layer(landing),
      MemoryNotices.layer([]),
      MemoryWorkbox.layer(false),
      MemoryDebts.layer(MemoryDebts.world()),
    ),
  )

  const orchPlugin = Plugins.orchestrate({
    ledger,
    docs,
    workGit,
    mainLine: (checkout) => Option.liftPredicate({ branch: "main", line: [...mergedLine] }, () => checkout === sourceDir),
    mergeCandidate: (verifyCheckout, base, batchUnits) =>
      Effect.sync(() => {
        const candidateHead = shaFor(`cand-${base}-${batchUnits.map((b) => b.unit).join(",")}`)
        MemoryRifts.change(rifts, verifyCheckout, (ws) => ({ ...ws, head: candidateHead }))
        return candidateHead
      }),
    advance: (lane, _from, head) =>
      Effect.sync(() => {
        MemoryRifts.change(rifts, lane, (ws) => ({ ...ws, head }))
        return true
      }),
  })

  const runLedger = Plugins.runLedger(
    sourceDir,
    { [REPOSITORY_RUN]: specs.map((u): readonly [string, string, number] => [u.unit, "verify", 1]) },
    PIN,
  )

  yield* world.load(orchPlugin, { directory: sourceDir, options: { now: PIN } })
  yield* world.load(workPlugin, { directory: sourceDir, options: { workrift: false } })
  yield* world.load(Plugins.status(runLedger), { directory: sourceDir })
  yield* world.load(collector.plugin, { directory: sourceDir })

  const atMs = Date.parse(PIN)
  for (const u of specs) {
    RunDocsTest.seed(docs, { run: REPOSITORY_RUN, unit: Option.some(u.unit), name: requestName(1) }, `Head: ${u.head}\n`, atMs)
  }

  const acceptBatch = (batchId: string, batchUnits: ReadonlyArray<string>, offsetMs: number) => {
    const rows = batchUnits.map((u) => `| ${u} | r1 | accepted |`).join("\n")
    const body = `verifier ${batchId} r1: accepted ${batchFindingsName(batchId)}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n${rows}\n`
    RunDocsTest.seed(docs, { run: REPOSITORY_RUN, unit: Option.none(), name: batchFindingsName(batchId) }, body, atMs + offsetMs)
    const entry = Option.fromUndefinedOr(docs.batches.get(batchId))
    if (Option.isSome(entry)) {
      docs.batches.set(batchId, {
        ...entry.value,
        verdict: Option.some("accepted"),
        findings: Option.some(body),
        at: atMs + offsetMs,
      })
    }
  }

  const markLandedInRunLedger = (unitId: string) => {
    const idx = runLedger.units.findIndex((u) => u.id === unitId)
    const found = Option.fromUndefinedOr(runLedger.units[idx])
    if (idx >= 0 && Option.isSome(found)) {
      runLedger.units[idx] = { ...found.value, status: "landed" }
    }
  }

  return { world, collector, acceptBatch, markLandedInRunLedger }
})

describe("LV-2 T4 staged receipt ingest on verify and land", () => {
  it.scopedLive(
    "T4b: next verify or land embeds a matching staged receipt as one gate.receipt record, removes the file, and two lands do not embed it twice",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const temp = yield* files.makeTempDirectoryScoped({ prefix: "lv2-t4b-" })
        const sourceDir = paths.join(temp, "app")
        const laneU1 = MemoryRifts.pathOf(sourceDir, "u1")
        const laneU2 = MemoryRifts.pathOf(sourceDir, "u2")

        const snapSource = yield* initSourceRepo(sourceDir, "main", "root\n")
        const snapU1 = yield* initLaneWorktree(sourceDir, laneU1, "feat/u1", "u1 work\n")
        const snapU2 = yield* initLaneWorktree(sourceDir, laneU2, "feat/u2", "u2 work\n")
        expect(snapU1.commonDir).toBe(snapSource.commonDir)
        expect(snapU2.commonDir).toBe(snapSource.commonDir)
        const stagedU1 = yield* writeStagedFile(snapU1.commonDir, `${snapU1.head}-${snapU1.tree}`, "u1", laneU1, snapU1.head, snapU1.tree)
        expect(yield* files.exists(stagedU1)).toBe(true)

        const env = yield* bootRealGitSource(sourceDir, [
          { unit: "u1", laneDir: laneU1, head: snapU1.head },
          { unit: "u2", laneDir: laneU2, head: snapU2.head },
        ])
        const root = yield* env.world.session(sourceDir, { title: "T4b root" })

        const v1 = yield* env.world.tool(root, ORCHESTRATE, { action: "verify", units: ["u1"] })
        expect(v1.error).toBe(false)
        const batch1 = batchOpenedIn(v1.output)
        expect(Option.isSome(batch1)).toBe(true)
        if (Option.isSome(batch1)) env.acceptBatch(batch1.value.id, ["u1"], 1_000)

        const land1 = yield* env.world.tool(root, ORCHESTRATE, { action: "land", units: ["u1"] })
        expect(land1.error).toBe(false)
        env.markLandedInRunLedger("u1")

        // Second land (for u2, which has no staged receipt) must NOT re-embed u1's receipt.
        const v2 = yield* env.world.tool(root, ORCHESTRATE, { action: "verify", units: ["u2"] })
        expect(v2.error).toBe(false)
        const batch2 = batchOpenedIn(v2.output)
        expect(Option.isSome(batch2)).toBe(true)
        if (Option.isSome(batch2)) env.acceptBatch(batch2.value.id, ["u2"], 2_000)

        const land2 = yield* env.world.tool(root, ORCHESTRATE, { action: "land", units: ["u2"] })
        expect(land2.error).toBe(false)

        const receipts = env.collector
          .explicitRecordsIn(env.world)
          .flatMap((rec) => Option.toArray(decodeGateReceipt(rec)))
        expect(receipts).toHaveLength(1)
        expect(receipts[0]).toMatchObject({
          v: 1,
          t: "gate.receipt",
          head: snapU1.head,
          tree: snapU1.tree,
          passed: true,
        })
        expect(yield* files.exists(stagedU1)).toBe(false)
        expect(foldObserved(env.collector.recordsIn(env.world)).receipts).toHaveLength(1)
      }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive(
    "T4c: a staged receipt whose head or tree does not match git is refused and kept on disk while a matching receipt embeds",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const temp = yield* files.makeTempDirectoryScoped({ prefix: "lv2-t4c-" })
        const sourceDir = paths.join(temp, "app")
        const laneMismatch = MemoryRifts.pathOf(sourceDir, "u-mismatch")
        const laneValid = MemoryRifts.pathOf(sourceDir, "u-valid")

        const snapSource = yield* initSourceRepo(sourceDir, "main", "root\n")
        const snapBad = yield* initLaneWorktree(sourceDir, laneMismatch, "feat/u-mismatch", "v1\n")
        const snapGood = yield* initLaneWorktree(sourceDir, laneValid, "feat/u-valid", "valid\n")
        expect(snapBad.commonDir).toBe(snapSource.commonDir)
        expect(snapGood.commonDir).toBe(snapSource.commonDir)

        const wrongHead = shaFor("stale-head")
        const wrongTree = shaFor("dirty-tree")
        const badHeadFile = yield* writeStagedFile(snapBad.commonDir, `${wrongHead}-${snapBad.tree}`, "u-mismatch", laneMismatch, wrongHead, snapBad.tree)
        const badTreeFile = yield* writeStagedFile(snapBad.commonDir, `${snapBad.head}-${wrongTree}`, "u-mismatch", laneMismatch, snapBad.head, wrongTree)
        const tamperedFile = yield* writeStagedFile(snapBad.commonDir, `${snapBad.head}-${snapBad.tree}`, "u-mismatch", laneMismatch, snapBad.head, wrongTree)
        const goodFile = yield* writeStagedFile(snapGood.commonDir, `${snapGood.head}-${snapGood.tree}`, "u-valid", laneValid, snapGood.head, snapGood.tree)

        const env = yield* bootRealGitSource(sourceDir, [
          { unit: "u-mismatch", laneDir: laneMismatch, head: snapBad.head },
          { unit: "u-valid", laneDir: laneValid, head: snapGood.head },
        ])
        const root = yield* env.world.session(sourceDir, { title: "T4c root" })

        const v = yield* env.world.tool(root, ORCHESTRATE, { action: "verify", units: ["u-mismatch", "u-valid"] })
        expect(v.error).toBe(false)
        const batch = batchOpenedIn(v.output)
        expect(Option.isSome(batch)).toBe(true)
        if (Option.isSome(batch)) env.acceptBatch(batch.value.id, ["u-mismatch", "u-valid"], 1_000)

        const landed = yield* env.world.tool(root, ORCHESTRATE, { action: "land", units: ["u-mismatch", "u-valid"] })
        expect(landed.error).toBe(false)

        expect(yield* files.exists(badHeadFile)).toBe(true)
        expect(yield* files.exists(badTreeFile)).toBe(true)
        expect(yield* files.exists(tamperedFile)).toBe(true)
        expect(yield* files.exists(goodFile)).toBe(false)

        const receipts = env.collector
          .explicitRecordsIn(env.world)
          .flatMap((rec) => Option.toArray(decodeGateReceipt(rec)))
        expect(receipts.map((r) => r.head)).toEqual([snapGood.head])
      }).pipe(Effect.provide(BunServices.layer)),
  )
})
