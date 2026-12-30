// The merge queue of a constrained host (MergeQueue.tla): a landing and a verification run are one run. Units handed
// back join the open batch; the batch closes on `count` units, or `windowMs` after its first one, once no run is going;
// its one run merges, runs every line once and pushes what is green. What the run says of each unit goes on the ledger,
// and each unit it sends back is a letter to the root that queued it.
//
// This file holds the queue as data (one document of the repository's run, so a restart loses nothing), the words said
// of it, and `make`, which runs it. One host has one run at a time, whichever plugin copy runs it (`QueueLock`). A host
// that has a box for every run (`queue: false`) makes each call a batch at once, run beside the others.
import { Array as Arr, Cause, Clock, Context, Data, Effect, Match, Option, Schedule, Schema, Semaphore } from "effect"
import type { UnitRow } from "./ledger-store.ts"
import { REPOSITORY_RUN } from "./record.ts"
import { LedgerPlace, LedgerStore, LedgerUnavailable, RunDocs } from "./service.ts"
import { candidateBatchText, headMatches } from "./tools.ts"
import { verdictWrites } from "./unit-moves.ts"

// ── The option ──

const Positive = Schema.Int.check(Schema.isGreaterThan(0))

/** When a batch closes: at `count` units, or `windowMs` after its first. `false`: the host runs each call's batch in a box of its own. */
export const QueueOption = Schema.Union([Schema.Literal(false), Schema.Struct({ count: Positive, windowMs: Positive })])
export type QueueOption = typeof QueueOption.Type

/** The constrained host's numbers. */
export const QUEUE_DEFAULT: Exclude<QueueOption, false> = { count: 8, windowMs: 600_000 }

// ── The queue as its document holds it ──

/** A unit in a batch: the round and head it was handed back at, its lane and that lane's base, its law (none for one handed back before `hand_back` carried it), and the root that queued it. */
export const QueuedUnit = Schema.Struct({
  unit: Schema.String,
  run: Schema.String,
  round: Schema.Int,
  head: Schema.String,
  path: Schema.String,
  source: Schema.String,
  law: Schema.optionalKey(Schema.String),
  root: Schema.String,
  request: Schema.optionalKey(Schema.String),
})
export type QueuedUnit = typeof QueuedUnit.Type

/**
 * What a run said of a unit. `landed`: main holds it. `green`: every line is green on it, in a repository whose land
 * pushes nothing. `fallen`: it went back to its worker with `lines`. `gone`: the ledger no longer has it waiting at that
 * round (dropped, or sent back just before a restart), so the run left it alone.
 */
export const Outcome = Schema.Struct({
  unit: Schema.String,
  as: Schema.Literals(["landed", "green", "fallen", "gone"]),
  lines: Schema.Array(Schema.String),
})
export type Outcome = typeof Outcome.Type

/** The commit a repository's units were green on, main's head under it, and what was pushed. */
export const Candidate = Schema.Struct({ source: Schema.String, base: Schema.String, head: Schema.String, pushed: Schema.optionalKey(Schema.String) })
export type Candidate = typeof Candidate.Type

/** A line that ran: its name and what its record says of it. */
const RanLine = Schema.Struct({ name: Schema.String, said: Schema.String })
type RanLine = typeof RanLine.Type

export const Batch = Schema.Struct({
  name: Schema.String,
  /** The run its ledger row is in: its first unit's. */
  run: Schema.String,
  /** When its first unit came (epoch ms). */
  openedAt: Schema.Finite,
  units: Schema.Array(QueuedUnit),
  outcomes: Schema.Array(Outcome),
  /** Each line's newest run, by name, in the work mod's words. */
  lines: Schema.Array(RanLine),
  candidates: Schema.Array(Candidate),
})
export type Batch = typeof Batch.Type

/** The open batch, and the closed ones whose run is not recorded yet (one at most, where a queue holds). */
export const Queue = Schema.Struct({ next: Schema.Int, waiting: Schema.optionalKey(Batch), running: Schema.Array(Batch) })
export type Queue = typeof Queue.Type

/** The document's name in the repository's run. */
export const QUEUE_DOC = "merge-queue"
const QUEUE_KEY = { run: REPOSITORY_RUN, unit: Option.none<string>(), name: QUEUE_DOC }
const EMPTY: Queue = { next: 1, running: [] }
const QueueJson = Schema.fromJsonString(Queue)
const decodeQueue = Schema.decodeUnknownEffect(QueueJson)
const encodeQueue = Schema.encodeSync(QueueJson)

const waitingOf = (queue: Queue): Option.Option<Batch> => Option.fromUndefinedOr(queue.waiting)
const batchesOf = (queue: Queue): ReadonlyArray<Batch> => [...queue.running, ...Option.toArray(waitingOf(queue))]

/** The batch each queued unit is in, by unit: one the run already decided is in none. */
export const queuedIn = (queue: Queue): ReadonlyMap<string, string> =>
  new Map(batchesOf(queue).flatMap((batch) => undecided(batch).map((unit) => [unit.unit, batch.name] as const)))

const undecided = (batch: Batch): ReadonlyArray<QueuedUnit> => batch.units.filter((unit) => !batch.outcomes.some((each) => each.unit === unit.unit))
const unitsAs = (batch: Batch, as: ReadonlyArray<Outcome["as"]>): ReadonlyArray<QueuedUnit> =>
  batch.units.filter((unit) => batch.outcomes.some((each) => each.unit === unit.unit && as.includes(each.as)))

/** The queue as the ledger holds it. One that does not read is never taken for an empty one: that would lose the units it holds. */
export const readQueue = (docs: RunDocs["Service"]): Effect.Effect<Queue, LedgerUnavailable> =>
  docs.get(QUEUE_KEY).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(EMPTY),
        onSome: (body) => decodeQueue(body).pipe(Effect.mapError((error) => new LedgerUnavailable({ reason: `the document ${QUEUE_DOC} did not read: ${error.message}` }))),
      }),
    ),
  )

/** When the open batch closes, if no run is going: at once when it is full, or when no queue holds. */
export const dueAt = (batch: Batch, option: QueueOption): number => {
  if (option === false || batch.units.length >= option.count) return batch.openedAt
  return batch.openedAt + option.windowMs
}

/** A unit as a call hands it over: the same round at the same head, where it waits or runs already, is not queued twice. */
const isIn = (batch: Batch, unit: QueuedUnit): boolean => undecided(batch).some((each) => each.unit === unit.unit && each.run === unit.run && each.round === unit.round && headMatches(each.head, unit.head))

/** `units` added to `batch`, a unit it holds at another head or round replaced. */
const joined = (batch: Batch, units: ReadonlyArray<QueuedUnit>): Batch => ({
  ...batch,
  units: [...batch.units.filter((each) => !units.some((unit) => unit.unit === each.unit)), ...units],
})

/** `queue` with the running batch `name` changed by `to`; none leaves it out. */
const withRunning = (queue: Queue, name: string, to: (batch: Batch) => Option.Option<Batch>): Queue => ({
  ...queue,
  running: queue.running.flatMap((batch) => Match.value(batch.name === name).pipe(Match.when(true, () => Option.toArray(to(batch))), Match.orElse(() => [batch]))),
})

/** The open batch closed: it runs. */
const closed = ({ waiting, ...queue }: Queue): Queue => ({ ...queue, running: [...queue.running, ...Option.toArray(Option.fromUndefinedOr(waiting))] })

const newestLines = (kept: ReadonlyArray<RanLine>, ran: ReadonlyArray<RanLine>): ReadonlyArray<RanLine> => [...kept.filter((line) => !ran.some((each) => each.name === line.name)), ...ran]

// ── The words ──

const briefUnit = (unit: QueuedUnit) => ({ unit: unit.unit, run: Option.some(unit.run), round: unit.round, head: unit.head, request: Option.fromUndefinedOr(unit.request) })

/** The batch's brief: its units at their heads, and once a run made one, the candidate they were green on. */
export const briefOf = (batch: Batch, units: ReadonlyArray<QueuedUnit>, heads: Option.Option<{ readonly dotfiles: string; readonly fork: string }>): string => {
  const [first, ...rest] = batch.candidates
  const brief = candidateBatchText({ name: batch.name, units: units.map(briefUnit), heads, candidate: Option.map(Option.fromUndefinedOr(first), ({ base, head }) => ({ base, head })) })
  return [brief, ...rest.map((each) => `In ${each.source}: base ${each.base}, head ${each.head}.\n`)].join("")
}

const lineText = (line: RanLine): string => `- \`${line.name}\`: ${line.said}`

const VERDICT_OF: Readonly<Record<Outcome["as"], string>> = { landed: "accepted", green: "accepted", fallen: "changes", gone: "gone" }

/** What a run says of a unit handed back before `hand_back` carried its law. */
export const lawlessRun = (unit: string): string => `${unit}: no law line of its own: it was handed back before \`hand_back\` carried a \`law\`.`

/** The batch's record, `findings-<batch>`: what became of each unit, and every line once with its exit. */
export const findingsOf = (batch: Batch, verdict: string): string =>
  [
    `Verdict: ${verdict}`,
    "",
    "| unit | round | verdict | line |",
    "|---|---|---|---|",
    ...batch.units.flatMap((unit) =>
      batch.outcomes.filter((each) => each.unit === unit.unit).map((each) => `| ${unit.unit} | r${unit.round} | ${VERDICT_OF[each.as]} | ${each.lines.join("; ")} |`),
    ),
    "",
    `## Lines (${batch.lines.length})`,
    "",
    ...Arr.match(batch.lines, { onEmpty: () => ["None: main already held the batch when its run was taken up again, or no unit merged."], onNonEmpty: (lines) => lines.map(lineText) }),
    ...batch.units.filter((unit) => Option.isNone(Option.fromUndefinedOr(unit.law))).map((unit) => `- ${lawlessRun(unit.unit)}`),
    "",
  ].join("\n")

const fallenText = (each: Fallen): string =>
  `- ${each.unit}: ${each.line}: ${each.detail}${Option.match(Option.fromUndefinedOr(each.log), { onNone: () => "", onSome: (log) => `; log ${log}` })}`

/** The letter to one root of units that fell out: each unit's line and log, and the call that starts its worker again. */
export const letterOf = (batch: string, units: ReadonlyArray<QueuedUnit>, fallen: ReadonlyArray<Fallen>, again: (unit: QueuedUnit) => string): string =>
  [
    `orchestrate: ${batch} sent back ${units.map((unit) => unit.unit).join(", ")}. Nothing of it is on main; the units it does not name run on without it.`,
    ...fallen.flatMap((each) => Arr.filter([fallenText(each)], () => units.some((unit) => unit.unit === each.unit))),
    ...units.map((unit) => `${unit.unit} is in implement r${unit.round + 1}: ${again(unit)}`),
  ].join("\n")

/** What a green run did for one root's units: pushed them, or left their branches to their pull requests. */
export const landedText = (batch: string, units: ReadonlyArray<string>, pushed: Option.Option<string>): string =>
  Option.match(pushed, {
    onSome: (sha) => `${batch} landed ${units.join(", ")}: ${sha}`,
    onNone: () => `${batch} is green on ${units.join(", ")}; this repository's land pushes nothing, so merge their pull requests`,
  })

const RUN_DOES = "its one run merges them, runs every line once and pushes"

const waitingLine = (batch: Batch, option: QueueOption, now: number, timeOf: (ms: number) => string): string => {
  const names = batch.units.map((unit) => unit.unit).join(", ")
  const at = dueAt(batch, option)
  if (option === false || now >= at) return `${batch.name} is closed with ${names}: ${RUN_DOES}.`
  return `${batch.name} waits with ${names}; it closes at ${timeOf(at)} or with ${option.count} units, once no run is going: ${RUN_DOES}.`
}

/** One line for each batch that holds one of `units` (none named: every batch): what runs, what waits and when it closes. */
export const queueLines = (queue: Queue, option: QueueOption, now: number, timeOf: (ms: number) => string, units: Option.Option<ReadonlyArray<string>> = Option.none()): ReadonlyArray<string> => {
  const holds = (batch: Batch) => Option.match(units, { onNone: () => true, onSome: (named) => undecided(batch).some((unit) => named.includes(unit.unit)) })
  return [
    ...queue.running.filter(holds).map((batch) => `${batch.name} runs: ${undecided(batch).map((unit) => unit.unit).join(", ")}.`),
    ...Option.toArray(waitingOf(queue)).filter(holds).map((batch) => waitingLine(batch, option, now, timeOf)),
  ]
}

/** A land call's answer: its warnings, each unit at the head it was taken at, its batch and when that closes, and how its outcome comes. */
export const queuedAnswer = (warnings: ReadonlyArray<string>, units: ReadonlyArray<QueuedUnit>, state: ReadonlyArray<string>): string =>
  [
    ...warnings,
    `orchestrate: queued ${units.map((unit) => `${unit.unit} r${unit.round} at ${unit.head.slice(0, 7)}`).join(", ")}.`,
    ...state,
    "A unit that falls out comes back as a letter with its line and log; no letter means it landed. Go on with other work.",
  ].join("\n")

// ── The run ──

/**
 * Holds a named lock of the host for an effect, across every process on it: `state` around a change of the queue's
 * document, `run` around the one run, a batch's own name around a run in its box. In memory unless the live plugin
 * gives the host's file locks: a simulated host is one process.
 */
export interface QueueLocks {
  readonly holding: (name: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | LedgerUnavailable, R>
}

/** The locks of a host that is one process. */
export const inProcess = (): QueueLocks => {
  const locks = new Map<string, Semaphore.Semaphore>()
  const lockOf = (name: string): Semaphore.Semaphore => {
    const found = locks.get(name) ?? Semaphore.makeUnsafe(1)
    locks.set(name, found)
    return found
  }
  return { holding: (name) => (effect) => Effect.suspend(() => lockOf(name).withPermits(1)(effect)) }
}

export const QueueLock = Context.Reference<QueueLocks>("dotfiles-opencode/orchestrate/QueueLock", { defaultValue: inProcess })

/** The work mod did not answer for an attempt: nothing is known of it, so it is asked again. */
export class Unanswered extends Data.TaggedError("Unanswered")<{ readonly message: string }> {}

/** Why a unit left the batch: the line's name, what it said, and its log. */
export interface Fallen {
  readonly unit: string
  readonly line: string
  readonly detail: string
  readonly log?: string
}

/** How one attempt ended, as the queue reads it: the units main holds now, those that fell, or main moved under it. */
export interface Attempt {
  readonly base: string
  readonly head: string
  readonly pushed?: string
  readonly text: string
  readonly landed: ReadonlyArray<{ readonly unit: string; readonly path: string; readonly head: string }>
  readonly fallen: ReadonlyArray<Fallen>
  readonly moved: boolean
  readonly lines: ReadonlyArray<RanLine>
}

/** An attempt as the work mod answers it: how it ended; the integration workspace is another land's; or it did not run. */
export type Answer = { readonly outcome: "ran"; readonly attempt: Attempt } | { readonly outcome: "busy"; readonly message: string } | { readonly outcome: "failed"; readonly message: string }

/** What a run asks of the plugin. `landed` is the push's record (the ledger's rows, the notes): asked again after a stop, it writes nothing twice. */
export interface QueuePorts {
  readonly attempt: (batch: Batch, source: string, units: ReadonlyArray<QueuedUnit>, apart: boolean) => Effect.Effect<Answer, Unanswered>
  readonly sendBack: (batch: string, unit: QueuedUnit, line: string) => Effect.Effect<void>
  readonly tell: (batch: string, root: string, units: ReadonlyArray<QueuedUnit>, fallen: ReadonlyArray<Fallen>) => Effect.Effect<void>
  /** The ledger's rows of these units changed: their roots' records say so. */
  readonly noted: (batch: string, units: ReadonlyArray<QueuedUnit>) => Effect.Effect<void>
  readonly heads: (candidate: string) => Effect.Effect<Option.Option<{ readonly dotfiles: string; readonly fork: string }>>
  readonly landed: (batch: Batch, candidate: Candidate, units: ReadonlyArray<QueuedUnit>) => Effect.Effect<void>
  readonly fork: (work: Effect.Effect<void>) => Effect.Effect<unknown>
}

/** How long a run waits for an integration workspace another land has, and before it asks again after no answer. */
const AGAIN = "5 seconds"
/** How often an attempt that got no answer is asked again before the batch goes back with that. */
const ASKS = 24
/** How long the queue waits before it reads a ledger again that did not answer. */
const LEDGER_AGAIN_MS = 60_000

/** Whether the ledger still has the unit waiting for its run: at the round it was queued at, or in a lane no role ever started in; neither landed nor closed. */
const awaits = (rows: ReadonlyArray<UnitRow>, unit: QueuedUnit): boolean => {
  const own = rows.filter((row) => row.id === unit.unit && row.run === unit.run)
  return own.length === 0 || own.some((row) => ["open", "accepted"].includes(row.status) && (row.phase === "new" || (row.phase === "verify" && row.round === unit.round)))
}

/** The queue on this repository's ledger, run as `option` says. */
export const make = (option: QueueOption, ports: QueuePorts) =>
  Effect.gen(function* () {
    const docs = yield* RunDocs
    const ledger = yield* LedgerStore
    const place = yield* LedgerPlace
    const lock = yield* QueueLock
    const read = readQueue(docs)
    /** One change of the queue: read and written under the host's lock, so two copies never write over each other. */
    const changed = (to: (queue: Queue) => Effect.Effect<Queue, LedgerUnavailable>): Effect.Effect<Queue, LedgerUnavailable> =>
      lock.holding("state")(Effect.flatMap(read, to).pipe(Effect.tap((next) => docs.put(QUEUE_KEY, encodeQueue(next)))))

    const opened = (batch: Batch, units: ReadonlyArray<QueuedUnit>, heads: Option.Option<{ readonly dotfiles: string; readonly fork: string }> = Option.none()) =>
      docs.open({
        run: batch.run,
        id: batch.name,
        round: Math.max(1, ...units.map((unit) => unit.round)),
        heads: units.map((unit) => ({ unit: unit.unit, head: unit.head })),
        text: briefOf(batch, units, heads),
      })

    /** The next batch's number whose name no batch of the ledger has. */
    const free = (from: number): Effect.Effect<number, LedgerUnavailable> =>
      Effect.flatMap(docs.batch(`batch-${from}`), Option.match({ onNone: () => Effect.succeed(from), onSome: () => free(from + 1) }))

    /** `units` in the open batch, opened when there is none; one waiting or running already stays where it is. */
    const join = Effect.fn("MergeQueue.join")(function* (units: ReadonlyArray<QueuedUnit>) {
      const now = yield* Clock.currentTimeMillis
      const queue = yield* changed((held) =>
        Effect.gen(function* () {
          const fresh = units.filter((unit) => !batchesOf(held).some((batch) => isIn(batch, unit)))
          if (!Arr.isReadonlyArrayNonEmpty(fresh)) return held
          const waiting = waitingOf(held)
          const number = yield* Option.match(waiting, { onNone: () => free(held.next), onSome: () => Effect.succeed(held.next - 1) })
          const batch = joined(
            Option.getOrElse(waiting, (): Batch => ({ name: `batch-${number}`, run: fresh[0].run, openedAt: now, units: [], outcomes: [], lines: [], candidates: [] })),
            fresh,
          )
          yield* opened(batch, batch.units)
          const next: Queue = { ...held, next: number + 1, waiting: batch }
          return Match.value(option).pipe(Match.when(false, () => closed(next)), Match.orElse(() => next))
        }),
      )
      yield* serve
      return queue
    })

    const settled = (name: string, outcomes: ReadonlyArray<Outcome>, ran: Option.Option<{ readonly lines: ReadonlyArray<RanLine>; readonly candidate: Option.Option<Candidate> }> = Option.none()) =>
      changed((queue) =>
        Effect.succeed(
          withRunning(queue, name, (batch) =>
            Option.some({
              ...batch,
              outcomes: [...batch.outcomes, ...outcomes],
              lines: newestLines(batch.lines, Option.match(ran, { onNone: () => [], onSome: (each) => each.lines })),
              candidates: [...batch.candidates, ...Option.toArray(Option.flatMap(ran, (each) => each.candidate))],
            }),
          ),
        ),
      )

    /** Units sent back: the letter first, then the ledger's move, then the queue's record, so a stop between repeats a letter and never loses one. */
    const fall = (batch: Batch, units: ReadonlyArray<QueuedUnit>, fallen: ReadonlyArray<Fallen>, lines: ReadonlyArray<RanLine>) =>
      Effect.gen(function* () {
        const out = units.filter((unit) => fallen.some((each) => each.unit === unit.unit))
        const linesOf = (unit: QueuedUnit) => Arr.dedupe(fallen.flatMap((each) => Arr.filter([each.line], () => each.unit === unit.unit)))
        yield* Effect.forEach(
          Arr.dedupe(out.map((unit) => unit.root)),
          (root) => ports.tell(batch.name, root, out.filter((unit) => unit.root === root), fallen),
          { discard: true },
        )
        // Each fallen unit's failing receipt at the head it was run at, as a landed one gets its passing one.
        yield* ledger.write(verdictWrites(place, batch.name, out, "changes"))
        yield* Effect.forEach(out, (unit) => ports.sendBack(batch.name, unit, linesOf(unit).join("; ")), { discard: true })
        yield* settled(batch.name, out.map((unit): Outcome => ({ unit: unit.unit, as: "fallen", lines: linesOf(unit) })), Option.some({ lines, candidate: Option.none() }))
        yield* ports.noted(batch.name, out)
      })

    /** The batch's end: accepted with what is left of it and every line, or `changes` when nothing is. */
    const finish = (batch: Batch) =>
      Effect.gen(function* () {
        const held = unitsAs(batch, ["landed", "green"])
        const verdict = Arr.match(held, { onEmpty: () => "changes" as const, onNonEmpty: () => "accepted" as const })
        if (held.length > 0) {
          const heads = yield* Option.match(Arr.head(batch.candidates), { onNone: () => Effect.succeedNone, onSome: (candidate) => ports.heads(candidate.head) })
          yield* opened(batch, held, heads)
        }
        yield* docs.decide({ run: batch.run, id: batch.name, verdict, findings: findingsOf(batch, verdict) })
        if (held.length > 0) {
          yield* ledger.write(verdictWrites(place, batch.name, held, verdict))
          yield* Effect.forEach(batch.candidates, (candidate) => ports.landed(batch, candidate, held.filter((unit) => unit.source === candidate.source)), { discard: true })
        }
        yield* changed((queue) => Effect.succeed(withRunning(queue, batch.name, () => Option.none())))
      })

    /** One attempt on the units of one repository that the run has not decided yet, and what it said recorded. */
    const attempted = (batch: Batch, first: QueuedUnit) =>
      Effect.gen(function* () {
        const units = undecided(batch).filter((unit) => unit.source === first.source)
        const back = (detail: string) => fall(batch, units, units.map((unit) => ({ unit: unit.unit, line: "run", detail })), [])
        const answer = yield* ports.attempt(batch, first.source, units, option === false).pipe(
          Effect.retry({ schedule: Schedule.spaced(AGAIN), times: ASKS }),
          Effect.catchTag("Unanswered", (none) => Effect.succeed<Answer>({ outcome: "failed", message: none.message })),
        )
        if (answer.outcome === "busy") return yield* Effect.sleep(AGAIN)
        if (answer.outcome === "failed") return yield* back(answer.message)
        const { attempt } = answer
        if (attempt.fallen.length > 0) return yield* fall(batch, units, attempt.fallen, attempt.lines)
        // Main moved under the attempt: the same units again, on main as it is now.
        if (attempt.moved) return
        const held = units.filter((unit) => attempt.landed.some((each) => each.unit === unit.unit))
        if (held.length === 0) return yield* back("the run ended with no unit landed and none sent back")
        const as = Option.match(Option.fromUndefinedOr(attempt.pushed), { onNone: () => "green" as const, onSome: () => "landed" as const })
        const candidate: Candidate = { source: first.source, base: attempt.base, head: attempt.head, ...Option.match(Option.fromUndefinedOr(attempt.pushed), { onNone: () => ({}), onSome: (pushed) => ({ pushed }) }) }
        yield* settled(batch.name, held.map((unit): Outcome => ({ unit: unit.unit, as, lines: [] })), Option.some({ lines: attempt.lines, candidate: Option.some(candidate) }))
      })

    /** A closed batch run to its end, from wherever the last runner left it. */
    const run = (name: string): Effect.Effect<void, LedgerUnavailable> =>
      Effect.gen(function* () {
        const batch = Arr.findFirst((yield* read).running, (each) => each.name === name)
        if (Option.isNone(batch)) return
        const left = undecided(batch.value)
        const first = Arr.head(left)
        if (Option.isNone(first)) return yield* finish(batch.value)
        const rows = yield* ledger.units(place.repo)
        const gone = left.filter((unit) => !awaits(rows, unit))
        if (gone.length > 0) yield* settled(name, gone.map((unit): Outcome => ({ unit: unit.unit, as: "gone", lines: [] })))
        else yield* attempted(batch.value, first.value)
        yield* run(name)
      })

    /** Runs what is due, one batch at a time; none when nothing waits, else how long until the open batch closes. */
    const drain: Effect.Effect<Option.Option<number>, LedgerUnavailable> = Effect.gen(function* () {
      const queue = yield* read
      const going = Arr.head(queue.running)
      if (Option.isSome(going)) {
        yield* run(going.value.name)
        return yield* drain
      }
      const waiting = waitingOf(queue)
      if (Option.isNone(waiting)) return Option.none()
      const left = dueAt(waiting.value, option) - (yield* Clock.currentTimeMillis)
      if (left > 0) return Option.some(left)
      yield* changed((held) => Effect.succeed(Arr.match(held.running, { onEmpty: () => closed(held), onNonEmpty: () => held })))
      return yield* drain
    })

    /** `work` until it has nothing left to wait for: a ledger that does not answer is asked again, and nothing is dropped. */
    const until = (work: Effect.Effect<Option.Option<number>, LedgerUnavailable>): Effect.Effect<void> =>
      work.pipe(
        Effect.catchTag("LedgerUnavailable", (down) => Effect.as(Effect.logWarning("orchestrate: the merge queue waits: its ledger does not answer").pipe(Effect.annotateLogs({ reason: down.reason })), Option.some(LEDGER_AGAIN_MS))),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          return Effect.as(Effect.logError("orchestrate: the merge queue's run failed and is taken up again", cause), Option.some(LEDGER_AGAIN_MS))
        }),
        Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (ms) => Effect.andThen(Effect.sleep(ms), Effect.suspend(() => until(work))) })),
      )

    /** One turn at a time in this copy, so copies wait for the host's lock once each. */
    const turn = yield* Semaphore.make(1)
    const oneRun = until(turn.withPermits(1)(lock.holding("run")(drain)))
    /** Every closed batch in a run of its own: a host with a box for each. */
    const eachRun = Effect.flatMap(read, (queue) =>
      Effect.forEach(queue.running, (batch) => ports.fork(until(Effect.as(lock.holding(`${place.repo}-${batch.name}`)(run(batch.name)), Option.none()))), { discard: true }),
    ).pipe(Effect.as(Option.none<number>()))

    /** Takes up what the queue holds, in the plugin's own scope: at each start, and after each call. */
    const serve: Effect.Effect<void> = Effect.asVoid(ports.fork(Match.value(option).pipe(Match.when(false, () => until(eachRun)), Match.orElse(() => oneRun))))

    return { join, read, serve } as const
  })
