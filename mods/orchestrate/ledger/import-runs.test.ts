// The old run folders imported into the host's ledger, once, and untouched on disk:
// - 3 runs x 4 units (plan.md, spec.md, log.md ending open / merged <sha> / dropped, round-1..2 request+findings,
//   verify-1/batch-1.md + findings with a verdict);
// - units in = unit rows out by end state (open / landed via unit-landed-observed / closed with kind dropped and the log's reason);
// - files in = documents out under run-docs.ts's names (plan, spec, request-N, findings-N), each read back byte-equal
//   through D-1's RunDocs reader; a verify batch with a verdict = a verification row RunDocs reads, its brief and
//   findings its documents; log.md and state.md counted and listed as not imported;
// - each move a log.md shows is one plan, written with the plugin's own ids (a re-entry implement r2 -> stuck ->
//   implement r2 is its own plan), so one plugin move after the import makes the history the import's plans plus one;
// - a second run adds no row to events;
// - a run against a binary that is missing fails and the tree's sha256 listing is unchanged;
// - a landed or dropped unit is never imported open (the installed dock reads every unit of the repo via unitsSql).
import { describe, expect, test } from "bun:test"
import { CryptoHasher, env, file, spawnSync } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, Order, Path, Schema } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, ledgerKnowsProjects, ledgerProject, ledgerQuery, ledgerStoreIn, ledgerUnits, projectRemote } from "../../../tests/ledger.ts"
import { LedgerCalls, LedgerRefused } from "../ledger-calls.ts"
import { ALREADY, callOf, numberAt, plansSql, planStepsOf, type Refusal, textAt } from "../ledger-store.ts"
import * as RunDocsLedger from "./run-docs.ts"
import { batchFindingsName } from "../run-docs.ts"
import { moveWrites } from "../unit-moves.ts"
import * as ProcessLedgerStore from "../process/ledger-store.ts"
import { LedgerPlace, LedgerUnavailable, RunDocs } from "../service.ts"
import { importRuns, importRunsWith, NEEDED_TOOLS } from "./import-runs.ts"

const BIN = Option.getOrElse(
  Option.fromUndefinedOr(env.ORCHESTRATE_BIN),
  () => `${Option.getOrElse(Option.fromUndefinedOr(env.HOME), () => "/nonexistent/loop-probe-x")}/.local/bin/orchestrate`,
)
const real = file(BIN).size > 0 && ledgerKnowsProjects(BIN)
const MISSING = "/nonexistent/loop-probe-x/orchestrate"
const REPO = "run-import-law"
/** The verification id (and brief document name) the import gives each run's verify-1/batch-1.md. */
const BATCH = "verify-1/batch-1"
const decodeDocGet = Schema.decodeUnknownOption(Schema.Struct({ body: Schema.String }))

interface GeneratedFile {
  readonly relative: string
  readonly content: string
}

interface GeneratedUnit {
  readonly run: string
  readonly unit: string
  readonly expectedStatus: "open" | "landed" | "dropped"
  readonly expectedPhase?: string
  readonly expectedRound?: number
  readonly expectedHead?: string
  readonly expectedCommit?: string
  readonly expectedReason?: string
  readonly expectedPlans: number
}

interface GeneratedTree {
  readonly runsDir: string
  readonly files: ReadonlyArray<GeneratedFile>
  readonly units: ReadonlyArray<GeneratedUnit>
}

/** Generates 3 runs x 4 units with plan.md, spec.md, log.md, round-1..2 request+findings, verify-1/batch-1.md + findings. */
const generateRunTree = Effect.fn("ImportRunsTest.generateRunTree")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runsDir = path.join(baseDir, "tmp", "orchestrate")
  const files: Array<GeneratedFile> = []
  const units: Array<GeneratedUnit> = []

  const put = Effect.fn("ImportRunsTest.put")(function* (relative: string, content: string) {
    const full = path.join(runsDir, relative)
    yield* fs.makeDirectory(path.dirname(full), { recursive: true })
    yield* fs.writeFileString(full, content)
    files.push({ relative, content })
  })

  const runNames = ["run-alpha", "run-beta", "run-gamma"]
  for (let r = 0; r < runNames.length; r++) {
    const run = runNames[r]!
    const sha1 = `${String(r + 1)}a1b2c3d4e5f60718293a4b5c6d7e8f901234567`
    const sha2 = `${String(r + 1)}b2c3d4e5f60718293a4b5c6d7e8f9012345678`
    const mergeSha = `${String(r + 1)}c3d4e5f60718293a4b5c6d7e8f90123456789`

    yield* put(`${run}/state.md`, `# State of ${run}\n\nnext: land u-landed\n`)
    yield* put(`${run}/plan.md`, `# Goal: Run ${run}\n\n1. Unit one\n2. Unit two\n3. Unit three\n4. Unit four\n`)

    const specs: ReadonlyArray<GeneratedUnit & { readonly log: string }> = [
      {
        run,
        unit: "u-open-impl",
        expectedStatus: "open",
        expectedPhase: "implement",
        expectedRound: 2,
        expectedPlans: 5,
        log: [
          "2026-11-04T15:00Z new → implement r1 spec.md",
          "2026-11-04T15:10Z implement → ready r1 round-1-request.md",
          "2026-11-04T15:20Z verify → implement r2 round-1-findings.md",
          "2026-11-04T15:25Z implement → stuck r2 waiting on a flaky test",
          "2026-11-04T15:28Z stuck → implement r2 the test is fixed",
        ].join("\n") + "\n",
      },
      {
        run,
        unit: "u-open-verify",
        expectedStatus: "open",
        expectedPhase: "verify",
        expectedRound: 2,
        expectedPlans: 4,
        log: [
          "2026-11-04T15:00Z new → implement r1 spec.md",
          "2026-11-04T15:10Z implement → ready r1 round-1-request.md",
          "2026-11-04T15:20Z verify → implement r2 round-1-findings.md",
          "2026-11-04T15:30Z implement → verify r2 round-2-request.md ready",
        ].join("\n") + "\n",
      },
      {
        run,
        unit: "u-landed",
        expectedStatus: "landed",
        expectedRound: 2,
        expectedHead: sha2,
        expectedCommit: mergeSha,
        expectedPlans: 4,
        log: [
          "2026-11-04T15:00Z new → implement r1 spec.md",
          "2026-11-04T15:10Z implement → ready r1 round-1-request.md",
          "2026-11-04T15:20Z verify → implement r2 round-1-findings.md",
          "2026-11-04T15:30Z implement → verify r2 round-2-request.md",
          `2026-11-04T15:40Z verify → merged ${mergeSha} r2 landed in batch-1`,
        ].join("\n") + "\n",
      },
      {
        run,
        unit: "u-dropped",
        expectedStatus: "dropped",
        expectedRound: 1,
        expectedPlans: 1,
        expectedReason: `superseded in ${run} by u-landed`,
        log: [
          "2026-11-04T15:00Z new → implement r1 spec.md",
          `2026-11-04T15:15Z implement → dropped r1 superseded in ${run} by u-landed`,
        ].join("\n") + "\n",
      },
    ]

    for (const spec of specs) {
      units.push(spec)
      yield* put(`${run}/${spec.unit}/spec.md`, `# Spec for ${spec.unit} in ${run}\n\nDone: bun test ${spec.unit}.test.ts\n`)
      yield* put(`${run}/${spec.unit}/log.md`, spec.log)
      yield* put(`${run}/${spec.unit}/round-1-request.md`, `implementor ${spec.unit} r1: ready\nHead: ${sha1}\n`)
      yield* put(`${run}/${spec.unit}/round-1-findings.md`, `Verdict: changes\n\n# Findings r1 for ${spec.unit}\n`)
      yield* put(`${run}/${spec.unit}/round-2-request.md`, `implementor ${spec.unit} r2: ready\nHead: ${sha2}\n`)
      yield* put(`${run}/${spec.unit}/round-2-findings.md`, `Verdict: accepted\n\nNo trailing newline in ${spec.unit}`)
    }

    yield* put(
      `${run}/verify-1/batch-1.md`,
      `Head: ${mergeSha}\n- u-landed r2: head ${sha2}\n- u-open-verify r2: head ${sha2}\n`,
    )
    yield* put(
      `${run}/verify-1/batch-1-findings.md`,
      `Verdict: accepted\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n| u-landed | r2 | accepted |\n`,
    )
  }

  return { runsDir, files, units } satisfies GeneratedTree
})

/** Sorted list of `<relative>:<sha256>` for every regular file under `runsDir`. */
const treeHashes = Effect.fn("ImportRunsTest.treeHashes")(function* (runsDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entries: Array<string> = []
  const queue: Array<{ readonly dir: string; readonly prefix: string }> = [{ dir: runsDir, prefix: "" }]

  while (queue.length > 0) {
    const next = queue.shift()!
    const names = Arr.sort(yield* fs.readDirectory(next.dir), Order.String)
    for (const name of names) {
      const full = path.join(next.dir, name)
      let rel = name
      if (next.prefix !== "") rel = `${next.prefix}/${name}`
      const info = yield* fs.stat(full)
      if (info.type === "Directory") {
        queue.push({ dir: full, prefix: rel })
      } else {
        const bytes = yield* fs.readFile(full)
        const hex = new CryptoHasher("sha256").update(bytes).digest("hex")
        entries.push(`${rel}:${hex}`)
      }
    }
  }

  return Arr.sort(entries, Order.String)
})

// ── In-memory LedgerCalls double ──

interface MemoryUnit {
  readonly repo: string
  readonly run: string
  readonly id: string
  status: "open" | "landed" | "closed"
  phase: string
  round: number
  head: Option.Option<string>
  landed: Option.Option<string>
  closeKind: Option.Option<string>
  closeReason: Option.Option<string>
}

interface MemoryState {
  readonly commands: Map<string, Schema.Json>
  readonly units: Map<string, MemoryUnit>
  readonly docs: Map<string, string>
  readonly verifications: Map<string, { readonly verdict: string; readonly findings: string; readonly heads: ReadonlyArray<string> }>
  readonly events: Array<{ readonly commandId: string; readonly kind: string }>
}

const AlreadyExistsRefusal = Schema.TaggedStruct("AlreadyExists", { kind: Schema.String, id: Schema.String })
const NotFoundRefusal = Schema.TaggedStruct("NotFound", { kind: Schema.String, id: Schema.String })
const InvalidTransitionRefusal = Schema.TaggedStruct("InvalidTransition", { kind: Schema.String, id: Schema.String })
const InvalidInputRefusal = Schema.TaggedStruct("InvalidInput", { field: Schema.String, why: Schema.String })
const makeRefusal = (refusal: Refusal) => new LedgerRefused({ refusal })
const decodeString = Schema.decodeUnknownOption(Schema.String)
const decodeNumber = Schema.decodeUnknownOption(Schema.Finite)
const unitKey = (repo: string, run: string, id: string) => `${repo}/${run}/${id}`
const docKey = (repo: string, run: string, unit: string, name: string) => `${repo}/${run}/${unit}/${name}`
const strArg = (args: Readonly<Record<string, Schema.Json>>, key: string): string => Option.getOrElse(decodeString(args[key]), () => "")
const optStrArg = (args: Readonly<Record<string, Schema.Json>>, key: string): Option.Option<string> => Option.filter(decodeString(args[key]), (value) => value !== "")
const numArg = (args: Readonly<Record<string, Schema.Json>>, key: string): number => Option.getOrElse(decodeNumber(args[key]), () => 0)

const recordMem = (state: MemoryState, tool: string, commandID: string, result: Schema.Json) => {
  if (commandID !== "") {
    state.commands.set(commandID, result)
    state.events.push({ commandId: commandID, kind: tool })
  }
  return Effect.succeed(result)
}

const memUnitOpen = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>, commandID: string) => {
  const key = unitKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "id"))
  if (state.units.has(key)) return Effect.fail(makeRefusal(AlreadyExistsRefusal.make({ kind: "unit", id: key })))
  state.units.set(key, {
    repo: strArg(args, "repo"),
    run: strArg(args, "run"),
    id: strArg(args, "id"),
    status: "open",
    phase: "new",
    round: 0,
    head: Option.none(),
    landed: Option.none(),
    closeKind: Option.none(),
    closeReason: Option.none(),
  })
  return recordMem(state, "unit-open", commandID, { key })
}

const memUnitPlan = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>, commandID: string) => {
  const key = unitKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "id"))
  const found = Option.fromUndefinedOr(state.units.get(key))
  if (Option.isNone(found)) return Effect.fail(makeRefusal(NotFoundRefusal.make({ kind: "unit", id: key })))
  if (found.value.status !== "open") return Effect.fail(makeRefusal(InvalidTransitionRefusal.make({ kind: "unit", id: key })))
  const phase = optStrArg(args, "phase")
  if (Option.isSome(phase)) found.value.phase = phase.value
  const round = numArg(args, "round")
  if (round > 0) found.value.round = round
  return recordMem(state, "unit-plan", commandID, { key })
}

const memUnitLanded = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>, commandID: string) => {
  const key = unitKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "id"))
  const found = Option.fromUndefinedOr(state.units.get(key))
  if (Option.isNone(found)) return Effect.fail(makeRefusal(NotFoundRefusal.make({ kind: "unit", id: key })))
  if (found.value.status === "closed") return Effect.fail(makeRefusal(InvalidTransitionRefusal.make({ kind: "unit", id: key })))
  if (found.value.status === "landed") return recordMem(state, "unit-landed-observed", commandID, { key })
  const head = strArg(args, "head")
  const commit = Option.getOrElse(optStrArg(args, "commit"), () => head)
  found.value.status = "landed"
  found.value.head = Option.some(head)
  found.value.landed = Option.some(commit)
  return recordMem(state, "unit-landed-observed", commandID, { key })
}

const memUnitClose = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>, commandID: string) => {
  const key = unitKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "id"))
  const found = Option.fromUndefinedOr(state.units.get(key))
  if (Option.isNone(found)) return Effect.fail(makeRefusal(NotFoundRefusal.make({ kind: "unit", id: key })))
  const reason = strArg(args, "reason")
  if (reason === "") return Effect.fail(makeRefusal(InvalidInputRefusal.make({ field: "reason", why: "a thing closes with its reason" })))
  if (found.value.status !== "open") return Effect.fail(makeRefusal(InvalidTransitionRefusal.make({ kind: "unit", id: key })))
  found.value.status = "closed"
  found.value.closeKind = Option.some(Option.getOrElse(optStrArg(args, "close"), () => "done"))
  found.value.closeReason = Option.some(reason)
  return recordMem(state, "unit-close", commandID, { key })
}

const memDocPut = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>, commandID: string) => {
  const key = docKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "unit"), strArg(args, "name"))
  const body = strArg(args, "body")
  state.docs.set(key, body)
  return recordMem(state, "doc-put", commandID, { bytes: body.length })
}

const memDocGet = (state: MemoryState, args: Readonly<Record<string, Schema.Json>>) => {
  const key = docKey(strArg(args, "repo"), strArg(args, "run"), strArg(args, "unit"), strArg(args, "name"))
  return Option.match(Option.fromUndefinedOr(state.docs.get(key)), {
    onNone: () => Effect.fail(makeRefusal(NotFoundRefusal.make({ kind: "document", id: key }))),
    onSome: (body) => Effect.succeed({ body }),
  })
}

const makeMemoryCalls = (offered: ReadonlyArray<string>, state: MemoryState): LedgerCalls["Service"] => LedgerCalls.of({
  needs: (tools) =>
    Effect.suspend(() => {
      const missing = tools.filter((tool) => !offered.includes(tool))
      if (missing.length > 0) return Effect.fail(new LedgerUnavailable({ reason: `missing tools: ${missing.join(", ")}` }))
      return Effect.void
    }),
  call: (tool, args) =>
    Effect.suspend<Schema.Json, LedgerRefused | LedgerUnavailable, never>(() => {
      if (!offered.includes(tool)) return Effect.fail(new LedgerUnavailable({ reason: `missing tool: ${tool}` }))
      const commandID = strArg(args, "commandID")
      const existing = Option.fromUndefinedOr(state.commands.get(commandID))
      if (commandID !== "" && Option.isSome(existing)) return Effect.succeed(existing.value)
      if (tool === "unit-open") return memUnitOpen(state, args, commandID)
      if (tool === "unit-plan") return memUnitPlan(state, args, commandID)
      if (tool === "unit-landed-observed") return memUnitLanded(state, args, commandID)
      if (tool === "unit-close") return memUnitClose(state, args, commandID)
      if (tool === "doc-put") return memDocPut(state, args, commandID)
      if (tool === "doc-get") return memDocGet(state, args)
      if (tool === "verify-record") {
        state.verifications.set(`${strArg(args, "repo")}/${strArg(args, "run")}/${strArg(args, "id")}`, {
          verdict: strArg(args, "verdict"),
          findings: strArg(args, "findings"),
          heads: Option.getOrElse(Schema.decodeUnknownOption(Schema.Array(Schema.String))(args.heads), () => []),
        })
        return recordMem(state, tool, commandID, { ok: true })
      }
      if (tool === "run-set") return recordMem(state, tool, commandID, { ok: true })
      return Effect.fail(new LedgerUnavailable({ reason: `unknown tool: ${tool}` }))
    }),
  })

const emptyMemoryState = (): MemoryState => ({ commands: new Map(), units: new Map(), docs: new Map(), verifications: new Map(), events: [] })

const Disposition = Schema.TaggedUnion({
  Document: { run: Schema.String, unit: Schema.Option(Schema.String), name: Schema.String },
  NotImported: { path: Schema.String },
})
type Disposition = typeof Disposition.Type

const unitFileName = (file: string): Option.Option<string> => {
  if (file === "spec.md") return Option.some("spec")
  return Option.map(Option.fromNullishOr(/^round-(\d+)-(request|findings)\.md$/.exec(file)), (round) => `${round[2]!}-${round[1]!}`)
}

/** Where a generated file must end up, by the import's mapping to row D-1's document names. */
const dispositionOf = (item: GeneratedFile, units: ReadonlyArray<GeneratedUnit>): Disposition => {
  const parts = item.relative.split("/")
  const run = parts[0]!
  const second = parts[1]!
  const notImported = Disposition.cases.NotImported.make({ path: item.relative })
  if (units.some((u) => u.run === run && u.unit === second)) {
    return Option.match(unitFileName(parts.slice(2).join("/")), {
      onNone: () => notImported,
      onSome: (name) => Disposition.cases.Document.make({ run, unit: Option.some(second), name }),
    })
  }
  if (second === "plan.md") return Disposition.cases.Document.make({ run, unit: Option.none(), name: "plan" })
  if (item.relative.endsWith("verify-1/batch-1.md")) return Disposition.cases.Document.make({ run, unit: Option.none(), name: BATCH })
  if (item.relative.endsWith("verify-1/batch-1-findings.md")) return Disposition.cases.Document.make({ run, unit: Option.none(), name: batchFindingsName(BATCH) })
  return notImported
}

const expectedDocs = (tree: GeneratedTree) =>
  tree.files.flatMap((item) => {
    const where = dispositionOf(item, tree.units)
    if (where._tag !== "Document") return []
    return [{ where, content: item.content }]
  })

const expectedNotImported = (tree: GeneratedTree) =>
  Arr.sort(
    tree.files.flatMap((item) => {
      const where = dispositionOf(item, tree.units)
      if (where._tag !== "NotImported") return []
      return [where.path]
    }),
    Order.String,
  )

describe("import-runs in memory", () => {
  platformTest(
    "imports 3 runs x 4 units with exact end states and documents, is idempotent, and leaves disk untouched",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-runs-mem-" })
      const tree = yield* generateRunTree(dir)
      const before = yield* treeHashes(tree.runsDir)
      const state = emptyMemoryState()
      const calls = makeMemoryCalls([...NEEDED_TOOLS, "doc-get"], state)

      const first = yield* importRunsWith(calls, { repo: REPO, runsDir: tree.runsDir })
      expect(first.runs).toBe(3)
      expect(first.units).toBe(12)
      expect(first.open).toBe(6)
      expect(first.landed).toBe(3)
      expect(first.dropped).toBe(3)
      expect(first.documents).toBe(expectedDocs(tree).length)
      expect(first.verifications).toBe(3)
      expect(Arr.sort(first.notImported.map((each) => each.path), Order.String)).toEqual(expectedNotImported(tree))
      expect(expectedNotImported(tree).length).toBe(15)
      expect(first.documents + first.notImported.length).toBe(tree.files.length)
      expect(state.units.size).toBe(12)

      for (const expected of tree.units) {
        const row = state.units.get(`${REPO}/${expected.run}/${expected.unit}`)
        expect(row).toBeDefined()
        if (expected.expectedStatus === "open") {
          expect(row?.status).toBe("open")
          expect(row?.phase).toBe(expected.expectedPhase)
          expect(row?.round).toBe(expected.expectedRound)
        } else if (expected.expectedStatus === "landed") {
          expect(row?.status).toBe("landed")
          expect(row?.head).toEqual(Option.some(expected.expectedHead!))
          expect(row?.landed).toEqual(Option.some(expected.expectedCommit!))
        } else {
          expect(row?.status).toBe("closed")
          expect(row?.closeKind).toEqual(Option.some("dropped"))
          expect(row?.closeReason).toEqual(Option.some(expected.expectedReason!))
        }
      }

      expect(state.docs.size).toBe(expectedDocs(tree).length)
      for (const { where, content } of expectedDocs(tree)) {
        const unitPart = Option.getOrElse(where.unit, () => "")
        expect(state.docs.get(`${REPO}/${where.run}/${unitPart}/${where.name}`)).toBe(content)
      }
      expect(state.verifications.size).toBe(3)
      for (const run of ["run-alpha", "run-beta", "run-gamma"]) {
        const row = state.verifications.get(`${REPO}/${run}/${BATCH}`)
        expect(row?.verdict).toBe("accepted")
        expect(row?.findings).toBe(batchFindingsName(BATCH))
        expect(row?.heads.every((each) => /^u-(landed|open-verify)=[0-9a-f]{7,40}$/.test(each))).toBe(true)
      }
      for (const expected of tree.units) {
        const prefix = `plan:${REPO}/${expected.run}/${expected.unit}:`
        expect(state.events.filter((each) => each.kind === "unit-plan" && each.commandId.startsWith(prefix)).length).toBe(expected.expectedPlans)
      }

      const eventsAfterFirst = state.events.length
      expect(eventsAfterFirst).toBeGreaterThan(0)
      yield* importRunsWith(calls, { repo: REPO, runsDir: tree.runsDir })
      expect(state.events.length).toBe(eventsAfterFirst)
      expect(yield* treeHashes(tree.runsDir)).toEqual(before)
    }),
    hangGuard("in-memory"),
  )

  platformTest(
    "missing tools fail before writing and leave the disk tree unchanged",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-runs-missing-" })
      const tree = yield* generateRunTree(dir)
      const before = yield* treeHashes(tree.runsDir)
      const state = emptyMemoryState()
      const calls = makeMemoryCalls(["unit-open"], state)

      const failed = yield* importRunsWith(calls, { repo: REPO, runsDir: tree.runsDir }).pipe(Effect.flip)
      expect(failed).toBeInstanceOf(LedgerUnavailable)
      expect(state.events.length).toBe(0)
      expect(yield* treeHashes(tree.runsDir)).toEqual(before)
    }),
    hangGuard("in-memory"),
  )

  platformTest(
    "a previously open unit whose log.md now ends landed or dropped is never left open",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-runs-transition-" })
      const tree = yield* generateRunTree(dir)
      const state = emptyMemoryState()
      state.units.set(`${REPO}/run-alpha/u-landed`, {
        repo: REPO,
        run: "run-alpha",
        id: "u-landed",
        status: "open",
        phase: "verify",
        round: 2,
        head: Option.none(),
        landed: Option.none(),
        closeKind: Option.none(),
        closeReason: Option.none(),
      })
      state.units.set(`${REPO}/run-alpha/u-dropped`, {
        repo: REPO,
        run: "run-alpha",
        id: "u-dropped",
        status: "open",
        phase: "implement",
        round: 1,
        head: Option.none(),
        landed: Option.none(),
        closeKind: Option.none(),
        closeReason: Option.none(),
      })

      const calls = makeMemoryCalls([...NEEDED_TOOLS, "doc-get"], state)
      yield* importRunsWith(calls, { repo: REPO, runsDir: tree.runsDir })
      expect(state.units.get(`${REPO}/run-alpha/u-landed`)?.status).toBe("landed")
      expect(state.units.get(`${REPO}/run-alpha/u-dropped`)?.status).toBe("closed")
      expect(state.units.get(`${REPO}/run-alpha/u-dropped`)?.closeKind).toEqual(Option.some("dropped"))
    }),
    hangGuard("in-memory"),
  )

  platformTest(
    "a dropped log line with no reason text still closes with kind dropped, and a landing failure fails loudly",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-runs-bare-drop-" })
      const runsDir = `${dir}/tmp/orchestrate`
      yield* fs.makeDirectory(`${runsDir}/run-1/u-bare-drop`, { recursive: true })
      yield* fs.writeFileString(`${runsDir}/run-1/u-bare-drop/spec.md`, "# Spec\n")
      yield* fs.writeFileString(`${runsDir}/run-1/u-bare-drop/log.md`, "2026-11-04T15:00Z new → implement r1 spec.md\n2026-11-04T15:10Z implement → dropped r1\n")

      const state = emptyMemoryState()
      const calls = makeMemoryCalls([...NEEDED_TOOLS, "doc-get"], state)
      const summary = yield* importRunsWith(calls, { repo: REPO, runsDir })
      expect(summary.dropped).toBe(1)
      expect(summary.open).toBe(0)
      expect(state.units.get(`${REPO}/run-1/u-bare-drop`)?.status).toBe("closed")
      expect(state.units.get(`${REPO}/run-1/u-bare-drop`)?.closeKind).toEqual(Option.some("dropped"))
      expect(state.units.get(`${REPO}/run-1/u-bare-drop`)?.closeReason).toEqual(Option.some("dropped in log.md"))

      yield* fs.makeDirectory(`${runsDir}/run-1/u-bad-merge`, { recursive: true })
      yield* fs.writeFileString(`${runsDir}/run-1/u-bad-merge/spec.md`, "# Spec\n")
      yield* fs.writeFileString(`${runsDir}/run-1/u-bad-merge/log.md`, "2026-11-04T15:00Z new → merged\n")
      const err = yield* importRunsWith(calls, { repo: REPO, runsDir }).pipe(Effect.flip)
      expect(err._tag).toBe("LedgerRefused")
    }),
    hangGuard("in-memory"),
  )
})

if (real) {
  describe("import-runs on the real orchestrate binary", () => {
    platformTest(
      "imports 3 runs x 4 units byte-equal, idempotent, and never leaves landed or dropped units open",
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-runs-real-" })
        const checkout = checkoutAt(`${dir}/checkout`, projectRemote(REPO))
        const store = ledgerStoreIn(dir)
        const failure = ledgerProject(store, REPO, BIN)
        expect(failure).toEqual(Option.none())

        const tree = yield* generateRunTree(checkout)
        const before = yield* treeHashes(tree.runsDir)
        const built = yield* Layer.build(
          ProcessLedgerStore.callsLayer({ binary: BIN, store: Option.some(store), directory: checkout, journal: Option.none(), retryMs: Option.some(60_000) }).pipe(
            Layer.provide(BunServices.layer),
          ),
        )
        const calls = Context.get(built, LedgerCalls)

        const first = yield* importRuns({ repo: REPO, runsDir: tree.runsDir }).pipe(Effect.provideService(LedgerCalls, calls))
        expect(first.runs).toBe(3)
        expect(first.units).toBe(12)
        expect(first.open).toBe(6)
        expect(first.landed).toBe(3)
        expect(first.dropped).toBe(3)
        expect(first.documents).toBe(expectedDocs(tree).length)
        expect(first.verifications).toBe(3)
        expect(Arr.sort(first.notImported.map((each) => each.path), Order.String)).toEqual(expectedNotImported(tree))

        const rows = ledgerUnits(dir, REPO)
        expect(rows.length).toBe(12)
        for (const expected of tree.units) {
          const found = rows.find((r) => r.run === expected.run && r.id === expected.unit)
          expect(found).toBeDefined()
          if (expected.expectedStatus === "open") {
            expect(found?.status).toBe("open")
            expect(found?.phase).toBe(expected.expectedPhase)
            expect(found?.round).toBe(expected.expectedRound)
          } else if (expected.expectedStatus === "landed") {
            expect(found?.status).toBe("landed")
            expect(found?.status).not.toBe("open")
            expect(found?.head).toEqual(Option.some(expected.expectedHead!))
            expect(found?.landed).toEqual(Option.some(expected.expectedCommit!))
          } else {
            expect(found?.status).toBe("closed")
            expect(found?.status).not.toBe("open")
          }
        }

        const closes = ledgerQuery(dir, "SELECT key, close_kind, reason FROM closes ORDER BY key")
        expect(closes.rows.length).toBe(3)
        for (const expected of tree.units.filter((u) => u.expectedStatus === "dropped")) {
          const matched = closes.rows.find((row) => Option.getOrElse(textAt(row, 0), () => "") === `${REPO}/${expected.run}/${expected.unit}`)
          expect(matched).toBeDefined()
          expect(Option.getOrElse(textAt(matched!, 1), () => "")).toBe("dropped")
          expect(Option.getOrElse(textAt(matched!, 2), () => "")).toBe(expected.expectedReason!)
        }

        const docCountAnswer = ledgerQuery(dir, "SELECT COUNT(*) FROM documents")
        const docCount = Option.getOrElse(numberAt(docCountAnswer.rows[0]!, 0), () => -1)
        expect(docCount).toBe(expectedDocs(tree).length)
        for (const { where, content } of expectedDocs(tree)) {
          const args: Record<string, Schema.Json> = Option.match(where.unit, {
            onNone: () => ({ repo: REPO, run: where.run, name: where.name }),
            onSome: (unit) => ({ repo: REPO, run: where.run, unit, name: where.name }),
          })
          const got = yield* calls.call("doc-get", args)
          expect(Option.map(decodeDocGet(got), (doc) => doc.body)).toEqual(Option.some(content))
        }

        const verifies = ledgerQuery(dir, "SELECT run, id, verdict, findings_md FROM verifications ORDER BY run")
        expect(verifies.rows.length).toBe(3)
        for (const row of verifies.rows) {
          expect(Option.getOrElse(textAt(row, 1), () => "")).toBe(BATCH)
          expect(Option.getOrElse(textAt(row, 2), () => "")).toBe("accepted")
          expect(Option.getOrElse(textAt(row, 3), () => "")).toBe(batchFindingsName(BATCH))
        }

        // Read back through D-1's RunDocs reader: every document under the same name, byte-equal; the batch as it reads one.
        const docs = Context.get(yield* Layer.build(RunDocsLedger.layer.pipe(Layer.provide(Layer.succeed(LedgerCalls, calls)), Layer.provide(Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: REPO, host: "law" }))))), RunDocs)
        for (const { where, content } of expectedDocs(tree)) {
          expect(yield* docs.get({ run: where.run, unit: where.unit, name: where.name })).toEqual(Option.some(content))
        }
        const batch = yield* docs.batch(BATCH)
        expect(Option.flatMap(batch, (seen) => seen.verdict)).toEqual(Option.some("accepted"))
        expect(Option.flatMap(batch, (seen) => seen.findings)).toEqual(Option.some(tree.files.find((each) => each.relative.endsWith("batch-1-findings.md"))!.content))

        for (const expected of tree.units) {
          const plans = planStepsOf(ledgerQuery(dir, plansSql({ repo: REPO, run: expected.run, unit: expected.unit })))
          expect(plans.length).toBe(expected.expectedPlans)
        }

        const eventsBefore = Option.getOrElse(numberAt(ledgerQuery(dir, "SELECT COUNT(*) FROM events").rows[0]!, 0), () => -1)
        expect(eventsBefore).toBeGreaterThan(0)
        yield* importRuns({ repo: REPO, runsDir: tree.runsDir }).pipe(Effect.provideService(LedgerCalls, calls))
        const eventsAfter = Option.getOrElse(numberAt(ledgerQuery(dir, "SELECT COUNT(*) FROM events").rows[0]!, 0), () => -1)
        expect(eventsAfter).toBe(eventsBefore)
        expect(yield* treeHashes(tree.runsDir)).toEqual(before)

        yield* fs.makeDirectory(`${dir}/scratch-home`, { recursive: true })
        const cliMissing = spawnSync(["bun", "scripts/ledger-import-runs.ts", "--binary", MISSING, "--store", store, "--cwd", checkout, "--runs-dir", tree.runsDir], {
          env: { ...env, HOME: `${dir}/scratch-home` },
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(cliMissing.exitCode).not.toBe(0)
        expect(yield* treeHashes(tree.runsDir)).toEqual(before)

        const cliOk = spawnSync(["bun", "scripts/ledger-import-runs.ts", "--binary", BIN, "--store", store, "--cwd", checkout, "--runs-dir", tree.runsDir, "--json"], {
          env: { ...env, HOME: `${dir}/scratch-home` },
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(cliOk.exitCode).toBe(0)
        const eventsAfterCli = Option.getOrElse(numberAt(ledgerQuery(dir, "SELECT COUNT(*) FROM events").rows[0]!, 0), () => -1)
        expect(eventsAfterCli).toBe(eventsBefore)
        expect(yield* treeHashes(tree.runsDir)).toEqual(before)

        // One plugin move after the import continues the unit's one history: the import's plans plus one.
        const key = { repo: REPO, run: "run-alpha", unit: "u-open-impl" }
        const history = planStepsOf(ledgerQuery(dir, plansSql(key)))
        expect(history.length).toBe(5)
        for (const write of moveWrites({ repo: REPO, host: "law" }, key.run, { unit: key.unit, to: "verify", round: 2, note: "" }, Option.none(), history)) {
          const { tool, args } = callOf(write)
          yield* calls.call(tool, args).pipe(Effect.catchIf((failed) => failed._tag === "LedgerRefused" && ALREADY.includes(failed.refusal._tag), () => Effect.void))
        }
        const after = planStepsOf(ledgerQuery(dir, plansSql(key)))
        expect(after.length).toBe(history.length + 1)
        expect(after.slice(0, history.length)).toEqual([...history])
        expect(Option.getOrElse(Arr.last(after), () => history[0]!).phase).toEqual(Option.some("verify"))
      }),
      hangGuard("local-pair"),
    )
  })
} else {
  test.skip(`SKIPPED the real half of import-runs laws: no orchestrate binary at ${BIN}`, () => {})
}