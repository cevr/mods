// An automation store held in memory, scheduled on the Effect clock as OpenCode's is (pin a315cb00,
// packages/core/src/automation.ts): an `at` row runs once at its instant and is then done; an `every` row runs one
// period after its creation and then on its phase, skipping the slots it missed, and may not be under 15 s; a time in
// the past is refused. The rows outlive a server; they run only while one is attached (a server runs), each due row
// in due order at a tick, and a row that came due meanwhile runs at the next attach. The model's tests use it.
import { Array as Arr, Deferred, Duration, Effect, Fiber, Layer, Option, Order } from "effect"
import { Automations, type Row, RowRefused, type RowRun, type RowSpec } from "../service.ts"

/** The pin's `MIN_CODE_INTERVAL`: an `every` code row's floor, ms. */
export const MIN_EVERY_MS = 15_000
/** The pin's `MAX_SLEEP`: the loop reads the rows at least this often, ms. */
const MAX_SLEEP_MS = 30_000

export interface MemoryRow {
  readonly id: string
  readonly spec: RowSpec
  readonly active: boolean
  readonly dueAt: Option.Option<number>
  readonly runs: number
  /** What its last run answered. */
  readonly output: Option.Option<string>
}

export interface MemoryRows {
  readonly rows: Map<string, MemoryRow>
  /** Every run, in order: the row, what it ran, for which wake, and when. */
  readonly ran: Array<{ readonly row: string; readonly run: RowRun; readonly wake: string; readonly at: number }>
  minted: number
}

export const empty = (): MemoryRows => ({ rows: new Map(), ran: [], minted: 0 })

const byDue = Order.combine(
  Order.mapInput(Order.Number, (row: MemoryRow) => Option.getOrElse(row.dueAt, () => 0)),
  Order.mapInput(Order.String, (row: MemoryRow) => row.id),
)

/** A new row's first due time: an `at` row's instant, an `every` row's one period after `now`. */
const firstDue = (trigger: RowSpec["trigger"], now: number) => {
  if (trigger.type === "at") return trigger.at
  return now + trigger.seconds * 1000
}

/** The row as the store lists it. */
const listed = (row: MemoryRow): Row => ({ id: row.id, sessionID: row.spec.sessionID, wake: row.spec.wake, run: row.spec.run, active: row.active, dueAt: row.dueAt })

export const layer = (memory: MemoryRows) =>
  Layer.sync(Automations, () => {
    const bell = { ring: Option.none<Deferred.Deferred<void>>() }
    const ring = Effect.suspend(() => Option.match(bell.ring, { onNone: () => Effect.void, onSome: (deferred) => Deferred.succeed(deferred, void 0).pipe(Effect.asVoid) }))

    /** The schedule after a run that ended at `ended`: an `at` row is done; an `every` row keeps its phase. */
    const advanced = (row: MemoryRow, ended: number, output: string): MemoryRow => {
      const trigger = row.spec.trigger
      if (trigger.type === "at") return { ...row, active: false, dueAt: Option.none(), runs: row.runs + 1, output: Option.some(output) }
      const every = trigger.seconds * 1000
      const due = Option.getOrElse(row.dueAt, () => ended)
      return { ...row, dueAt: Option.some(due + (Math.floor((ended - due) / every) + 1) * every), runs: row.runs + 1, output: Option.some(output) }
    }

    /** One tick: every active row due now, in due order, each read again before it runs. */
    const tick = (run: (row: string, run: RowRun, wake: string) => Effect.Effect<string>) =>
      Effect.gen(function* () {
        const from = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
        const due = Arr.sort([...memory.rows.values()].filter((row) => row.active && Option.exists(row.dueAt, (at) => at <= from)), byDue)
        for (const { id } of due) {
          const found = Option.filter(Option.fromUndefinedOr(memory.rows.get(id)), (each) => each.active)
          if (Option.isNone(found)) continue
          const row = found.value
          memory.ran.push({ row: id, run: row.spec.run, wake: row.spec.wake, at: from })
          const output = yield* run(id, row.spec.run, row.spec.wake).pipe(Effect.catchCause((cause) => Effect.succeed(`failed: ${String(cause)}`)))
          const ended = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
          // A row removed while it ran stays removed.
          Option.map(Option.fromUndefinedOr(memory.rows.get(id)), (after) => memory.rows.set(id, advanced(after, ended, output)))
        }
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
        const next = [...memory.rows.values()].flatMap((row) => Option.toArray(Option.filter(row.dueAt, () => row.active)))
        return Math.max(0, Math.min(MAX_SLEEP_MS, ...next.map((at) => at - now)))
      })

    const loop = (run: (row: string, run: RowRun, wake: string) => Effect.Effect<string>) =>
      Effect.forever(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<void>()
          bell.ring = Option.some(deferred)
          const wait = yield* tick(run)
          if (wait > 0) yield* Deferred.await(deferred).pipe(Effect.timeoutOption(Duration.millis(wait)))
        }),
      )

    return Automations.of({
      create: (spec) =>
        Effect.gen(function* () {
          const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
          const trigger = spec.trigger
          if (trigger.type === "every" && trigger.seconds * 1000 < MIN_EVERY_MS) return yield* new RowRefused({ message: "every must be at least 15 seconds" })
          if (trigger.type === "at" && trigger.at <= now) return yield* new RowRefused({ message: `Time is in the past: ${trigger.at}` })
          memory.minted += 1
          const id = `aut_${String(memory.minted).padStart(6, "0")}`
          const dueAt = firstDue(trigger, now)
          memory.rows.set(id, { id, spec, active: true, dueAt: Option.some(dueAt), runs: 0, output: Option.none() })
          yield* ring
          return id
        }),
      list: (sessionID) =>
        Effect.sync(() =>
          [...memory.rows.values()].flatMap((row) =>
            Option.toArray(Option.map(Option.liftPredicate(row, (each) => Option.match(sessionID, { onNone: () => true, onSome: (id) => each.spec.sessionID === id })), listed)),
          ),
        ),
      remove: (id) => Effect.sync(() => void memory.rows.delete(id)),
      attach: (run) =>
        Effect.forkScoped(loop(run)).pipe(
          Effect.tap((fiber) => Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.andThen(Effect.sync(() => void (bell.ring = Option.none())))))),
          Effect.asVoid,
        ),
    })
  })
