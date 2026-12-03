// The property behind retention's ledger protection, on a model of the host: whatever order step starts, record
// changes, index writes, restarts, passes and ledger faults come in, no pass removes a tree whose root started a step.
// The model keeps what persists (the ledger's rows, its journal included; each location's index entry; the record's
// change mark) and decides each pass with the real rules: orchestrate's entry and answer (retention-index.ts
// `indexOf`, `ledgerFieldsOf`, `answerOf`, `freshOf`) and memory's marks and keep (`SOURCES`, `keepOf`).
// Two locations: R, in a ledger project, and N, with no origin remote (in none: a step there is not recorded).
import { describe, expect } from "bun:test"
import { Boolean as Bool, Data, Effect, Match, Option, Result } from "effect"
import { it } from "effect-bun-test"
import * as Index from "../../orchestrate/retention-index.ts"
import { type Guard, keepOf, type SessionFact } from "../retention.ts"
import { SOURCES } from "./retention.ts"

const R = "/work/registered"
const N = "/work/no-origin"
/** Each root, its location, and whether it can start a step. */
const ROOTS = [
  { id: "ses_s1", location: R },
  { id: "ses_s2", location: R },
  { id: "ses_n1", location: N },
  { id: "ses_p1", location: R },
  { id: "ses_q1", location: N },
  { id: "ses_c1", location: R },
] as const
const RECORD = "/state/record.jsonl"

type Event = Data.TaggedEnum<{
  Step: { readonly root: string }
  Record: {}
  Write: { readonly location: string }
  Restart: {}
  Pass: {}
  Fault: {}
  Clear: {}
}>
const Event = Data.taggedEnum<Event>()

const EVENTS: ReadonlyArray<Event> = [
  Event.Step({ root: "ses_s1" }),
  Event.Step({ root: "ses_s2" }),
  Event.Step({ root: "ses_n1" }),
  Event.Record(),
  Event.Write({ location: R }),
  Event.Write({ location: N }),
  Event.Restart(),
  Event.Pass(),
  Event.Fault(),
  Event.Clear(),
]
/** An event as a failing sequence prints it. */
const said = Event.$match({ Step: (event) => `step ${event.root}`, Write: (event) => `write ${event.location}`, Record: () => "record", Restart: () => "restart", Pass: () => "pass", Fault: () => "fault", Clear: () => "clear" })

interface World {
  now: number
  faulty: boolean
  /** The ledger's rows, journal included (it survives a restart and lands once the ledger answers): root → newest step. */
  readonly rows: Map<string, number>
  /** Every root that started a step, recorded or not. */
  readonly stepped: Set<string>
  readonly entries: Map<string, Index.Entry>
  changedAt: Option.Option<number>
  committed: boolean
  readonly gone: Set<string>
  removed: number
}

const fresh = (): World => ({ now: 0, faulty: false, rows: new Map(), stepped: new Set(), entries: new Map(), changedAt: Option.none(), committed: false, gone: new Set(), removed: 0 })

const DOWN = { reason: "the ledger's process ended" }

/** The location's copy writes its entry as cmd/orchestrate/server.ts `publishIndex` does. */
const publish = (world: World, location: string) => {
  const read: Result.Result<ReadonlyArray<string>, Index.Unread> = Match.value({ faulty: world.faulty, location }).pipe(
    Match.when({ faulty: true }, () => Result.fail(DOWN)),
    Match.when({ location: N }, () => Result.fail({ reason: "it has no origin remote", noProject: true })),
    Match.orElse(() => Result.succeed([...world.rows.keys()])),
  )
  const here: ReadonlyArray<string> = ROOTS.flatMap((root) => Option.toArray(Option.liftPredicate(root.id, () => root.location === location)))
  const candidates = [...Option.toArray(Option.liftPredicate("ses_c1", () => world.committed)), ...Result.getOrElse(read, (): ReadonlyArray<string> => [])].filter((id) => here.includes(id))
  // A lost answer reads the ledger: whole while it answers, its keys a step root's open unit and the commitment.
  const lost = (sessionID: string): Index.Lost => ({ keys: [sessionID], complete: !world.faulty })
  const written: Index.Entry = { location, ...Index.indexOf(candidates, lost), ...Index.ledgerFieldsOf(read), at: world.now }
  world.entries.set(location, Bool.match(location === R, { onTrue: () => ({ ...written, file: RECORD }), onFalse: () => written }))
}

/** One pass over every tree still there: the index's answer as a pass asks it, memory's marks and keep; removes what nothing keeps. */
const pass = (world: World) =>
  Effect.gen(function* () {
    const answered = [...world.entries.values()].map((entry): Index.Answered => ({ ...entry, fresh: Index.freshOf(entry, Option.flatMap(Option.fromUndefinedOr(entry.file), () => world.changedAt)) }))
    const live = Bool.match(world.faulty, { onTrue: () => Result.fail(DOWN), onFalse: () => Result.succeed([...world.rows].map(([sessionID, at]) => ({ sessionID, at }))) })
    const answer = Index.answerOf(answered, live)
    for (const root of ROOTS.filter((each) => !world.gone.has(each.id))) {
      const ask = { sessionIDs: [root.id], sessionID: root.id, locations: [root.location] }
      const marks = yield* SOURCES["orchestrate.index"].marks(Effect.succeed(answer), ask)
      const guards = new Map<string, ReadonlyArray<Guard>>([[root.id, marks.map(([, guard]) => guard)]])
      const facts = new Map<string, SessionFact>([[root.id, { id: root.id, parentID: Option.none(), activity: 0, running: false, archived: false }]])
      if (Option.isNone(keepOf({ root: root.id, ids: [root.id], newest: 0, oldest: 0 }, facts, guards))) {
        world.gone.add(root.id)
        world.removed += 1
      }
    }
  })

const apply = (world: World, event: Event) => {
  world.now += 1
  return Event.$match(event, {
    Step: ({ root }) =>
      Effect.sync(() => {
        if (world.gone.has(root)) return
        world.stepped.add(root)
        // The start's row: in the ledger's journal before its call returns, in a project's rows only (none at N).
        if (ROOTS.some((each) => each.id === root && each.location === R)) world.rows.set(root, world.now)
      }),
    Record: () =>
      Effect.sync(() => {
        world.committed = true
        world.changedAt = Option.some(world.now)
        publish(world, R)
      }),
    Write: ({ location }) => Effect.sync(() => publish(world, location)),
    // What persists is the ledger (journal included), the entries and the record's mark: a restart keeps them all.
    Restart: () => Effect.void,
    Pass: () => pass(world),
    Fault: () => Effect.sync(() => void (world.faulty = true)),
    Clear: () => Effect.sync(() => void (world.faulty = false)),
  })
}

/** Runs `events`: the stepped roots removed, and how many trees went in all. */
const run = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const world = fresh()
    for (const event of events) yield* apply(world, event)
    return { lost: [...world.stepped].filter((id) => world.gone.has(id)), removed: world.removed }
  })

/** Every sequence of `length` events. */
const every = (length: number): ReadonlyArray<ReadonlyArray<Event>> =>
  Array.from({ length }).reduce<ReadonlyArray<ReadonlyArray<Event>>>((all) => all.flatMap((events) => EVENTS.map((event) => [...events, event])), [[]])

/** `count` sequences of `length` events, from a fixed seed. */
const sampled = (count: number, length: number): ReadonlyArray<ReadonlyArray<Event>> => {
  let seed = 20_261_203
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed
  }
  return Array.from({ length: count }, () => Array.from({ length }, () => EVENTS[next() % EVENTS.length] ?? Event.Pass()))
}

describe("retention over any interleaving of steps, record changes, index writes, restarts, passes and ledger faults", () => {
  it.effect("no pass removes a tree whose root started a step; plain trees of an indexed project still go", () =>
    Effect.gen(function* () {
      const sequences = [...every(4), ...sampled(1500, 30)]
      const runs = yield* Effect.forEach(sequences, (events) => Effect.map(run(events), (outcome) => ({ events, ...outcome })))
      const broken = runs.filter((each) => each.lost.length > 0).slice(0, 1).map((each) => ({ lost: each.lost, events: each.events.map(said) }))
      expect(broken).toEqual([])
      // Not vacuous: passes remove the trees nothing protects.
      expect(runs.some((each) => each.removed > 0)).toBe(true)
    }),
  )
})
