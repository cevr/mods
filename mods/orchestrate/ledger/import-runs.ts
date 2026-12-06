// Imports old run folders (`tmp/orchestrate/<run>/...`) into the host's ledger, idempotently and without
// touching any file on disk. A run's plan.md and each unit's spec.md and round-N request/findings become
// `doc-put` documents under run-docs.ts's names (the ones RunDocs reads); a verify batch with a verdict becomes
// a verification row in RunDocs' form (its brief the run's document named for the batch, its findings the one
// `batchFindingsName` names). Each unit is opened and planned through the plugin's own writes (unit-moves.ts
// `moveWrites`, ledger-store.ts `unitOpen`/`unitPlan`/`unitLanded`), one plan per move its log.md shows, so a
// unit the plugin moves later continues one history; it ends landed (`merged <sha>`), closed as dropped with the
// log's reason, or open. A landed or dropped unit is never left open. Every other file (log.md beyond its moves,
// state.md, notes) is counted and listed as not imported.
import { CryptoHasher } from "bun"
import { Array as Arr, Effect, FileSystem, Option, Order, Path, Schema } from "effect"
import { LedgerCalls, LedgerRefused } from "../ledger-calls.ts"
import { ACTOR, callOf, commandOf, type LedgerWrite, type Phase, PHASES, type PlanStep, unitLanded, unitOpen, unitPlan } from "../ledger-store.ts"
import { batchFindingsName, findingsName, PLAN, requestName, SPEC } from "../run-docs.ts"
import { lawOf, moveWrites, type Transition } from "../unit-moves.ts"
import type { LedgerUnavailable } from "../service.ts"
import { batchUnitsOf, findingsVerdictOf, requestHeadOf } from "../tools.ts"

/** The tools the ledger binary must offer before any run is imported. */
export const NEEDED_TOOLS = ["unit-open", "unit-plan", "unit-landed-observed", "unit-close", "doc-put", "run-set", "verify-record"] as const

// ── The old run folder's file names (read here only: the import is the one reader of the old place) ──

/** The newest `round-<N>-<kind>.md` of `names`, with its round. */
const newestRound = (names: ReadonlyArray<string>, kind: "request" | "findings"): Option.Option<{ readonly round: number; readonly name: string }> => {
  const pattern = new RegExp(`^round-(\\d+)-${kind}\\.md$`)
  return Arr.reduce(names, Option.none<{ readonly round: number; readonly name: string }>(), (found, name) =>
    Option.match(Option.fromNullishOr(pattern.exec(name)?.[1]), {
      onNone: () => found,
      onSome: (round) => Option.orElse(Option.filter(found, (each) => each.round >= Number(round)), () => Option.some({ round: Number(round), name })),
    }),
  )
}

/** Whether a path under a run dir is a batch file's place: `verify-*\/batch-*.md` or `batch-<k>.md` in the run dir, not its findings. */
const isBatchPlace = (relative: string): boolean => {
  const parts = relative.split("/")
  const name = Option.getOrElse(Arr.last(parts), () => "")
  const isBatchFile = /^batch-.+\.md$/.test(name) && !name.endsWith("-findings.md")
  return isBatchFile && (parts.length === 1 || (parts.length === 2 && Option.exists(Arr.head(parts), (dir) => dir.startsWith("verify-"))))
}

/** The findings file beside a batch file. */
const findingsBeside = (batch: string): string => batch.replace(/\.md$/, "-findings.md")

const InvalidInputRefusal = Schema.TaggedStruct("InvalidInput", { field: Schema.String, why: Schema.String })

export interface ImportOptions {
  readonly repo: string
  readonly runsDir: string
  readonly actor?: string
}

/** A file the import did not store as a document or a verification, with why. */
export interface NotImported {
  readonly path: string
  readonly why: string
}

export interface ImportSummary {
  readonly runs: number
  readonly units: number
  readonly open: number
  readonly landed: number
  readonly dropped: number
  readonly documents: number
  readonly verifications: number
  readonly notImported: ReadonlyArray<NotImported>
}

/** The ledger document name of a run-level (`unit` none) or unit-level file, or none when the file is not a document. */
export const documentNameOf = (unit: Option.Option<string>, file: string): Option.Option<string> => {
  if (Option.isNone(unit)) return Option.liftPredicate(PLAN, () => file === "plan.md")
  if (file === "spec.md") return Option.some(SPEC)
  return Option.map(Option.fromNullishOr(/^round-(\d+)-(request|findings)\.md$/.exec(file)), (round) => {
    const n = Number(round[1])
    if (round[2] === "request") return requestName(n)
    return findingsName(n)
  })
}

const notImportedWhy = (unit: Option.Option<string>, file: string): string => {
  const base = Option.getOrElse(Arr.last(file.split("/")), () => file)
  if (base === "log.md") return "log.md: its moves are the unit's plans and its end state; its notes are not imported"
  if (base === "state.md") return "state.md: the skill's working notes"
  if (Option.isNone(unit) && (isBatchPlace(file) || file.endsWith("-findings.md"))) return "verify batch without a verdict, heads or units"
  return "no ledger document name"
}

export const UnitEndState = Schema.TaggedUnion({
  Open: { phase: Schema.Literals(PHASES), round: Schema.Finite },
  Landed: { head: Schema.String, commit: Schema.String, phase: Schema.Literals(PHASES), round: Schema.Finite },
  Dropped: { reason: Schema.String, phase: Schema.Literals(PHASES), round: Schema.Finite },
})
export type UnitEndState = typeof UnitEndState.Type

export interface ScannedDoc {
  readonly unit: Option.Option<string>
  readonly name: string
  readonly body: string
}

/** One move a unit's log.md shows: the phase and round it went to. */
export interface UnitStep {
  readonly phase: Phase
  readonly round: number
}

export interface ScannedUnit {
  readonly id: string
  readonly end: UnitEndState
  /** The moves its log.md shows, in order (a re-entry into a phase and round is a step of its own). */
  readonly steps: ReadonlyArray<UnitStep>
  /** The acceptance law its spec states, planned with each implement move as the plugin does. */
  readonly law: Option.Option<string>
}

export interface ScannedRun {
  readonly name: string
  readonly units: ReadonlyArray<ScannedUnit>
  readonly docs: ReadonlyArray<ScannedDoc>
}

const digest12 = (text: string): string => new CryptoHasher("sha256").update(text).digest("hex").slice(0, 12)

const phaseOfState = (state: string): Phase => {
  if (state === "new") return "new"
  if (state === "implement" || state === "plan") return "implement"
  if (state === "ready" || state === "verify" || state === "review" || state === "decide" || state === "integration-check") return "verify"
  if (state === "waiting") return "waiting"
  if (state === "blocked" || state === "stuck") return "stuck"
  return "implement"
}

const TRANSITION_RE = /(?:^|\s)(\S+)\s*(?:→|->)\s*(.+)$/
const ROUND_RE = /\b(?:r|round\s+)(\d+)\b/i
const STATE_TOKEN_RE = /^([a-z]+(?:-[a-z]+)*)(?:\([^)]*\))?/i
const SHA_RE = /\b([0-9a-f]{7,40})\b/i

interface ParsedLine {
  readonly kind: "open" | "merged" | "dropped"
  readonly phase: Phase
  readonly round: number
  readonly sha: Option.Option<string>
  readonly reason: string
}

const parseTransitionLine = (line: string, prevPhase: Phase, prevRound: number): Option.Option<ParsedLine> => {
  const match = Option.fromNullishOr(TRANSITION_RE.exec(line))
  if (Option.isNone(match)) return Option.none()
  const rhs = Option.getOrElse(Option.fromUndefinedOr(match.value[2]), () => "").trim()
  const round = Option.match(Option.fromNullishOr(ROUND_RE.exec(rhs)?.[1]), {
    onNone: () => prevRound,
    onSome: (n) => Number(n),
  })

  if (/^merged\b/i.test(rhs)) {
    const afterMerged = rhs.slice("merged".length).trim()
    const sha = Option.orElse(
      Option.fromNullishOr(/^([0-9a-f]{6,40})\b/i.exec(afterMerged)?.[1]),
      () => Option.fromNullishOr(SHA_RE.exec(afterMerged)?.[1]),
    )
    return Option.some({
      kind: "merged",
      phase: "verify",
      round,
      sha: Option.map(sha, (hex) => hex.toLowerCase()),
      reason: "",
    })
  }

  if (/^dropped\b/i.test(rhs)) {
    const afterDropped = rhs.slice("dropped".length).trim()
    const withRound = Option.fromNullishOr(/^r\d+\b\s*(.*)$/i.exec(afterDropped)?.[1])
    const rawReason = Option.getOrElse(withRound, () => afterDropped).trim()
    return Option.some({
      kind: "dropped",
      phase: prevPhase,
      round,
      sha: Option.none(),
      reason: Option.getOrElse(Option.liftPredicate(rawReason, (s) => s !== ""), () => "dropped in log.md"),
    })
  }

  const token = Option.getOrElse(Option.fromNullishOr(STATE_TOKEN_RE.exec(rhs)?.[1]), () => "implement").toLowerCase()
  return Option.some({
    kind: "open",
    phase: phaseOfState(token),
    round,
    sha: Option.none(),
    reason: "",
  })
}

/** Derives a unit's end state from its log.md text and newest round-N-request.md head. */
export const parseUnitEndState = (logText: Option.Option<string>, requestHead: Option.Option<string>, maxFileRound: number): UnitEndState => {
  const text = Option.getOrElse(logText, () => "")
  let phase: Phase = "new"
  let round = 0
  let last: Option.Option<ParsedLine> = Option.none()

  for (const line of text.split("\n")) {
    const parsed = parseTransitionLine(line, phase, round)
    if (Option.isSome(parsed)) {
      last = parsed
      phase = parsed.value.phase
      round = Math.max(round, parsed.value.round)
    }
  }

  const effectiveRound = Math.max(round, maxFileRound)
  if (Option.isNone(last)) return UnitEndState.cases.Open.make({ phase: "new", round: effectiveRound })

  if (last.value.kind === "merged") {
    const commit = Option.getOrElse(Option.orElse(last.value.sha, () => requestHead), () => "")
    const head = Option.getOrElse(requestHead, () => commit)
    return UnitEndState.cases.Landed.make({ head, commit, phase: last.value.phase, round: effectiveRound })
  }

  if (last.value.kind === "dropped") {
    return UnitEndState.cases.Dropped.make({ reason: last.value.reason, phase: last.value.phase, round: effectiveRound })
  }

  return UnitEndState.cases.Open.make({ phase: last.value.phase, round: effectiveRound })
}

/** The moves a unit's log.md shows, in order: each transition line to an open state (a merge or a drop is no plan). */
export const parseUnitSteps = (logText: Option.Option<string>): ReadonlyArray<UnitStep> => {
  const steps: Array<UnitStep> = []
  let phase: Phase = "new"
  let round = 0
  for (const line of Option.getOrElse(logText, () => "").split("\n")) {
    const parsed = parseTransitionLine(line, phase, round)
    if (Option.isNone(parsed)) continue
    phase = parsed.value.phase
    round = Math.max(round, parsed.value.round)
    if (parsed.value.kind === "open") steps.push({ phase: parsed.value.phase, round: parsed.value.round })
  }
  return steps
}

const isUnitDir = Effect.fn("ImportRuns.isUnitDir")(function* (runPath: string, name: string) {
  if (name.startsWith(".") || name.startsWith("verify-")) return false
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.join(runPath, name)
  const info = yield* fs.stat(dir).pipe(Effect.option)
  if (Option.isNone(info) || info.value.type !== "Directory") return false
  const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  return entries.some((entry) => entry === "log.md" || entry === "spec.md" || /^round-\d+-(?:request|findings)\.md$/.test(entry))
})

const collectFiles = Effect.fn("ImportRuns.collectFiles")(function* (rootDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const collected: Array<{ readonly relative: string; readonly body: string }> = []
  const queue: Array<{ readonly dir: string; readonly prefix: string }> = [{ dir: rootDir, prefix: "" }]

  while (queue.length > 0) {
    const next = queue.shift()!
    const entries = Arr.sort(yield* fs.readDirectory(next.dir), Order.String)
    for (const entry of entries) {
      if (entry.startsWith(".")) continue
      const full = path.join(next.dir, entry)
      let rel = entry
      if (next.prefix !== "") rel = `${next.prefix}/${entry}`
      const info = yield* fs.stat(full)
      if (info.type === "Directory") {
        queue.push({ dir: full, prefix: rel })
      } else {
        const body = yield* fs.readFileString(full)
        collected.push({ relative: rel, body })
      }
    }
  }

  return Arr.sort(collected, Order.mapInput(Order.String, (item: { readonly relative: string }) => item.relative))
})

const docFromFile = (unitSet: ReadonlySet<string>, relative: string, body: string): ScannedDoc => {
  const slash = relative.indexOf("/")
  if (slash > 0) {
    const head = relative.slice(0, slash)
    if (unitSet.has(head)) return { unit: Option.some(head), name: relative.slice(slash + 1), body }
  }
  return { unit: Option.none(), name: relative, body }
}

const unitFromDocs = (unitId: string, docs: ReadonlyArray<ScannedDoc>): ScannedUnit => {
  const unitDocs = docs.filter((d) => Option.exists(d.unit, (u) => u === unitId))
  const logDoc = Arr.findFirst(unitDocs, (d) => d.name === "log.md").pipe(Option.map((d) => d.body))
  const req = newestRound(
    unitDocs.map((d) => d.name),
    "request",
  )
  const reqHead = Option.flatMap(req, ({ name }) =>
    Option.flatMap(
      Arr.findFirst(unitDocs, (d) => d.name === name),
      (doc) => requestHeadOf(doc.body),
    ),
  )
  const maxRound = Arr.reduce(unitDocs, 0, (best, d) => {
    const m = Option.fromNullishOr(/^round-(\d+)-(?:request|findings)\.md$/.exec(d.name)?.[1])
    return Option.match(m, { onNone: () => best, onSome: (n) => Math.max(best, Number(n)) })
  })
  const spec = Arr.findFirst(unitDocs, (d) => d.name === "spec.md")
  return { id: unitId, end: parseUnitEndState(logDoc, reqHead, maxRound), steps: parseUnitSteps(logDoc), law: Option.flatMap(spec, (d) => lawOf(d.body)) }
}

/** Scans `runsDir` into sorted runs, units, and documents without modifying any file on disk. */
export const scanRuns = Effect.fn("ImportRuns.scanRuns")(function* (runsDir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const exists = yield* fs.exists(runsDir)
  const empty: ReadonlyArray<ScannedRun> = []
  if (!exists) return empty
  const rootStat = yield* fs.stat(runsDir).pipe(Effect.option)
  if (Option.isNone(rootStat) || rootStat.value.type !== "Directory") return empty

  const runNames = Arr.sort(yield* fs.readDirectory(runsDir), Order.String)
  const runs: Array<ScannedRun> = []

  for (const runName of runNames) {
    if (runName.startsWith(".")) continue
    const runPath = path.join(runsDir, runName)
    const runStat = yield* fs.stat(runPath).pipe(Effect.option)
    if (Option.isNone(runStat) || runStat.value.type !== "Directory") continue

    const topEntries = Arr.sort(yield* fs.readDirectory(runPath), Order.String)
    const unitNames: Array<string> = []
    for (const entry of topEntries) {
      if (yield* isUnitDir(runPath, entry)) unitNames.push(entry)
    }
    const unitSet = new Set(unitNames)
    const allFiles = yield* collectFiles(runPath)
    const docs = allFiles.map((entry) => docFromFile(unitSet, entry.relative, entry.body))
    const units = unitNames.map((unitId) => unitFromDocs(unitId, docs))
    runs.push({ name: runName, units, docs })
  }

  return runs
})

const goalOfPlan = (planBody: string, fallback: string): string => {
  const first = Arr.findFirst(planBody.split("\n"), (line) => line.trim() !== "")
  return Option.match(first, {
    onNone: () => fallback,
    onSome: (line) => {
      const cleaned = line.replace(/^#+\s*/, "").replace(/^goal:\s*/i, "").trim()
      return Option.getOrElse(Option.liftPredicate(cleaned, (s) => s !== ""), () => fallback)
    },
  })
}

const ignoreTags =
  (allowed: ReadonlyArray<string>) =>
  <A, R>(effect: Effect.Effect<A, LedgerRefused | LedgerUnavailable, R>): Effect.Effect<void, LedgerRefused | LedgerUnavailable, R> =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchTag("LedgerRefused", (err) => {
        if (allowed.includes(err.refusal._tag)) return Effect.void
        return Effect.fail(err)
      }),
    )

/** A document put once: its command id names its key and body, so the same body again is the same write. */
const putDoc = (calls: LedgerCalls["Service"], repo: string, run: string, unit: Option.Option<string>, name: string, body: string, actor: string) => {
  const docBase = { actor, commandID: `import:doc:${repo}/${run}/${Option.getOrElse(unit, () => "")}:${name}:${digest12(body)}`, repo, run, name, body }
  const args = Option.match(unit, { onNone: () => docBase, onSome: (each) => ({ ...docBase, unit: each }) })
  return calls.call("doc-put", args).pipe(ignoreTags(["CommandReused"]))
}

/**
 * A run's verify batches that have a verdict, each as RunDocs (ledger/run-docs.ts) keeps one: its brief the run's
 * document named for the batch, its findings the one `batchFindingsName` names, and a verification row of its units
 * at their heads (`unit=head`) with the verdict and the findings' document name. Answers the files it consumed.
 */
const importBatchVerifies = Effect.fn("ImportRuns.importBatchVerifies")(
  function* (calls: LedgerCalls["Service"], repo: string, run: ScannedRun, actor: string) {
    const runDocs = run.docs.filter((d) => Option.isNone(d.unit))
    const consumed: Array<string> = []
    for (const doc of runDocs) {
      if (!isBatchPlace(doc.name)) continue
      const besideName = findingsBeside(doc.name)
      const findingsDoc = Arr.findFirst(runDocs, (d) => d.name === besideName)
      if (Option.isNone(findingsDoc)) continue

      const verdict = findingsVerdictOf(findingsDoc.value.body)
      if (Option.isNone(verdict) || (verdict.value !== "accepted" && verdict.value !== "changes")) continue

      const listed = Arr.dedupeWith(batchUnitsOf(doc.body), (a, b) => a.unit === b.unit && a.head === b.head)
      if (listed.length === 0) continue

      const round = listed.reduce((best, u) => Math.max(best, u.round), 1)
      const id = doc.name.replace(/\.md$/, "")
      const findings = batchFindingsName(id)
      yield* putDoc(calls, repo, run.name, Option.none(), id, doc.body, actor)
      yield* putDoc(calls, repo, run.name, Option.none(), findings, findingsDoc.value.body, actor)
      yield* calls
        .call("verify-record", {
          actor,
          commandID: `import:verify:${repo}/${run.name}:${id}`,
          repo,
          run: run.name,
          id,
          heads: listed.map((u) => `${u.unit}=${u.head}`),
          units: Arr.dedupe(listed.map((u) => u.unit)),
          round,
          verdict: verdict.value,
          findings,
        })
        .pipe(ignoreTags(["AlreadyExists", "CommandReused", "NotOwner"]))
      consumed.push(doc.name, besideName)
    }
    return consumed
  },
)

/** The plugin's transition for a plan phase (unit-moves.ts `PHASE_OF` read back); none for a phase no move goes to. */
const TRANSITION_TO: Partial<Readonly<Record<Phase, Transition["to"]>>> = { implement: "implement", verify: "verify", stuck: "blocked" }

/** One write sent as the plugin sends it: its tool and arguments (its command id the plugin's) from ledger-store.ts `callOf`. */
const send = (calls: LedgerCalls["Service"], write: LedgerWrite, allowed: ReadonlyArray<string>) => {
  const { tool, args } = callOf(write)
  return calls.call(tool, args).pipe(ignoreTags(allowed))
}

/**
 * The plan writes of a unit's logged moves, each the plan after the ones before it: a move the plugin makes goes
 * through its `moveWrites` with this history, so its ids and its "same plan again plans nothing" rule are the plugin's;
 * a phase no plugin move reaches (new, waiting) is planned by `unitPlan` with the same step.
 */
export const planWritesOf = (key: { readonly repo: string; readonly run: string; readonly unit: string }, steps: ReadonlyArray<UnitStep>, law: Option.Option<string>): ReadonlyArray<LedgerWrite> => {
  const history: Array<PlanStep> = []
  const writes: Array<LedgerWrite> = []
  for (const step of steps) {
    const to = Option.fromUndefinedOr(TRANSITION_TO[step.phase])
    const again = Option.exists(Arr.last(history), (last) => Option.contains(last.phase, step.phase) && Option.contains(last.round, step.round))
    const planned = Option.match(to, {
      onSome: (move) => moveWrites({ repo: key.repo, host: "" }, key.run, { unit: key.unit, to: move, round: step.round, note: "" }, Option.filter(law, () => move === "implement"), history).slice(1),
      onNone: () => Option.toArray(Option.liftPredicate(unitPlan(key, step.phase, step.round, Option.none(), Option.some(history.length)), () => !again)),
    })
    for (const write of planned) {
      writes.push(write)
      history.push({ commandId: commandOf(write), phase: Option.some(step.phase), round: Option.some(step.round) })
    }
  }
  return writes
}

const importUnit = Effect.fn("ImportRuns.importUnit")(
  function* (calls: LedgerCalls["Service"], repo: string, runName: string, unit: ScannedUnit) {
    if (unit.end._tag === "Landed" && unit.end.head === "") {
      return yield* Effect.fail(
        new LedgerRefused({ refusal: InvalidInputRefusal.make({ field: "head", why: `unit ${runName}/${unit.id} ended merged with no commit SHA` }) }),
      )
    }
    const key = { repo, run: runName, unit: unit.id }
    yield* send(calls, unitOpen(key, Option.none(), Option.none()), ["AlreadyExists", "CommandReused"])
    for (const write of planWritesOf(key, unit.steps, unit.law)) yield* send(calls, write, ["CommandReused", "NotOwner", "InvalidTransition"])

    if (unit.end._tag === "Landed") {
      yield* send(calls, unitLanded(key, unit.end.head, Option.liftPredicate(unit.end.commit, (commit) => commit !== "")), ["CommandReused"])
      return
    }

    if (unit.end._tag === "Dropped") {
      yield* calls
        .call("unit-close", {
          actor: ACTOR,
          commandID: `import:close:${repo}/${runName}/${unit.id}`,
          repo,
          run: runName,
          id: unit.id,
          close: "dropped",
          reason: unit.end.reason,
        })
        .pipe(ignoreTags(["CommandReused", "InvalidTransition"]))
    }
  },
)

/** Puts a run's documents under run-docs.ts's names; lists every other file not consumed by a verification. */
const importDocs = Effect.fn("ImportRuns.importDocs")(
  function* (calls: LedgerCalls["Service"], repo: string, run: ScannedRun, consumed: ReadonlySet<string>, actor: string) {
    let documents = 0
    const notImported: Array<NotImported> = []
    for (const doc of run.docs) {
      if (Option.isNone(doc.unit) && consumed.has(doc.name)) continue
      const name = documentNameOf(doc.unit, doc.name)
      if (Option.isNone(name)) {
        const where = Option.match(doc.unit, { onNone: () => doc.name, onSome: (unit) => `${unit}/${doc.name}` })
        notImported.push({ path: `${run.name}/${where}`, why: notImportedWhy(doc.unit, doc.name) })
        continue
      }
      yield* putDoc(calls, repo, run.name, doc.unit, name.value, doc.body, actor)
      documents += 1
    }
    return { documents, notImported }
  },
)

/** Imports every run under `options.runsDir` into the host's ledger via `calls`, leaving disk files untouched. */
export const importRunsWith = Effect.fn("ImportRuns.importRunsWith")(function* (calls: LedgerCalls["Service"], options: ImportOptions) {
  const actor = Option.getOrElse(Option.fromUndefinedOr(options.actor), () => ACTOR)
  yield* calls.needs(NEEDED_TOOLS)

  const runs = yield* scanRuns(options.runsDir)
  let totalUnits = 0
  let open = 0
  let landed = 0
  let dropped = 0
  let documents = 0
  let verifications = 0
  const notImported: Array<NotImported> = []

  for (const run of runs) {
    const planDoc = Arr.findFirst(run.docs, (d) => Option.isNone(d.unit) && d.name === "plan.md")
    if (Option.isSome(planDoc)) {
      const planBody = planDoc.value.body
      yield* calls
        .call("run-set", {
          actor,
          commandID: `import:run:${options.repo}/${run.name}:${digest12(planBody)}`,
          repo: options.repo,
          run: run.name,
          goal: goalOfPlan(planBody, run.name),
          plan: planBody,
        })
        .pipe(ignoreTags(["AlreadyExists", "CommandReused"]))
    }

    for (const unit of run.units) {
      yield* importUnit(calls, options.repo, run.name, unit)
      totalUnits += 1
      if (unit.end._tag === "Open") open += 1
      else if (unit.end._tag === "Landed") landed += 1
      else dropped += 1
    }

    const consumed = new Set(yield* importBatchVerifies(calls, options.repo, run, actor))
    verifications += consumed.size / 2
    documents += consumed.size

    const put = yield* importDocs(calls, options.repo, run, consumed, actor)
    documents += put.documents
    notImported.push(...put.notImported)
  }

  return { runs: runs.length, units: totalUnits, open, landed, dropped, documents, verifications, notImported } satisfies ImportSummary
})

/** Imports every run under `options.runsDir` through the `LedgerCalls` service, leaving disk files untouched. */
export const importRuns = Effect.fn("ImportRuns.importRuns")(function* (options: ImportOptions) {
  const calls = yield* LedgerCalls
  return yield* importRunsWith(calls, options)
})