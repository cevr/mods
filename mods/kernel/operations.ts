// What one kernel call's cell did through `tools.*`, for the transcript: the
// call's `metadata.operations`. A cell's code says little about what it did
// (a helper defined in an earlier cell runs the commands), so the record is
// the calls themselves, in the order they started: each one's tool, its input,
// how it ended, the head of its output and the result metadata the transcript
// reads (an exit code, edited files, a subagent's session, a background
// shell's ID).
//
// The record is published while the call runs and kept as its result's
// metadata, so it is bounded: at most `MAX_OPERATIONS` operations, each
// string cut to its own cap. A journal closes when its call ends; a call the
// cell left running past that changes nothing, because the host refuses
// progress for a settled call.
//
// It also keeps when each call started and ended (`spans`), so a cell's
// overlap can be measured: a cell of two or more calls carries how many it
// made and the most that ran at once (`concurrency`).
import { Array as Arr, Clock, Effect, Option, Schema } from "effect"
import { readLaunchStatus } from "./launch-status.ts"

/** The metadata key the record is kept under. */
export const OPERATIONS_KEY = "operations"
/** The metadata key uncapped state-carrying records are kept under (plan §7.2). */
export const RECORDS_KEY = "records"
/** The most operations one call records; later ones are counted in `dropped`. */
export const MAX_OPERATIONS = 100
/** The longest input string kept (a command, a path, a prompt). */
export const MAX_INPUT_CHARS = 400
/** The longest output head kept. */
export const MAX_OUTPUT_CHARS = 2_000
/** The longest edited-file patch kept. */
export const MAX_PATCH_CHARS = 4_000

/** How an operation stands. */
export type OperationStatus = "running" | "completed" | "error"

type Scalar = string | number | boolean
/** A `subagent` start's `step` as the call sent it (mods/orchestrate/step.ts): its role is said only for an agent that is none itself. */
const SentStep = Schema.Struct({ role: Schema.optionalKey(Schema.Literals(["implementor", "verifier"])), run: Schema.String, unit: Schema.String, round: Schema.Number })
const decodeSentStep = Schema.decodeUnknownOption(SentStep)

/** One `tools.<name>(input)` call a cell made. */
export interface Operation {
  readonly tool: string
  readonly status: OperationStatus
  /** The input's scalar fields, strings cut to `MAX_INPUT_CHARS`; a `subagent` start's `step` too, whose row names its unit by it. */
  readonly input: Record<string, Scalar | typeof SentStep.Type>
  /** The head of the result's text, cut to `MAX_OUTPUT_CHARS`. */
  readonly output?: string
  /** Why it failed. */
  readonly error?: string
  /** The handle a cut kept it running as: its end comes later, in the handle's letter (mods/wake/handle.ts `letterOf`). */
  readonly handle?: string
  /** The result metadata the transcript reads: `exit`, `files` (patches cut), `sessionID`, `shellID`, a shell handle's `id`, a land's `action` and `landed` paths. */
  readonly metadata?: Record<string, unknown>
}

/** A tool result as the journal reads it. */
export interface Outcome {
  readonly content?: unknown
  readonly metadata?: Record<string, unknown>
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The input's scalar fields, as a row names the call by them, and a `subagent` start's step. */
export const briefInput = (tool: string, input: unknown): Operation["input"] => {
  if (!isRecord(input)) return {}
  const brief: Record<string, Scalar> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") brief[key] = cut(value, MAX_INPUT_CHARS)
    else if (typeof value === "number" || typeof value === "boolean") brief[key] = value
  }
  return Option.match(Option.filter(decodeSentStep(input.step), () => tool === "subagent"), { onNone: () => brief, onSome: (step) => ({ ...brief, step }) })
}

/** A result's text: a string, or the text items of its content. */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []))
    .join("\n")
}

/** A land's answer (the work and orchestrate tools'): the workspaces it pushed. */
const decodeLand = Schema.decodeUnknownOption(Schema.Struct({ action: Schema.Literal("land"), landed: Schema.Array(Schema.Struct({ path: Schema.String })) }))

/** A candidate verify's answer (the orchestrate tool's): its batch and the units it covers. */
const decodeVerify = Schema.decodeUnknownOption(Schema.Struct({ action: Schema.Literal("verify"), batch: Schema.String, units: Schema.Array(Schema.String) }))

/** The result metadata the transcript reads, bounded. */
const briefMetadata = (tool: string, metadata: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(metadata)) return undefined
  const brief: Record<string, unknown> = {}
  if (typeof metadata.exit === "number") brief.exit = metadata.exit
  if (typeof metadata.sessionID === "string") brief.sessionID = metadata.sessionID
  // A shell command moved to the background names its shell, whose stop notice names it too.
  if (typeof metadata.shellID === "string") brief.shellID = metadata.shellID
  // A shell handle's ID: its result leads with the handle's header line, which the row drops.
  if (typeof metadata.id === "string" && metadata.id.startsWith("sh_")) brief.id = metadata.id
  // One the host moved there by its time limit or the reader's ctrl+b: the row says it moved.
  if (metadata.backgrounded === "limit" || metadata.backgrounded === "user") brief.backgrounded = metadata.backgrounded
  // Keep launch receipts separate from the kernel operation's own completion.
  if (tool === "subagent") {
    const launch = readLaunchStatus(metadata.status)
    if (Option.isSome(launch)) brief.status = launch.value
  }
  // A land (the work or orchestrate tool's) keeps the workspaces it pushed: the transcript shows them, and an
  // orchestrator lands from a cell.
  const land = decodeLand(metadata)
  if (Option.isSome(land)) {
    brief.action = "land"
    brief.landed = land.value.landed.slice(0, 20).map((each) => ({ path: cut(each.path, MAX_INPUT_CHARS) }))
  }
  // A candidate verify keeps its batch and units: the transcript shows them, and an orchestrator verifies from a cell.
  const verify = decodeVerify(metadata)
  if (Option.isSome(verify)) {
    brief.action = "verify"
    brief.batch = cut(verify.value.batch, MAX_INPUT_CHARS)
    brief.units = verify.value.units.slice(0, 20).map((unit) => cut(unit, MAX_INPUT_CHARS))
  }
  if (Array.isArray(metadata.files))
    brief.files = metadata.files.slice(0, 20).flatMap((file) => {
      if (!isRecord(file)) return []
      const kept: Record<string, unknown> = {}
      for (const key of ["relativePath", "file", "filePath", "additions", "deletions"] as const)
        if (typeof file[key] === "string" || typeof file[key] === "number") kept[key] = file[key]
      if (typeof file.patch === "string") kept.patch = cut(file.patch, MAX_PATCH_CHARS)
      return [kept]
    })
  return Object.keys(brief).length > 0 ? brief : undefined
}

const messageOf = (error: unknown): string => {
  if (isRecord(error) && typeof error.message === "string") return error.message
  return String(error)
}

/** The metadata key of how the cell's calls overlapped, kept when it made two or more. */
export const CONCURRENCY_KEY = "concurrency"

/** When one call ran, in epoch ms (to the nanosecond) by the Effect clock; no `end` while it runs. */
export interface Span {
  readonly start: number
  readonly end: Option.Option<number>
}

/** Now, in epoch ms to the nanosecond, so calls made one after another rarely share an instant. */
const clockMs = Effect.map(Clock.currentTimeNanos, (nanos) => Number(nanos) / 1_000_000)

const MetadataWithRecords = Schema.Struct({
  record: Schema.optionalKey(Schema.Json),
  records: Schema.optionalKey(Schema.Array(Schema.Json)),
})
const decodeMetadataRecords = Schema.decodeUnknownOption(MetadataWithRecords)

const SubagentLaunchInput = Schema.Struct({
  agent: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  step: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
const decodeSubagentInput = Schema.decodeUnknownOption(SubagentLaunchInput)

/** The start's step as its record keeps it (mods/log-view record.ts `SubagentStartRecord`): the role it runs as filled in. */
const StartStep = Schema.Struct({ role: Schema.Literals(["implementor", "verifier"]), run: Schema.String, unit: Schema.String, round: Schema.Number })
const decodeStartStep = Schema.decodeUnknownOption(StartStep)

const SubagentLaunchMeta = Schema.Struct({
  sessionID: Schema.String,
  status: Schema.optionalKey(Schema.Json),
})
const decodeSubagentMeta = Schema.decodeUnknownOption(SubagentLaunchMeta)

const SubagentStartRecord = Schema.Struct({
  v: Schema.Literal(1),
  t: Schema.Literal("subagent.start"),
  childID: Schema.String,
  agent: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  step: Schema.optionalKey(StartStep),
  status: Schema.optionalKey(Schema.String),
})
type SubagentStartRecord = typeof SubagentStartRecord.Type

const subagentStartOf = (
  input: Option.Option<Schema.Json>,
  outcome: Outcome,
): Option.Option<SubagentStartRecord> =>
  Option.map(decodeSubagentMeta(outcome.metadata), (meta) => {
    const parsedInput = Option.flatMap(input, decodeSubagentInput)
    const base: SubagentStartRecord = { v: 1, t: "subagent.start", childID: meta.sessionID }
    const withAgent = Option.match(Option.flatMap(parsedInput, (v) => Option.fromUndefinedOr(v.agent)), {
      onNone: () => base,
      onSome: (agent): SubagentStartRecord => ({ ...base, agent }),
    })
    const withDesc = Option.match(Option.flatMap(parsedInput, (v) => Option.fromUndefinedOr(v.description)), {
      onNone: () => withAgent,
      onSome: (description): SubagentStartRecord => ({ ...withAgent, description }),
    })
    const withStep = Option.match(Option.flatMap(parsedInput, ({ agent, step }) => decodeStartStep({ role: agent, ...step })), {
      onNone: () => withDesc,
      onSome: (step): SubagentStartRecord => ({ ...withDesc, step }),
    })
    return Option.match(readLaunchStatus(meta.status), {
      onNone: () => withStep,
      onSome: (status): SubagentStartRecord => ({ ...withStep, status }),
    })
  })

const explicitRecordsOf = (outcome: Outcome): { readonly items: ReadonlyArray<Schema.Json>; readonly hasSingle: boolean } =>
  Option.match(decodeMetadataRecords(outcome.metadata), {
    onNone: () => ({ items: [], hasSingle: false }),
    onSome: (parsed) => {
      const single = Option.fromUndefinedOr(parsed.record)
      const batch = Option.getOrElse(Option.fromUndefinedOr(parsed.records), (): ReadonlyArray<Schema.Json> => [])
      return {
        items: [...Option.toArray(single), ...batch],
        hasSingle: Option.isSome(single),
      }
    },
  })

const recordsFrom = (tool: string, input: Option.Option<Schema.Json>, outcome: Outcome): ReadonlyArray<Schema.Json> => {
  const { items, hasSingle } = explicitRecordsOf(outcome)
  if (tool !== "subagent" || hasSingle) return items
  return [...items, ...Option.toArray(subagentStartOf(input, outcome))]
}

const decodeInputJson = Schema.decodeUnknownOption(Schema.Json)

/** A kernel call's metadata: its operations, how many were dropped, for two or more calls how they overlapped, and uncapped log records; empty when the cell called no tool. */
export type Metadata = {
  [OPERATIONS_KEY]?: ReadonlyArray<Operation>
  dropped?: number
  [CONCURRENCY_KEY]?: Concurrency
  [RECORDS_KEY]?: ReadonlyArray<Schema.Json>
}

/** How a cell's calls overlapped: how many it made, and the most that ran at once. */
export interface Concurrency {
  readonly calls: number
  readonly maxInFlight: number
}

/**
 * The most spans open at one instant. A span that ends as another starts does
 * not overlap it; a span that ends as it starts still counts for itself.
 */
export const concurrencyOf = (spans: ReadonlyArray<Span>): Concurrency => {
  const edges = spans.flatMap((span) => {
    const end = Option.getOrElse(span.end, () => Number.POSITIVE_INFINITY)
    // At one instant ends come first, starts next, then the ends of spans that took no time.
    return [
      { at: span.start, step: 1, order: 1 },
      { at: end, step: -1, order: 2 * Number(end === span.start) },
    ]
  })
  edges.sort((left, right) => left.at - right.at || left.order - right.order)
  let now = 0
  let most = 0
  for (const edge of edges) {
    now += edge.step
    most = Math.max(most, now)
  }
  return { calls: spans.length, maxInFlight: most }
}

/** What a cut writes on a call still running: `→ h…` and its handle for one kept as a handle, "may have run" for one stopped. */
export interface CutMark {
  readonly output: string
  readonly handle: Option.Option<string>
}

/** One kernel call's record of its operations. */
export interface Journal {
  /** Runs `run` as the tool call `tool(input)`, recording its start and how it ended; `handle` is the one it would be kept as. */
  readonly around: <A extends Outcome, E, R>(tool: string, input: unknown, run: Effect.Effect<A, E, R>, handle?: string) => Effect.Effect<A, E, R>
  /**
   * The call that would be kept as `handle` runs past its hold and is kept as it: marked `→ h…` with its handle, as a
   * cut marks one, so its end after the cell closed is its handle's (`settled`).
   */
  readonly kept: (handle: string) => Effect.Effect<void>
  /** The record as the call's metadata; empty when the cell called no tool. */
  readonly metadata: () => Metadata
  /** When each call ran, in the order they started: every call, past `MAX_OPERATIONS` too. */
  readonly spans: () => ReadonlyArray<Span>
  /**
   * The cell was cut: each call still running, in the order made, takes the next of `marks` (`→ h…` for one kept
   * as a handle, "may have run" for one stopped), and nothing it does later writes to this call.
   */
  readonly cut: (marks: ReadonlyArray<CutMark>) => Effect.Effect<void>
  /**
   * How a call a cut kept as `handle` ended, recorded as this call's record would have it (completed with its
   * metadata, or failed); none while it runs. Its handle's settle carries it, the one end of every kept call.
   */
  readonly settled: (handle: string) => Option.Option<Operation>
  /** Ends publishing: the call is about to settle. */
  readonly close: Effect.Effect<void>
}

/** A journal that records nothing: a call whose host shows no transcript. */
export const silent: Journal = {
  around: (_tool, _input, run) => run,
  kept: () => Effect.void,
  metadata: () => ({}),
  spans: () => [],
  cut: () => Effect.void,
  settled: () => Option.none(),
  close: Effect.void,
}

/**
 * A journal that publishes the whole record through `publish` after each
 * change, while it is open. A publish that fails is ignored: the record is a
 * view, never a reason to fail a tool call.
 */
export const journal = (publish: (metadata: Record<string, unknown>) => Effect.Effect<void>): Journal => {
  const operations: Array<Operation> = []
  const spans: Array<Span> = []
  const records: Array<Schema.Json> = []
  /** The ends of the calls a cut kept as handles, by handle. */
  const late = new Map<string, Operation>()
  /** Each recorded call's index, by the handle it would be kept as. */
  const indexOf = new Map<string, number>()
  let dropped = 0
  let open = true
  const metadata = (): Metadata => {
    if (operations.length === 0 && dropped === 0 && records.length === 0) return {}
    const kept: Metadata = { [OPERATIONS_KEY]: [...operations] }
    if (dropped > 0) kept.dropped = dropped
    if (spans.length > 1) kept[CONCURRENCY_KEY] = concurrencyOf(spans)
    if (records.length > 0) kept[RECORDS_KEY] = [...records]
    return kept
  }
  const published = Effect.suspend(() => (open ? publish(metadata()).pipe(Effect.ignoreCause) : Effect.void))
  const settle = (index: number, operation: Operation) =>
    Effect.suspend(() => {
      // A call that ends after its cell closed (one a cut kept running) writes nothing to it: its handle's settle
      // carries its end.
      const kept = Option.flatMap(Arr.get(operations, index), (was) => Option.fromUndefinedOr(was.handle))
      if (index >= 0 && open) operations[index] = operation
      for (const handle of Option.toArray(Option.filter(kept, () => !open))) late.set(handle, { ...operation, handle })
      return published
    })
  return {
    around: (tool, input, run, handle) =>
      Effect.flatMap(clockMs, (start) => {
        const started: Operation = { tool, status: "running", input: briefInput(tool, input) }
        const index = operations.length < MAX_OPERATIONS ? operations.push(started) - 1 : -1
        if (index < 0) dropped++
        for (const id of Option.toArray(Option.fromUndefinedOr(handle))) indexOf.set(id, index)
        const span = spans.push({ start, end: Option.none() }) - 1
        const ended = Effect.map(clockMs, (end) => {
          spans[span] = { start, end: Option.some(end) }
        })
        return published.pipe(
          Effect.andThen(Effect.ensuring(run, ended)),
          Effect.tap((result) => {
            const output = textOf(result.content)
            const kept = briefMetadata(tool, result.metadata)
            if (open) {
              for (const item of recordsFrom(tool, decodeInputJson(input), result)) {
                records.push(item)
              }
            }
            return settle(index, {
              ...started,
              status: "completed",
              ...(output === "" ? {} : { output: cut(output, MAX_OUTPUT_CHARS) }),
              ...(kept === undefined ? {} : { metadata: kept }),
            })
          }),
          Effect.tapError((error) => settle(index, { ...started, status: "error", error: cut(messageOf(error), MAX_OUTPUT_CHARS) })),
        )
      }),
    metadata,
    spans: () => [...spans],
    cut: (marks) =>
      Effect.suspend(() => {
        let next = 0
        for (const [index, operation] of operations.entries()) {
          if (operation.status !== "running") continue
          for (const mark of Option.toArray(Arr.get(marks, next)))
            operations[index] = { ...operation, output: mark.output, ...Option.match(mark.handle, { onNone: () => ({}), onSome: (handle) => ({ handle }) }) }
          next++
        }
        return published.pipe(Effect.andThen(Effect.sync(() => void (open = false))))
      }),
    kept: (handle) =>
      Effect.suspend(() => {
        const index = Option.getOrElse(Option.fromUndefinedOr(indexOf.get(handle)), () => -1)
        const operation = Arr.get(operations, index)
        if (!open || Option.isNone(operation) || operation.value.status !== "running") return Effect.void
        operations[index] = { ...operation.value, output: `→ ${handle}`, handle }
        return published
      }),
    settled: (handle) => Option.fromUndefinedOr(late.get(handle)),
    close: Effect.sync(() => {
      open = false
    }),
  }
}
