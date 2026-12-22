// The host's ledger in memory: the double the laws hold to the binary's contract (laws.ts `ledgerStoreLaws`). It applies
// each write as schema 8 does: a command id once (the same payload again is a no-op, another payload is refused), a
// session's fields merged by rev, a unit opened once, planned, receipted, accepted only on a passing receipt of each
// kind it requires at the head, and seen landed; a session's first end moves the unit its row names in a run. A refused write is logged and dropped, as the process's is.
import { Array as Arr, Clock, DateTime, Effect, Layer, Match, Option, Order, Ref, Schema } from "effect"
import { ALREADY, callOf, commandOf, type LedgerWrite, passes, type Phase, type PlanStep, Refusal, refusalLine, type SessionFields, type SessionRow, stepRootsIn, type UnitRow } from "../ledger-store.ts"
import { LedgerStore } from "../service.ts"

type Field = Exclude<keyof SessionFields, "harness">
const FIELDS: ReadonlyArray<Field> = ["repo", "run", "unit", "role", "round", "parent", "agent", "model", "host", "started", "ended", "outcome", "verdict", "file", "head"]

interface Kept {
  readonly values: Readonly<Partial<Record<Field, string | number>>>
  readonly revs: Readonly<Partial<Record<Field, number>>>
  readonly firstStart: Option.Option<string>
}

interface Unit {
  readonly row: UnitRow
  readonly requires: ReadonlyArray<string>
}

interface Receipt {
  readonly key: string
  readonly kind: string
  readonly head: string
  readonly exitCode: number
}

interface State {
  readonly commands: ReadonlyMap<string, string>
  readonly sessions: ReadonlyMap<string, Kept>
  readonly units: ReadonlyMap<string, Unit>
  readonly receipts: ReadonlyArray<Receipt>
  readonly events: ReadonlySet<string>
  /** Each unit's plans, by unit key, in the order they were accepted. */
  readonly plans: ReadonlyMap<string, ReadonlyArray<PlanStep>>
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const EMPTY: State = { commands: new Map(), sessions: new Map(), units: new Map(), receipts: [], events: new Set(), plans: new Map() }

const refused = (tag: string, detail: Omit<Refusal, "_tag">) => ({ refused: Refusal.make({ _tag: tag, ...detail }) }) as const
type Applied = State | ReturnType<typeof refused>

/** A field of a report merged in: a newer rev wins, an equal one with the greater value. */
const merged = (kept: Kept, rev: number, fields: SessionFields): Kept => {
  const values: Partial<Record<Field, string | number>> = { ...kept.values }
  const revs: Partial<Record<Field, number>> = { ...kept.revs }
  for (const field of FIELDS) {
    const said = Option.fromUndefinedOr(fields[field])
    const was = Option.getOrElse(Option.fromUndefinedOr(revs[field]), () => 0)
    const value = Option.fromUndefinedOr(values[field])
    const wins = Option.exists(said, (now) => rev > was || (rev === was && Option.match(value, { onNone: () => true, onSome: (before) => String(now) > String(before) })))
    if (!wins) continue
    values[field] = Option.getOrThrow(said)
    revs[field] = rev
  }
  const started = Option.fromUndefinedOr(fields.started)
  const firstStart = Option.match(kept.firstStart, { onNone: () => started, onSome: (first) => Option.some(Option.match(started, { onNone: () => first, onSome: (now) => Option.getOrElse(Arr.head([first, now].toSorted()), () => first) })) })
  return { values, revs, firstStart }
}

const text = (kept: Kept, field: Field): Option.Option<string> => Option.map(Option.fromUndefinedOr(kept.values[field]), String)

const rowOf = (id: string, kept: Kept): SessionRow => ({
  id,
  repo: text(kept, "repo"),
  run: text(kept, "run"),
  unit: text(kept, "unit"),
  role: text(kept, "role"),
  round: Option.map(Option.fromUndefinedOr(kept.values.round), Number),
  parent: text(kept, "parent"),
  agent: text(kept, "agent"),
  model: text(kept, "model"),
  started: text(kept, "started"),
  ended: text(kept, "ended"),
  firstStart: kept.firstStart,
  outcome: text(kept, "outcome"),
  verdict: text(kept, "verdict"),
  host: text(kept, "host"),
})

/** Oldest first start first, then by id. */
const byStart = Order.combine(
  Order.mapInput(Order.String, (row: SessionRow) => Option.getOrElse(Option.orElse(row.firstStart, () => row.started), () => "")),
  Order.mapInput(Order.String, (row: SessionRow) => row.id),
)

const unitKey = (write: { readonly repo: string; readonly run: string; readonly unit: string }) => `${write.repo}/${write.run}/${write.unit}`

const withUnit = (state: State, write: { readonly repo: string; readonly run: string; readonly unit: string }, change: (unit: Unit) => Unit | ReturnType<typeof refused>): Applied =>
  Option.match(Option.fromUndefinedOr(state.units.get(unitKey(write))), {
    onNone: () => refused("NotFound", {kind: "unit", id: unitKey(write) }),
    onSome: (unit) => {
      const next = change(unit)
      if ("refused" in next) return next
      return { ...state, units: new Map(state.units).set(unitKey(write), next) }
    },
  })

/** Whether every kind a unit requires has its latest receipt at `head` passing. */
const verified = (state: State, unit: Unit, head: string) =>
  unit.requires.every((kind) => {
    const latest = Arr.findLast(state.receipts, (receipt) => receipt.key === unitKey({ repo: unit.row.repo, run: unit.row.run, unit: unit.row.id }) && receipt.kind === kind && receipt.head === head)
    return Option.exists(latest, (receipt) => receipt.exitCode === 0)
  })

/** The phase the binary gives a session's unit at its end, by its verdict. */
const endPhase = (verdict: Option.Option<string>): Phase =>
  Match.value(Option.getOrElse(verdict, () => "")).pipe(
    Match.when("ready", (): Phase => "verify"),
    Match.when("changes", (): Phase => "implement"),
    Match.orElse((): Phase => "waiting"),
  )

/** The units after a report: the first end of a session whose row names a run moves its unit, as the binary does. */
const unitsAfter = (state: State, before: Kept, after: Kept, now: string): State["units"] => {
  const first = "ended" in after.values && !("ended" in before.values)
  const key = Option.map(Option.all({ repo: text(after, "repo"), run: text(after, "run"), unit: text(after, "unit") }), unitKey)
  const found = Option.filter(Option.flatMap(key, (id) => Option.map(Option.fromUndefinedOr(state.units.get(id)), (unit) => ({ id, unit }))), () => first)
  return Option.match(Option.filter(found, ({ unit }) => ["open", "accepted"].includes(unit.row.status)), {
    onNone: () => state.units,
    onSome: ({ id, unit }) => {
      const round = Math.max(unit.row.round, Option.getOrElse(Option.map(text(after, "round"), Number), () => 0))
      return new Map(state.units).set(id, { ...unit, row: { ...unit.row, phase: endPhase(text(after, "verdict")), round, updatedAt: now } })
    },
  })
}

const apply = (state: State, write: LedgerWrite, now: string): Applied =>
  Match.value(write).pipe(
    Match.tagsExhaustive({
      SessionReport: (report): Applied => {
        const kept = Option.getOrElse(Option.fromUndefinedOr(state.sessions.get(report.session)), (): Kept => ({ values: {}, revs: {}, firstStart: Option.none() }))
        const next = merged(kept, report.rev, report.fields)
        return { ...state, units: unitsAfter(state, kept, next, now), sessions: new Map(state.sessions).set(report.session, next) }
      },
      EventRecord: (event): Applied => {
        if (state.events.has(event.sourceKey)) return refused("AlreadyExists", { kind: "event", id: event.sourceKey })
        return { ...state, events: new Set([...state.events, event.sourceKey]) }
      },
      UnitOpen: (open): Applied => {
        if (open.requires.length === 0) return refused("InvalidInput", { field: "requires", why: "a unit requires at least one receipt kind" })
        if (state.units.has(unitKey(open))) return refused("AlreadyExists", { kind: "unit", id: unitKey(open) })
        const unit: Unit = { row: { repo: open.repo, run: open.run, id: open.unit, status: "open", phase: "new", round: 0, head: Option.none(), landed: Option.none(), lane: open.lane, branch: open.branch, updatedAt: now }, requires: open.requires }
        return { ...state, units: new Map(state.units).set(unitKey(open), unit) }
      },
      UnitPlan: (plan): Applied =>
        withUnit(state, plan, (unit) => ({ ...unit, row: { ...unit.row, phase: Option.getOrElse(plan.phase, () => unit.row.phase), round: Option.getOrElse(plan.round, () => unit.row.round), updatedAt: now } })),
      ReceiptRecord: (receipt): Applied => {
        if (!state.units.has(unitKey(receipt))) return refused("NotFound", { kind: "unit", id: unitKey(receipt) })
        return { ...state, receipts: [...state.receipts, { key: unitKey(receipt), kind: receipt.kind, head: receipt.head, exitCode: receipt.exitCode }] }
      },
      UnitAccept: (accept): Applied =>
        withUnit(state, accept, (unit) => {
          if (!verified(state, unit, accept.head)) return refused("Unverified", { id: unitKey(accept) })
          return { ...unit, row: { ...unit.row, status: "accepted", head: Option.some(accept.head), updatedAt: now } }
        }),
      UnitLandedObserved: (landed): Applied =>
        withUnit(state, landed, (unit) => ({ ...unit, row: { ...unit.row, status: "landed", head: Option.some(landed.head), landed: Option.some(Option.getOrElse(landed.commit, () => landed.head)), updatedAt: now } })),
      // Another command of the binary's: none of the rows this double reads, so only its command id is kept (`once`).
      Call: (): Applied => state,
    }),
  )

/** A write applied once by its command id: the same payload again is a no-op, another payload is refused. */
const once = (state: State, write: LedgerWrite, now: string): Applied => {
  const payload = `${write._tag} ${encodeJson({ ...callOf(write).args, commandID: "" })}`
  const id = commandOf(write)
  const seen = Option.fromUndefinedOr(state.commands.get(id))
  if (Option.contains(seen, payload)) return state
  if (Option.isSome(seen)) return refused("CommandReused", { id })
  const next = apply(state, write, now)
  if ("refused" in next) return next
  const commands = new Map(next.commands).set(id, payload)
  if (write._tag !== "UnitPlan") return { ...next, commands }
  const before = Option.getOrElse(Option.fromUndefinedOr(next.plans.get(unitKey(write))), (): ReadonlyArray<PlanStep> => [])
  return { ...next, commands, plans: new Map(next.plans).set(unitKey(write), [...before, { commandId: id, phase: write.phase, round: write.round }]) }
}

/** A ledger's memory, to keep across a plugin's restarts as the host's one file is (`layerOn`). */
export type Memory = Ref.Ref<State>

/** A ledger's memory, empty. */
export const empty = (): Memory => Ref.makeUnsafe(EMPTY)

/** The store over `state`: every write applied to it, every read from it. */
const storeOn = (state: Memory) => {
  const write = Effect.fn("MemoryLedgerStore.write")(function* (writes: ReadonlyArray<LedgerWrite>) {
    for (const each of writes) {
      const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)).replace(/\.\d+Z$/, "Z")
      const outcome = yield* Ref.modify(state, (was): readonly [Option.Option<Refusal>, State] => {
        const next = once(was, each, now)
        if ("refused" in next) return [Option.some(next.refused), was]
        return [Option.none(), next]
      })
      yield* Effect.forEach(Option.toArray(Option.filter(outcome, (refusal) => !ALREADY.includes(refusal._tag))), (refusal) =>
        Effect.logWarning("orchestrate: the ledger refused a write").pipe(Effect.annotateLogs({ command: commandOf(each), refusal: refusalLine(refusal) })),
      )
    }
  })
  const units = (repo: string) => Effect.map(Ref.get(state), (now) => [...now.units.values()].flatMap((unit) => Option.toArray(Option.liftPredicate(unit.row, (row) => row.repo === repo))))
  return LedgerStore.of({
    write,
    settled: Effect.void,
    sessions: (filter) => Effect.map(Ref.get(state), (now) => [...now.sessions].flatMap(([id, kept]) => Option.toArray(Option.liftPredicate(rowOf(id, kept), (row) => passes(filter, row)))).toSorted(byStart)),
    plans: (key) => Effect.map(Ref.get(state), (now) => Option.getOrElse(Option.fromUndefinedOr(now.plans.get(unitKey(key))), (): ReadonlyArray<PlanStep> => [])),
    units,
    // In the plugin's own process: a write lands as it is taken, so its rows are read at once.
    unitsNow: units,
    down: Effect.succeedNone,
    costs: Effect.succeed(""),
    hostSessions: (filter) => Effect.map(Ref.get(state), (now) => [...now.sessions].flatMap(([id, kept]) => Option.toArray(Option.liftPredicate(rowOf(id, kept), (row) => passes(filter, row)))).toSorted(byStart)),
    stepRoots: Effect.map(Ref.get(state), (now) => stepRootsIn([...now.sessions].map(([id, kept]) => rowOf(id, kept)))),
    lead: Effect.void,
  })
}

/** The store over `memory`, which outlives the layer: what a plugin restarted on one world reads again. */
export const layerOn = (memory: Memory) => Layer.sync(LedgerStore, () => storeOn(memory))

/** A store of its own, empty, for the layer's life. */
export const layer = Layer.effect(LedgerStore, Effect.map(Ref.make(EMPTY), storeOn))
