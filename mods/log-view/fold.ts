// Deterministic pure fold over CallRecords (S3 / plan §7.3).
//
// Projects structured call records into four state slices (units + verdicts,
// queues, questions, commitments) plus `unknown` for forward-compatible
// mixed-version tolerance. Pure and immutable: identical histories produce
// byte-identical canonical JSON, incremental `resume(fold(prefix), rest)`
// equals `fold(all)`, and disjoint cross-session histories commute.
import { Array as Arr, Match, Option, Order, Predicate, Record as Rec, Schema } from "effect"
import { CallRecord } from "./record.ts"

/** Structural RunTable matching `mods/status/run-table.ts`. */
export interface RunTable {
  readonly name: string
  readonly dir?: string
  readonly table: string
}

export const FoldUnit = Schema.Struct({
  run: Schema.String,
  id: Schema.String,
  status: Schema.String,
  phase: Schema.String,
  round: Schema.Number,
  head: Schema.String,
  landed: Schema.String,
  updatedAt: Schema.String,
})
export type FoldUnit = typeof FoldUnit.Type

export const FoldVerdict = Schema.Struct({
  round: Schema.Number,
  verdict: Schema.String,
})
export type FoldVerdict = typeof FoldVerdict.Type

export const FoldQueueItem = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  ask: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
})
export type FoldQueueItem = typeof FoldQueueItem.Type

export const FoldQuestion = Schema.Struct({
  id: Schema.String,
  session: Schema.String,
  question: Schema.String,
  status: Schema.Literals(["open", "answered", "dismissed", "withdrawn"]),
  assume: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
})
export type FoldQuestion = typeof FoldQuestion.Type

export const FoldCommitment = Schema.Struct({
  id: Schema.String,
  run: Schema.optionalKey(Schema.String),
  title: Schema.String,
  status: Schema.Literals(["open", "decided"]),
  reason: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
})
export type FoldCommitment = typeof FoldCommitment.Type

export const FoldStateSchema = Schema.Struct({
  units: Schema.Record(Schema.String, FoldUnit),
  verdicts: Schema.Record(Schema.String, FoldVerdict),
  queues: Schema.Record(Schema.String, Schema.Array(FoldQueueItem)),
  questions: Schema.Record(Schema.String, FoldQuestion),
  commitments: Schema.Record(Schema.String, FoldCommitment),
  unknown: Schema.Array(CallRecord),
})
export type FoldState = typeof FoldStateSchema.Type

/** Contravariant input shape accepted by `resume`, `canonicalJson`, and `statusTables` (omitted slices default to empty). */
export interface FoldStateInput {
  readonly units?: Readonly<Record<string, FoldUnit>>
  readonly verdicts?: Readonly<Record<string, FoldVerdict>>
  readonly queues?: Readonly<Record<string, ReadonlyArray<FoldQueueItem>>>
  readonly questions?: Readonly<Record<string, FoldQuestion>>
  readonly commitments?: Readonly<Record<string, FoldCommitment>>
  readonly unknown: ReadonlyArray<CallRecord>
}

const normalizeState = (input: FoldStateInput): FoldState => ({
  units: Option.getOrElse(Option.fromUndefinedOr(input.units), (): Readonly<Record<string, FoldUnit>> => ({})),
  verdicts: Option.getOrElse(Option.fromUndefinedOr(input.verdicts), (): Readonly<Record<string, FoldVerdict>> => ({})),
  queues: Option.getOrElse(
    Option.fromUndefinedOr(input.queues),
    (): Readonly<Record<string, ReadonlyArray<FoldQueueItem>>> => ({}),
  ),
  questions: Option.getOrElse(
    Option.fromUndefinedOr(input.questions),
    (): Readonly<Record<string, FoldQuestion>> => ({}),
  ),
  commitments: Option.getOrElse(
    Option.fromUndefinedOr(input.commitments),
    (): Readonly<Record<string, FoldCommitment>> => ({}),
  ),
  unknown: input.unknown,
})

/** Empty initial state for the log fold. */
export const EMPTY: FoldState = {
  units: {},
  verdicts: {},
  queues: {},
  questions: {},
  commitments: {},
  unknown: [],
}

const ACCEPTED_VERDICT = /^accepted\b/i

const unitKey = (run: string, unit: string): string => `${run}/${unit}`

const getUnit = (units: Readonly<Record<string, FoldUnit>>, key: string): Option.Option<FoldUnit> =>
  Option.fromUndefinedOr(units[key])

const setEntry = <A>(record: Readonly<Record<string, A>>, key: string, value: NoInfer<A>): Record<string, A> =>
  Rec.set(record, key, value)

// --- Input decoders per known (tool, action) ---

const LaneInput = Schema.Struct({ run: Schema.String, unit: Schema.String })
const StartInput = Schema.Struct({
  run: Schema.String,
  unit: Schema.String,
  role: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Number),
})
const HandBackInput = Schema.Struct({
  run: Schema.String,
  unit: Schema.String,
  role: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Number),
  state: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
})
const VerifyInput = Schema.Struct({
  run: Schema.String,
  units: Schema.optionalKey(Schema.Array(Schema.String)),
  unit: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Number),
})
const VerdictInput = Schema.Struct({
  run: Schema.String,
  units: Schema.optionalKey(Schema.Array(Schema.String)),
  unit: Schema.optionalKey(Schema.String),
  round: Schema.Number,
  verdict: Schema.String,
  head: Schema.optionalKey(Schema.String),
})
const LandInput = Schema.Struct({
  run: Schema.String,
  units: Schema.optionalKey(Schema.Array(Schema.String)),
  unit: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  pushed: Schema.optionalKey(Schema.String),
})

const QueueItemInput = Schema.Struct({
  id: Schema.String,
  text: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  state: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  ask: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
})
const QueueSetInput = Schema.Struct({
  session: Schema.optionalKey(Schema.String),
  items: Schema.Array(QueueItemInput),
})
const QueueRemoveInput = Schema.Struct({
  session: Schema.optionalKey(Schema.String),
  ids: Schema.Array(Schema.String),
})
const QueueAnswerInput = Schema.Struct({
  session: Schema.optionalKey(Schema.String),
  id: Schema.String,
  answer: Schema.String,
})

const QuestionAskInput = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  assume: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
})
const QuestionAnswerInput = Schema.Struct({
  id: Schema.String,
  answer: Schema.String,
})
const QuestionIdsInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  ids: Schema.optionalKey(Schema.Array(Schema.String)),
})

const CommitmentAddInput = Schema.Struct({
  run: Schema.optionalKey(Schema.String),
  parts: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
})
const CommitmentDecideInput = Schema.Struct({
  id: Schema.String,
  reason: Schema.optionalKey(Schema.String),
})

const decodeLane = Schema.decodeUnknownOption(LaneInput)
const decodeStart = Schema.decodeUnknownOption(StartInput)
const decodeHandBack = Schema.decodeUnknownOption(HandBackInput)
const decodeVerify = Schema.decodeUnknownOption(VerifyInput)
const decodeVerdict = Schema.decodeUnknownOption(VerdictInput)
const decodeLand = Schema.decodeUnknownOption(LandInput)
const decodeQueueSet = Schema.decodeUnknownOption(QueueSetInput)
const decodeQueueRemove = Schema.decodeUnknownOption(QueueRemoveInput)
const decodeQueueAnswer = Schema.decodeUnknownOption(QueueAnswerInput)
const decodeQuestionAsk = Schema.decodeUnknownOption(QuestionAskInput)
const decodeQuestionAnswer = Schema.decodeUnknownOption(QuestionAnswerInput)
const decodeQuestionIds = Schema.decodeUnknownOption(QuestionIdsInput)
const decodeCommitmentAdd = Schema.decodeUnknownOption(CommitmentAddInput)
const decodeCommitmentDecide = Schema.decodeUnknownOption(CommitmentDecideInput)

const unitIdsOf = (input: { readonly units?: ReadonlyArray<string>; readonly unit?: string }): ReadonlyArray<string> => {
  const list = Option.fromUndefinedOr(input.units)
  if (Option.isSome(list)) return list.value
  return Option.match(Option.fromUndefinedOr(input.unit), {
    onNone: () => [],
    onSome: (single) => [single],
  })
}

const normalizeQueueItem = (item: typeof QueueItemInput.Type): FoldQueueItem => {
  const text = Option.getOrElse(
    Option.orElse(Option.fromUndefinedOr(item.text), () => Option.fromUndefinedOr(item.title)),
    () => "",
  )
  const base: FoldQueueItem = { id: item.id, text, state: item.state }
  const withOwner = Option.match(Option.fromUndefinedOr(item.owner), {
    onNone: () => base,
    onSome: (owner): FoldQueueItem => ({ ...base, owner }),
  })
  const withAsk = Option.match(Option.fromUndefinedOr(item.ask), {
    onNone: () => withOwner,
    onSome: (ask): FoldQueueItem => ({ ...withOwner, ask }),
  })
  return Option.match(Option.fromUndefinedOr(item.answer), {
    onNone: () => withAsk,
    onSome: (answer): FoldQueueItem => ({ ...withAsk, answer }),
  })
}

// --- Per-tool slice handlers ---

const applyOrchestrate = (state: FoldState, record: CallRecord): Option.Option<FoldState> =>
  Match.value(record.what.action).pipe(
    Match.when("lane", () =>
      Option.map(decodeLane(record.input), (input): FoldState => {
        const key = unitKey(input.run, input.unit)
        const next: FoldUnit = {
          run: input.run,
          id: input.unit,
          status: "open",
          phase: "new",
          round: 0,
          head: "",
          landed: "",
          updatedAt: record.when,
        }
        return { ...state, units: setEntry(state.units, key, next) }
      }),
    ),
    Match.when("start", () =>
      Option.map(decodeStart(record.input), (input): FoldState => {
        const key = unitKey(input.run, input.unit)
        const prev = getUnit(state.units, key)
        const phase = Match.value(Option.getOrElse(Option.fromUndefinedOr(input.role), () => "implementor")).pipe(
          Match.when("verifier", () => "verify"),
          Match.orElse(() => "implement"),
        )
        const round = Option.getOrElse(Option.fromUndefinedOr(input.round), () =>
          Option.match(prev, { onNone: () => 1, onSome: (u) => u.round }),
        )
        const next: FoldUnit = {
          run: input.run,
          id: input.unit,
          status: "open",
          phase,
          round,
          head: Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
          landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
          updatedAt: record.when,
        }
        return { ...state, units: setEntry(state.units, key, next) }
      }),
    ),
    Match.when("hand-back", () =>
      Option.map(decodeHandBack(record.input), (input): FoldState => {
        const key = unitKey(input.run, input.unit)
        const prev = getUnit(state.units, key)
        const phase = Match.value(Option.getOrElse(Option.fromUndefinedOr(input.state), () => "ready")).pipe(
          Match.when("blocked", () => "blocked"),
          Match.orElse(() => "verify"),
        )
        const next: FoldUnit = {
          run: input.run,
          id: input.unit,
          status: "open",
          phase,
          round: Option.getOrElse(Option.fromUndefinedOr(input.round), () =>
            Option.match(prev, { onNone: () => 1, onSome: (u) => u.round }),
          ),
          head: Option.getOrElse(Option.fromUndefinedOr(input.head), () =>
            Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
          ),
          landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
          updatedAt: record.when,
        }
        return { ...state, units: setEntry(state.units, key, next) }
      }),
    ),
    Match.when("verify", () =>
      Option.map(decodeVerify(record.input), (input): FoldState => {
        let units = { ...state.units }
        for (const unit of unitIdsOf(input)) {
          const key = unitKey(input.run, unit)
          const prev = getUnit(units, key)
          units = setEntry(units, key, {
            run: input.run,
            id: unit,
            status: Option.match(prev, { onNone: () => "open", onSome: (u) => u.status }),
            phase: "verify",
            round: Option.getOrElse(Option.fromUndefinedOr(input.round), () =>
              Option.match(prev, { onNone: () => 1, onSome: (u) => u.round }),
            ),
            head: Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
            landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
            updatedAt: record.when,
          })
        }
        return { ...state, units }
      }),
    ),
    Match.when("verdict", () =>
      Option.map(decodeVerdict(record.input), (input): FoldState => {
        const accepted = ACCEPTED_VERDICT.test(input.verdict.trim())
        let units = { ...state.units }
        let verdicts = { ...state.verdicts }
        for (const unit of unitIdsOf(input)) {
          const key = unitKey(input.run, unit)
          const prev = getUnit(units, key)
          const prevVerdict = Option.fromUndefinedOr(verdicts[key])
          if (Option.isNone(prevVerdict) || input.round >= prevVerdict.value.round) {
            verdicts = setEntry(verdicts, key, { round: input.round, verdict: input.verdict })
          }
          let status = "open"
          let phase = "implement"
          let round = input.round + 1
          if (accepted) {
            status = "accepted"
            phase = "verify"
            round = input.round
          }
          units = setEntry(units, key, {
            run: input.run,
            id: unit,
            status,
            phase,
            round,
            head: Option.getOrElse(Option.fromUndefinedOr(input.head), () =>
              Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
            ),
            landed: Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
            updatedAt: record.when,
          })
        }
        return { ...state, units, verdicts }
      }),
    ),
    Match.when("land", () =>
      Option.map(decodeLand(record.input), (input): FoldState => {
        let units = { ...state.units }
        for (const unit of unitIdsOf(input)) {
          const key = unitKey(input.run, unit)
          const prev = getUnit(units, key)
          units = setEntry(units, key, {
            run: input.run,
            id: unit,
            status: "landed",
            phase: Option.match(prev, { onNone: () => "verify", onSome: (u) => u.phase }),
            round: Option.match(prev, { onNone: () => 1, onSome: (u) => u.round }),
            head: Option.getOrElse(Option.fromUndefinedOr(input.head), () =>
              Option.match(prev, { onNone: () => "", onSome: (u) => u.head }),
            ),
            landed: Option.getOrElse(Option.fromUndefinedOr(input.pushed), () =>
              Option.match(prev, { onNone: () => "", onSome: (u) => u.landed }),
            ),
            updatedAt: record.when,
          })
        }
        return { ...state, units }
      }),
    ),
    Match.orElse(() => Option.none()),
  )

const upsertQueueItems = (
  existing: ReadonlyArray<FoldQueueItem>,
  incoming: ReadonlyArray<FoldQueueItem>,
): ReadonlyArray<FoldQueueItem> => {
  const next = [...existing]
  for (const item of incoming) {
    const idx = next.findIndex((each) => each.id === item.id)
    if (idx >= 0) {
      next[idx] = item
    } else {
      next.push(item)
    }
  }
  return next
}

const applyQueue = (state: FoldState, record: CallRecord): Option.Option<FoldState> =>
  Match.value(record.what.action).pipe(
    Match.when("set", () =>
      Option.map(decodeQueueSet(record.input), (input): FoldState => {
        const session = Option.getOrElse(Option.fromUndefinedOr(input.session), () => record.who.session)
        return { ...state, queues: setEntry(state.queues, session, input.items.map(normalizeQueueItem)) }
      }),
    ),
    Match.when("upsert", () =>
      Option.map(decodeQueueSet(record.input), (input): FoldState => {
        const session = Option.getOrElse(Option.fromUndefinedOr(input.session), () => record.who.session)
        const existing = Option.getOrElse(Option.fromUndefinedOr(state.queues[session]), (): ReadonlyArray<FoldQueueItem> => [])
        return {
          ...state,
          queues: setEntry(state.queues, session, upsertQueueItems(existing, input.items.map(normalizeQueueItem))),
        }
      }),
    ),
    Match.when("remove", () =>
      Option.map(decodeQueueRemove(record.input), (input): FoldState => {
        const session = Option.getOrElse(Option.fromUndefinedOr(input.session), () => record.who.session)
        const drop = new Set(input.ids)
        const existing = Option.getOrElse(Option.fromUndefinedOr(state.queues[session]), (): ReadonlyArray<FoldQueueItem> => [])
        return {
          ...state,
          queues: setEntry(state.queues, session, existing.filter((item) => !drop.has(item.id))),
        }
      }),
    ),
    Match.when("answer", () =>
      Option.map(decodeQueueAnswer(record.input), (input): FoldState => {
        const session = Option.getOrElse(Option.fromUndefinedOr(input.session), () => record.who.session)
        const existing = Option.getOrElse(Option.fromUndefinedOr(state.queues[session]), (): ReadonlyArray<FoldQueueItem> => [])
        const updated = existing.map((item) => {
          if (item.id !== input.id) return item
          return { ...item, answer: input.answer }
        })
        return { ...state, queues: setEntry(state.queues, session, updated) }
      }),
    ),
    Match.orElse(() => Option.none()),
  )

const targetIdsOf = (input: typeof QuestionIdsInput.Type): ReadonlyArray<string> => {
  const list = Option.fromUndefinedOr(input.ids)
  if (Option.isSome(list)) return list.value
  return Option.match(Option.fromUndefinedOr(input.id), {
    onNone: () => [],
    onSome: (single) => [single],
  })
}

const markQuestions = (
  state: FoldState,
  ids: ReadonlyArray<string>,
  status: "dismissed" | "withdrawn",
  when: string,
  session: string,
): FoldState => {
  let questions = { ...state.questions }
  for (const id of ids) {
    const prev = Option.fromUndefinedOr(questions[id])
    const next: FoldQuestion = Option.match(prev, {
      onNone: () => ({ id, session, question: "", status, updatedAt: when }),
      onSome: (existing) => ({ ...existing, status, updatedAt: when }),
    })
    questions = setEntry(questions, id, next)
  }
  return { ...state, questions }
}

const applyQuestion = (state: FoldState, record: CallRecord): Option.Option<FoldState> =>
  Match.value(record.what.action).pipe(
    Match.when("ask", () =>
      Option.map(decodeQuestionAsk(record.input), (input): FoldState => {
        const session = Option.getOrElse(Option.fromUndefinedOr(input.session), () => record.who.session)
        const base: FoldQuestion = {
          id: input.id,
          session,
          question: input.question,
          status: "open",
          updatedAt: record.when,
        }
        const entry = Option.match(Option.fromUndefinedOr(input.assume), {
          onNone: () => base,
          onSome: (assume): FoldQuestion => ({ ...base, assume }),
        })
        return { ...state, questions: setEntry(state.questions, input.id, entry) }
      }),
    ),
    Match.when("answer", () =>
      Option.map(decodeQuestionAnswer(record.input), (input): FoldState => {
        const prev = Option.fromUndefinedOr(state.questions[input.id])
        const next: FoldQuestion = Option.match(prev, {
          onNone: () => ({
            id: input.id,
            session: record.who.session,
            question: "",
            status: "answered",
            answer: input.answer,
            updatedAt: record.when,
          }),
          onSome: (existing) => ({
            ...existing,
            status: "answered",
            answer: input.answer,
            updatedAt: record.when,
          }),
        })
        return { ...state, questions: setEntry(state.questions, input.id, next) }
      }),
    ),
    Match.when("dismiss", () =>
      Option.map(decodeQuestionIds(record.input), (input) =>
        markQuestions(state, targetIdsOf(input), "dismissed", record.when, record.who.session),
      ),
    ),
    Match.when("withdraw", () =>
      Option.map(decodeQuestionIds(record.input), (input) =>
        markQuestions(state, targetIdsOf(input), "withdrawn", record.when, record.who.session),
      ),
    ),
    Match.orElse(() => Option.none()),
  )

const applyCommitments = (state: FoldState, record: CallRecord): Option.Option<FoldState> =>
  Match.value(record.what.action).pipe(
    Match.when("add", () =>
      Option.map(decodeCommitmentAdd(record.input), (input): FoldState => {
        let commitments = { ...state.commitments }
        for (const part of input.parts) {
          const base: FoldCommitment = {
            id: part.id,
            title: part.title,
            status: "open",
            updatedAt: record.when,
          }
          const entry = Option.match(Option.fromUndefinedOr(input.run), {
            onNone: () => base,
            onSome: (run): FoldCommitment => ({ ...base, run }),
          })
          commitments = setEntry(commitments, part.id, entry)
        }
        return { ...state, commitments }
      }),
    ),
    Match.when("decide", () =>
      Option.map(decodeCommitmentDecide(record.input), (input): FoldState => {
        const prev = Option.fromUndefinedOr(state.commitments[input.id])
        const base: FoldCommitment = Option.match(prev, {
          onNone: () => ({ id: input.id, title: "", status: "decided", updatedAt: record.when }),
          onSome: (existing) => ({ ...existing, status: "decided", updatedAt: record.when }),
        })
        const next = Option.match(Option.fromUndefinedOr(input.reason), {
          onNone: () => base,
          onSome: (reason): FoldCommitment => ({ ...base, reason }),
        })
        return { ...state, commitments: setEntry(state.commitments, input.id, next) }
      }),
    ),
    Match.orElse(() => Option.none()),
  )

/** Folds one `CallRecord` into `state`. Unknown tool/action kinds are preserved in `state.unknown`. */
export const foldOne = (state: FoldState, record: CallRecord): FoldState => {
  const handled = Match.value(record.what.tool).pipe(
    Match.when("orchestrate", () => applyOrchestrate(state, record)),
    Match.when("queue", () => applyQueue(state, record)),
    Match.when("ask_user_async", () => applyQuestion(state, record)),
    Match.when("commitments", () => applyCommitments(state, record)),
    Match.orElse(() => Option.none()),
  )
  return Option.getOrElse(handled, (): FoldState => ({
    ...state,
    unknown: [...state.unknown, record],
  }))
}

/** Resumes folding `rest` from an existing `state` (the cursor law). */
export const resume = (state: FoldStateInput, rest: ReadonlyArray<CallRecord>): FoldState => {
  let current = normalizeState(state)
  for (const record of rest) {
    current = foldOne(current, record)
  }
  return current
}

/** Folds a complete record sequence from `EMPTY`. */
export const fold = (records: ReadonlyArray<CallRecord>): FoldState => resume(EMPTY, records)

// --- Canonical JSON serialization (recursive key sort for determinism & commutativity) ---

const encodeStateRaw = Schema.encodeSync(FoldStateSchema)
const decodeAsJson = Schema.decodeUnknownSync(Schema.Json)
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const sortJson = (value: Schema.Json): Schema.Json => {
  if (Predicate.isNull(value) || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value)) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(sortJson)
  }
  const entries = Arr.sort(
    Object.entries(value),
    Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key),
  )
  const sorted: Record<string, Schema.Json> = {}
  for (const [key, item] of entries) {
    sorted[key] = sortJson(item)
  }
  return sorted
}

/** Deterministic canonical JSON string of `state` (sorted keys at every depth). */
export const canonicalJson = (state: FoldStateInput): string =>
  encodeJsonString(sortJson(decodeAsJson(encodeStateRaw(normalizeState(state)))))

// --- Status table projection (parity with mods/status/ledger/run-tables.ts tablesFromRows) ---

interface TableRow {
  readonly unit: string
  readonly state: string
  readonly round: string
  readonly since: string
  readonly verdict: Option.Option<string>
}

const isShown = (unit: FoldUnit): boolean =>
  unit.status === "accepted" || (unit.status === "open" && unit.phase !== "new")

const unitStateOf = (unit: FoldUnit): string => {
  if (unit.status === "accepted") return "verify"
  return unit.phase
}

const unitVerdictOf = (unit: FoldUnit, recorded: Option.Option<FoldVerdict>): Option.Option<string> => {
  if (unit.status === "accepted") {
    const accepted = Option.filter(recorded, (each) => ACCEPTED_VERDICT.test(each.verdict.trim()))
    if (Option.isSome(accepted)) return Option.some(`${accepted.value.verdict} r${accepted.value.round}`)
    if (unit.round > 0) return Option.some(`accepted r${unit.round}`)
    return Option.some("accepted")
  }
  return Option.map(recorded, (each) => `${each.verdict} r${each.round}`)
}

const formatTable = (rows: ReadonlyArray<TableRow>): string => {
  const hasVerdict = rows.some((row) => Option.isSome(row.verdict))
  let header = "| Unit | State | Round | Since |"
  let rule = "| --- | --- | --- | --- |"
  if (hasVerdict) {
    header = "| Unit | State | Round | Since | Verdict |"
    rule = "| --- | --- | --- | --- | --- |"
  }
  const lines = rows.map((row) => {
    if (hasVerdict) {
      return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} | ${Option.getOrElse(row.verdict, () => "")} |`
    }
    return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} |`
  })
  return `${[header, rule, ...lines].join("\n")}\n`
}

/** Projects folded state into sorted `RunTable` entries matching `tablesFromRows`. */
export const statusTables = (state: FoldStateInput): ReadonlyArray<RunTable> => {
  const full = normalizeState(state)
  const shown = Object.values(full.units).filter(isShown)
  if (shown.length === 0) return []
  const grouped = new Map<string, Array<TableRow>>()
  for (const unit of shown) {
    const recorded = Option.fromUndefinedOr(full.verdicts[unitKey(unit.run, unit.id)])
    const row: TableRow = {
      unit: unit.id,
      state: unitStateOf(unit),
      round: String(unit.round),
      since: unit.updatedAt,
      verdict: unitVerdictOf(unit, recorded),
    }
    const existing = Option.fromUndefinedOr(grouped.get(unit.run))
    if (Option.isNone(existing)) {
      grouped.set(unit.run, [row])
    } else {
      existing.value.push(row)
    }
  }
  const byRun = Order.mapInput(Order.String, ([name]: readonly [string, Array<TableRow>]) => name)
  const byUnit = Order.mapInput(Order.String, (row: TableRow) => row.unit)
  return Arr.sort([...grouped.entries()], byRun).map(([name, rows]) => ({
    name,
    table: formatTable(Arr.sort(rows, byUnit)),
  }))
}

export { foldLogRecords } from "./lv2-fold.ts"
export { foldStores } from "./stores-fold.ts"
export { checkpointOfLog } from "./checkpoint.ts"
