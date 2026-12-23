// A child's row reads only the stored records that can matter to it (child-lifecycle.ts's index),
// never every record of the location, and answers as the full scan did.
import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Match, Option, Order, Predicate, Queue, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { Diagnostic, Fact, Phase, Projection, Terminal, decide, evolve, executionActive, forIncarnation, initial, present, workEvidence, type Snapshot, type WorkEvidence } from "../child-lifecycle.ts"
import { make } from "./child-lifecycle.ts"

const DIRECTORY = "/nonexistent/loop-probe-x"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const PREFIX = `child-lifecycle:${DIRECTORY.length}:${DIRECTORY}::`
const ROOT = "ses_root"

interface Session {
  readonly id: string
  readonly parentID: string
  readonly created: number
  busy: Option.Option<number>
  idle: Option.Option<number>
}
type Stored = Projection | number
// "halted" and "superseded" are finished children whose records still look live: an interrupted round with
// its child job still marked running, and an open round the session has since moved past.
type Kind = "done" | "running" | "stale" | "shell" | "owner" | "child" | "halted" | "superseded"
const KINDS: ReadonlyArray<Kind> = ["done", "running", "stale", "shell", "owner", "child", "halted", "superseded"]

const factsOf = (kind: Kind, child: string, parent: string): ReadonlyArray<Fact> => {
  // Each child's own event IDs, so the evidence names which live record a row drew on.
  const point = (seq: number, at: number) => ({ id: `evt_${child}_${seq}`, seq, at })
  const start = Fact.cases.Execution.make({ child, parent, segment: { point: point(1, 10) } })
  const end = Fact.cases.Execution.make({ child, parent, segment: { point: point(2, 20), terminal: Terminal.cases.Ended.make({ outcome: "succeeded", cause: "Unknown" }) } })
  const shell = `sh_${child}`
  switch (kind) {
    case "done": return [start, end]
    case "running": return [Fact.cases.Execution.make({ child, parent, segment: { point: point(1, 30) } })]
    case "stale": return [start]
    case "shell": return [start, end, Fact.cases.Work.make({ child, parent, id: shell, work: { kind: "Shell", running: true, at: 15, native: true, backgrounded: true } })]
    case "owner": return [start, end, Fact.cases.ShellObserved.make({ child, parent, id: shell, startedAt: 15 })]
    case "child": return [start, end, Fact.cases.Work.make({ child, parent, id: `job_${child}`, work: { kind: "Child", running: true, at: 15, native: false, backgrounded: false, startEvent: "evt_job" } })]
    case "halted": return [
      start,
      Fact.cases.Work.make({ child, parent, id: `job_${child}`, work: { kind: "Child", running: true, at: 15, native: false, backgrounded: false, startEvent: "evt_job" } }),
      Fact.cases.Execution.make({ child, parent, segment: { point: point(2, 20), terminal: Terminal.cases.Ended.make({ outcome: "interrupted", cause: "UserStop" }) } }),
    ]
    case "superseded": return [start]
  }
}
const busyOf = (kind: Kind) => Option.some(Match.value(kind).pipe(
  Match.when("running", () => 30),
  Match.when("superseded", () => 25),
  Match.orElse(() => 10),
))
const idleOf = (kind: Kind) => Option.map(Option.filter(Option.some(kind), (each) => each !== "running"), (each) => Match.value(each).pipe(
  Match.when("superseded", () => 35),
  Match.orElse(() => 20),
))

interface RowsHandlers { readonly read: (input: { readonly children: ReadonlyArray<string> }) => Effect.Effect<{ readonly rows: ReadonlyArray<unknown> }> }

/** A host over memory: its storage, its sessions, and how often a read scanned or got a session. */
const host = () => {
  const store = new Map<string, Stored>()
  const sessions = new Map<string, Session>()
  const calls = { scan: 0, get: 0, stored: 0, bytesRead: 0 }
  const changed: Array<string> = []
  const served: Array<RowsHandlers> = []
  const infoOf = (session: Session) => ({
    id: session.id, parentID: session.parentID, location: { directory: DIRECTORY }, metadata: {},
    time: {
      created: DateTime.makeUnsafe(session.created), updated: DateTime.makeUnsafe(session.created),
      ...Option.match(session.busy, { onNone: () => ({}), onSome: (at) => ({ busy: DateTime.makeUnsafe(at) }) }),
      ...Option.match(session.idle, { onNone: () => ({}), onSome: (at) => ({ idle: DateTime.makeUnsafe(at) }) }),
    },
  })
  const revOf = (value: Option.Option<Stored>) => Option.match(value, {
    onNone: () => -1,
    onSome: (stored) => Option.getOrElse(Option.map(Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Int }))(stored), ({ rev }) => rev), () => 0),
  })
  const ctx: Plugin.Context = Object.assign(Object.create(null), {
    location: { directory: DIRECTORY },
    storage: {
      get: (key: string) => Effect.sync(() => {
        calls.stored++
        const value = store.get(key)
        calls.bytesRead += Option.match(Option.fromUndefinedOr(value), {
          onNone: () => 0,
          onSome: (each) => encodeJson(each).length,
        })
        return value
      }),
      set: (key: string, value: Stored) => Effect.sync(() => void store.set(key, value)),
      setIf: (key: string, value: Stored, rev?: number) => Effect.sync(() => {
        const current = revOf(Option.fromUndefinedOr(store.get(key)))
        const matches = Option.match(Option.fromUndefinedOr(rev), { onNone: () => current === -1, onSome: (want) => current === want })
        if (matches) store.set(key, value)
        return matches
      }),
      scan: (input: { readonly prefix: string; readonly after?: string; readonly limit?: number }) => Effect.sync(() => {
        calls.scan++
        const after = Option.getOrElse(Option.fromUndefinedOr(input.after), () => "")
        const matching = [...store.entries()].filter(([key]) => key.startsWith(input.prefix) && key > after).toSorted(([left], [right]) => Order.String(left, right))
        const limit = Option.getOrElse(Option.fromUndefinedOr(input.limit), () => matching.length)
        const entries = matching.slice(0, limit).map(([key, value]) => {
          calls.bytesRead += encodeJson(value).length
          return { key, value }
        })
        if (entries.length < matching.length) return { entries, next: entries[entries.length - 1].key }
        return { entries }
      }),
    },
    session: {
      get: ({ sessionID }: { readonly sessionID: string }) => Effect.suspend(() => {
        calls.get++
        return Option.match(Option.fromUndefinedOr(sessions.get(sessionID)), {
          onNone: () => Effect.fail("no such session"),
          onSome: (session) => Effect.succeed(infoOf(session)),
        })
      }),
    },
    rpc: {
      register: (_contract: { readonly id: string }, handlers: RowsHandlers) => Effect.sync(() => {
        served.push(handlers)
        return { events: { emit: (_name: string, data: { readonly child: string }) => Effect.sync(() => void changed.push(data.child)) } }
      }),
    },
  })
  const add = (id: string, parentID: string, kind: Kind, created: number, seenIn = 1) => {
    sessions.set(id, { id, parentID, created, busy: busyOf(kind), idle: idleOf(kind) })
    const fresh = forIncarnation(initial(id, parentID), parentID, Option.some(created))
    store.set(`${PREFIX}${id}`, factsOf(kind, id, parentID).reduce((state, fact) => evolve(state, { ...fact, seenIn }), fresh))
  }
  /** `id`'s stored record also owns `shell`. */
  const own = (id: string, shell: string) => Option.map(readStored(store.get(`${PREFIX}${id}`)), (state) =>
    store.set(`${PREFIX}${id}`, evolve(state, Fact.cases.ShellObserved.make({ child: id, parent: state.parent, id: shell, startedAt: 15 }))))
  /** The rows of `children`, as one request of a client reads them. */
  const rowsOf = (children: ReadonlyArray<string>) => Effect.forEach(served, (handlers) => handlers.read({ children })).pipe(Effect.map((each) => each.flatMap(({ rows }) => rows)))
  return { ctx, store, sessions, calls, changed, add, own, rowsOf }
}
type Host = ReturnType<typeof host>

/** The read as it was before the index: every stored record of the location, in key order. */
const readStored = Schema.decodeUnknownOption(Projection)
const snapshotOf = (session: Session): Snapshot => {
  const running = Option.exists(session.busy, (busy) => Option.match(session.idle, { onNone: () => true, onSome: (idle) => busy > idle }))
  return {
    running,
    ...Option.match(session.busy, { onNone: () => ({}), onSome: (busyAt) => ({ busyAt }) }),
    ...Option.match(session.idle, { onNone: () => ({}), onSome: (idleAt) => ({ idleAt }) }),
  }
}
// The full scan decodes every record on every read; a record is a fresh value each time it is
// written, so its decode is kept by identity and the scan's answer is unchanged.
const decoded = new WeakMap<object, Option.Option<Projection>>()
const decodeStored = (value: Stored) => {
  if (!Predicate.isObject(value)) return readStored(value)
  const known = Option.fromUndefinedOr(decoded.get(value))
  if (Option.isSome(known)) return known.value
  const fresh = readStored(value)
  decoded.set(value, fresh)
  return fresh
}
const stored = ({ store }: Host) => [...store.entries()]
  .filter(([key]) => key.startsWith(PREFIX))
  .toSorted(([left], [right]) => Order.String(left, right))
  .flatMap(([key, value]) => Option.toArray(Option.map(decodeStored(value), (state) => ({ key, state }))))
/** Whether `child` is `parent` or one of its ancestors, at any depth (subagents nest as deep as the pool allows). */
const ownedBy = ({ sessions }: Host, parent: string, child: string) => {
  const seen = new Set<string>()
  let id = parent
  while (!seen.has(id)) {
    if (id === child) return true
    seen.add(id)
    const found = Option.fromUndefinedOr(sessions.get(id))
    if (Option.isNone(found)) return false
    id = found.value.parentID
  }
  return false
}
const isLive = Predicate.or(Predicate.isTagged("Running"), Predicate.isTagged("Continuing"))
const fullScanWork = (world: Host, child: string): Option.Option<WorkEvidence> => {
  for (const { state } of stored(world)) {
    if (state.child === child || !(executionActive(state) || Option.isSome(workEvidence(state)))) continue
    if (!ownedBy(world, state.parent, child)) continue
    const session = Option.fromUndefinedOr(world.sessions.get(state.child))
    if (Option.isNone(session)) continue
    const current = forIncarnation(state, session.value.parentID, Option.some(session.value.created))
    const choice = decide(current, snapshotOf(session.value), 1)
    if (isLive(choice.phase)) return Option.some({ kind: "Child", facts: choice.facts })
  }
  return Option.none()
}
const fullScanOwner = (world: Host, shell: string) => Option.map(
  Option.fromUndefinedOr(stored(world).find(({ state }) => Boolean(state.work?.[shell]?.running || (state.shellOwners && Object.hasOwn(state.shellOwners, shell))))),
  ({ key }) => key,
)
const fullScanRow = (world: Host, child: string) => {
  const session = Option.getOrThrow(Option.fromUndefinedOr(world.sessions.get(child)))
  const prior = Option.getOrElse(readStored(world.store.get(`${PREFIX}${child}`)), () => initial(child, session.parentID))
  const state = forIncarnation(prior, session.parentID, Option.some(session.created))
  let background = workEvidence(state)
  if (Option.isNone(background) && !executionActive(state)) background = fullScanWork(world, child)
  const view = present(state, { ...snapshotOf(session), stopUncertain: Option.isSome(Option.fromUndefinedOr(state.stopAfter)) }, 1, background)
  return { ...view, basis: Option.getOrElse(Option.fromUndefinedOr(view.basis), () => "current" as const) }
}

/** A lifecycle on the host, and a way to feed it host events and wait until each is folded. */
const start = Effect.fn("ChildLifecycleTest.start")(function* (world: Host) {
  const events = yield* Queue.unbounded<Readonly<Record<string, Schema.Json>>>()
  const lifecycle = yield* make(world.ctx, () => Stream.fromQueue(events))
  let seq = 100
  world.sessions.set("ses_flush", { id: "ses_flush", parentID: ROOT, created: 1, busy: Option.none(), idle: Option.none() })
  const fold = Effect.fn("ChildLifecycleTest.fold")(function* (event: Readonly<Record<string, Schema.Json>>) {
    seq++
    const before = world.changed.length
    yield* Queue.offer(events, event)
    // A later event the lifecycle always records: once it is announced, the first was folded.
    yield* Queue.offer(events, {
      id: `evt_flush_${seq}`, created: seq, type: "session.execution.started", location: { directory: DIRECTORY },
      durable: { aggregateID: "ses_flush", seq, version: 1 }, data: { sessionID: "ses_flush" },
    })
    while (!world.changed.slice(before).includes("ses_flush")) yield* Effect.yieldNow
  })
  const row = (child: string) => lifecycle.read(child).pipe(
    Effect.map((read) => Option.getOrThrow(Option.flatMap(read, ({ observation }) => observation))),
  )
  return { lifecycle, fold, row }
})

const random = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state * 16807) % 2147483647
    return state % below
  }
}

// The law of a busy location (server-reads-per-session): the host events a child's work brings (each Step's start,
// its tools, its usage, all positions to the lifecycle) read its stored record from the store once, not once each:
// the lifecycle keeps what it read and wrote. Before, every such event read and parsed the child's whole record.
describe("a child's host events read its stored record once, however many there are", () => {
  const steps = (count: number) =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      world.add("ses_busy", ROOT, "running", 5)
      const { fold } = yield* start(world)
      const before = world.calls.stored
      for (let n = 0; n < count; n++)
        yield* fold({
          id: `evt_step_${n}`, created: 50 + n, type: ["session.step.started", "session.tool.called"][n % 2], location: { directory: DIRECTORY },
          durable: { aggregateID: "ses_busy", seq: 10 + n, version: 1 }, data: { sessionID: "ses_busy" },
        })
      return world.calls.stored - before
    }))
  it.effect("store reads over 10 events and over 60 are the same few", () =>
    Effect.gen(function* () {
      const ten = yield* steps(10)
      const sixty = yield* steps(60)
      expect(sixty).toBe(ten)
      expect(ten).toBeLessThanOrEqual(2)
    }),
  )
})

// The law of a long root (server-reads-follow-events-not-timers): what the owner reads follows what happens and what
// is live, never how many children ever ended.
describe("a root's ended children cost the owner no read", () => {
  const LIVE = 40
  const measured = (ended: number) =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      const old = Array.from({ length: ended }, (_, index) => `ses_old_${String(index).padStart(4, "0")}`)
      const live = Array.from({ length: LIVE }, (_, index) => `ses_live_${String(index).padStart(2, "0")}`)
      for (const id of old) world.add(id, ROOT, "done", 5)
      for (const id of live) world.add(id, ROOT, "running", 5)
      const { fold } = yield* start(world)
      const reads = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.gen(function* () {
        const before = world.calls.get + world.calls.stored
        yield* work
        return world.calls.get + world.calls.stored - before
      })
      const event = (type: string, seq: number, extra: Readonly<Record<string, Schema.Json>>, directory = DIRECTORY) => fold({
        id: `evt_${type}_${seq}`, created: 50 + seq, type, location: { directory },
        ...extra, data: { sessionID: live[0]! },
      })
      yield* event("session.step.started", 9, { durable: { aggregateID: live[0]!, seq: 9, version: 1 } })
      const quiet = yield* reads(TestClock.adjust("10 minutes"))
      // Each `fold` also sends one flush event, whose own child costs one session read.
      const flush = yield* reads(event("session.text.delta", 10, {}))
      const elsewhere = yield* reads(event("session.execution.started", 11, { durable: { aggregateID: live[0]!, seq: 11, version: 1 } }, "/nonexistent/loop-probe-y"))
      const one = yield* reads(event("session.execution.started", 12, { durable: { aggregateID: live[0]!, seq: 12, version: 1 } }))
      const before = world.calls.get
      yield* world.rowsOf([...old, ...live])
      return { quiet, flush, elsewhere, one: one - flush, beyondAsked: world.calls.get - before - (ended + LIVE) }
    }))
  it.effect("the same reads at 100 and 3,000 ended: none in ten quiet minutes or per token, one for a live child's event, and at most each live child once more for a request for every row", () =>
    Effect.gen(function* () {
      const few = yield* measured(100)
      const many = yield* measured(3_000)
      expect(many).toEqual(few)
      expect(many.quiet).toBe(0)
      expect(many.elsewhere).toBe(many.flush)
      expect(many.one).toBeLessThanOrEqual(1)
      expect(many.beyondAsked).toBeLessThanOrEqual(LIVE + 2)
    }), 60_000)
})

describe("a child's Step the host holds on the pool's word", () => {
  const SIGN_IN = "dotfiles-opencode.pool: every pool account needs a new sign-in (store:a). Sign in to them again"
  const event = (id: string, seq: number, type: string, data: Readonly<Record<string, Schema.Json>>) => ({
    id, created: 40 + seq, type, location: { directory: DIRECTORY },
    durable: { aggregateID: "ses_held", seq, version: 1 }, data: { sessionID: "ses_held", ...data },
  })

  it.effect("reads held with the pool's reason, and running again once the host starts its next Step", () =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      world.add("ses_held", ROOT, "running", 5)
      const { fold, row } = yield* start(world)
      yield* fold(event("evt_hold", 2, "session.retry.scheduled", { attempt: 2, at: 9_000, error: { type: "route.deferred", message: SIGN_IN } }))
      expect((yield* row("ses_held")).phase).toEqual(Phase.cases.Held.make({ reason: SIGN_IN, until: 9_000 }))
      yield* fold(event("evt_step", 3, "session.step.started", {}))
      expect((yield* row("ses_held")).phase).toEqual(Phase.cases.Running.make({}))
    })),
  )

  // An external agent's turn (an agy worker held on its logins' width) has no next Step: its plugin marks its hold over.
  const external = (marks: ReadonlyArray<Readonly<Record<string, Schema.Json>>>) =>
    Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      world.add("ses_held", ROOT, "running", 5)
      const { fold, row } = yield* start(world)
      yield* fold(event("evt_step", 2, "session.step.started", {}))
      yield* fold(event("evt_hold", 3, "session.retry.scheduled", { attempt: 1, at: 9_000, error: { type: "route.deferred", message: WIDTH } }))
      yield* Effect.forEach(marks, (metadata, n) => fold(event(`evt_meta_${n}`, 4 + n, "session.metadata.updated", { metadata })), { discard: true })
      return (yield* row("ses_held")).phase
    })
  const WIDTH = "agy: 4 running here, as many as the logins admit now (main 4); this one starts when one ends or a login widens."

  it.effect("an external agent's hold its plugin ends early, on the end that admits it, reads running on that mark", () =>
    Effect.scoped(Effect.gen(function* () {
      // The hold's note was seen at 43 (its until 9_000); a worker ended and the start was admitted at 44.
      expect(yield* external([{ agy: true, childHoldEnded: 44 }])).toEqual(Phase.cases.Running.make({}))
    })),
  )

  it.effect("an external agent's hold that ends at its until reads running on its plugin's mark", () =>
    Effect.scoped(Effect.gen(function* () {
      expect(yield* external([{ agy: true, childHoldEnded: 9_000 }])).toEqual(Phase.cases.Running.make({}))
    })),
  )

  it.effect("a child still held stays held: another metadata change, or a mark of an earlier hold, ends nothing", () =>
    Effect.scoped(Effect.gen(function* () {
      expect(yield* external([{ agy: true, childNote: "agy: started unpaced" }, { agy: true, childHoldEnded: 30 }])).toEqual(Phase.cases.Held.make({ reason: WIDTH, until: 9_000 }))
    })),
  )

  it.effect("a retry of a failed request stays a retry, not a hold", () =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      world.add("ses_held", ROOT, "running", 5)
      const { fold, row } = yield* start(world)
      yield* fold(event("evt_retry", 2, "session.retry.scheduled", { attempt: 2, at: 9_000, error: { type: "provider.rate-limit", message: "429" } }))
      const retried = yield* row("ses_held")
      expect(retried.phase).toEqual(Phase.cases.Running.make({}))
      expect(retried.diagnostic).toMatchObject(Diagnostic.cases.RetryScheduled.make({ cause: "Transient", attempt: 2, at: 9_000 }))
    })),
  )
})

describe("a child's row", () => {
  it.effect("costs no scan and one session read per idle child, whatever the number of stored records", () =>
    Effect.scoped(Effect.gen(function* () {
      const stored = 2000
      const read = 200
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      for (let index = 0; index < stored; index++) world.add(`ses_idle_${String(index).padStart(4, "0")}`, ROOT, "done", 5)
      // Live work elsewhere: under another root, so it reaches none of these rows.
      for (let index = 0; index < 4; index++) world.add(`ses_live_${index}`, "ses_other", "running", 5)
      world.sessions.set("ses_other", { id: "ses_other", parentID: "ses_elsewhere", created: 1, busy: Option.none(), idle: Option.none() })
      const { row } = yield* start(world)
      yield* row("ses_idle_0000")
      world.calls.scan = 0
      world.calls.get = 0
      for (let index = 1; index <= read; index++) yield* row(`ses_idle_${String(index).padStart(4, "0")}`)
      // Per child: its own session, then one ancestry walk per stored parent of live records (the
      // four share one: its link is kept, and the missing session above it is asked again), and no
      // read of a record that parent does not reach to the child; never a scan.
      expect({ scans: world.calls.scan / read, gets: world.calls.get / read }).toEqual({ scans: 0, gets: 1 + 1 })
    })),
  )

  it.effect("a new subscriber's location index reads under 64 KB for 100 keys whatever their values' sizes", () =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      for (let index = 0; index < 100; index++) world.add(`ses_big_${String(index).padStart(3, "0")}`, ROOT, "running", 5)
      const sampled = "x".repeat(64 * 1024)
      for (const key of world.store.keys()) {
        if (!key.startsWith(PREFIX)) continue
        const state = Option.flatMap(Option.fromUndefinedOr(world.store.get(key)), readStored)
        if (Option.isSome(state)) world.store.set(key, { ...state.value, sampled })
      }
      // The first subscriber on the old records builds and persists the small index from its one full scan.
      const first = yield* start(world)
      yield* first.fold({ id: "evt_exit_prime", created: 60, type: "shell.exited", location: { directory: DIRECTORY }, data: { id: "sh_missing" } })
      // A restart's subscriber reads only the small index.
      const second = yield* start(world)
      world.calls.bytesRead = 0
      yield* second.fold({ id: "evt_exit_restart", created: 61, type: "shell.exited", location: { directory: DIRECTORY }, data: { id: "sh_missing" } })
      expect(world.calls.bytesRead).toBeLessThan(64 * 1024)
    })),
  )

  it.effect("an earlier store's records stay found after the new code's first write, and after a restart", () =>
    Effect.scoped(Effect.gen(function* () {
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      const owners = Array.from({ length: 20 }, (_, index) => `ses_old_${String(index).padStart(2, "0")}`)
      for (const owner of owners) world.add(owner, ROOT, "owner", 5)
      const revOf = (child: string) => Option.map(readStored(world.store.get(`${PREFIX}${child}`)), (state) => state.rev)
      // The first thing the new code does on the earlier store is a write: a new child's record.
      world.sessions.set("ses_fresh", { id: "ses_fresh", parentID: ROOT, created: 5, busy: Option.some(30), idle: Option.none() })
      const first = yield* start(world)
      yield* first.fold({
        id: "evt_fresh", created: 30, type: "session.execution.started", location: { directory: DIRECTORY },
        durable: { aggregateID: "ses_fresh", seq: 1, version: 1 }, data: { sessionID: "ses_fresh" },
      })
      expect(Option.isSome(revOf("ses_fresh"))).toBe(true)
      // A restart reads the index the first wrote: an old owner's shell exit still reaches the old owner's record.
      const second = yield* start(world)
      for (const owner of [owners[0]!, owners[19]!]) {
        const before = revOf(owner)
        yield* second.fold({ id: `evt_exit_${owner}`, created: 61, type: "shell.exited", location: { directory: DIRECTORY }, data: { id: `sh_${owner}` } })
        expect(revOf(owner)).not.toEqual(before)
      }
    })),
  )

  it.effect("and a shell's owner answer as the full scan of the stored records did", () =>
    Effect.scoped(Effect.gen(function* () {
      for (let seed = 1; seed <= 25; seed++) {
        const next = random(seed * 7919)
        const world = host()
        world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
        const ids: Array<string> = []
        // A live grandchild under an idle child, and a shell owner, in every set.
        world.add("ses_a_idle", ROOT, "done", 5)
        world.add("ses_b_live", "ses_a_idle", "running", 5)
        world.add("ses_c_owner", ROOT, "owner", 5)
        ids.push("ses_a_idle", "ses_b_live", "ses_c_owner")
        for (let index = 0; index < 30; index++) {
          const id = `ses_${String(next(1000)).padStart(3, "0")}_${index}`
          const parent = Option.getOrElse(Option.fromUndefinedOr(ids[next(ids.length + 3)]), () => ROOT)
          world.add(id, parent, KINDS[next(KINDS.length)], 5)
          ids.push(id)
        }
        expect(fullScanRow(world, "ses_a_idle").phase._tag).toBe("Continuing")
        yield* agree(world, ids, next)
      }
    })),
  )

  it.effect("and agree with the full scan in trees nested 40 deep, the ancestry walk reaching the root at any depth, with sessions gone", () =>
    Effect.scoped(Effect.gen(function* () {
      for (let seed = 1; seed <= 4; seed++) {
        const next = random(seed * 104729)
        const world = host()
        world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
        const ids: Array<string> = []
        // A spine 40 deep: finished above, any kind from 34 down, live at its foot, so the top's
        // rows hang on whether the walk up from the live records below reaches them (it does, at any depth). Facts seen by this
        // server or an earlier one (seenIn 1 or 0) make a row's basis name which live record it drew on.
        for (let depth = 0; depth < 40; depth++) {
          const id = `ses_${String(next(1000)).padStart(3, "0")}_s${depth}`
          const kind = Match.value(depth).pipe(
            Match.when(39, (): Kind => "running"),
            Match.when((at) => at >= 34, (): Kind => KINDS[next(KINDS.length)]),
            Match.orElse((): Kind => "done"),
          )
          world.add(id, Option.getOrElse(Option.fromUndefinedOr(ids[depth - 1]), () => ROOT), kind, 5, next(2))
          ids.push(id)
        }
        // Branches off the spine's lower part, or off one another, or off the root.
        for (let index = 0; index < 12; index++) {
          const id = `ses_${String(next(1000)).padStart(3, "0")}_${index}`
          const parent = Option.getOrElse(Option.filter(Option.fromUndefinedOr(ids[34 + next(ids.length - 34)]), () => next(4) > 0), () => ROOT)
          world.add(id, parent, KINDS[next(KINDS.length)], 5, next(2))
          ids.push(id)
        }
        // A few sessions gone with their records kept: a walk through them stops.
        for (let gone = 0; gone < 3; gone++) world.sessions.delete(ids[40 + next(ids.length - 40)])
        // One shell three spine records claim (their sessions kept): its exit reaches the first in key order.
        for (let owners = 0; owners < 3; owners++) world.own(ids[next(40)], "sh_shared")
        yield* agree(world, ids, next, ["sh_shared"])
      }
    })),
  )

  it.effect("reads no session of a finished record its parent's ancestry does not reach to the child", () =>
    Effect.scoped(Effect.gen(function* () {
      const finished = 5000
      const world = host()
      world.sessions.set(ROOT, { id: ROOT, parentID: "", created: 1, busy: Option.none(), idle: Option.none() })
      world.add("ses_p", ROOT, "done", 5)
      // Finished siblings whose records still look live (their job marked running, or their round
      // superseded), so the full scan reads every one; and three live records.
      const kinds: ReadonlyArray<Kind> = ["halted", "superseded"]
      for (let index = 0; index < finished; index++) world.add(`ses_f_${String(index).padStart(4, "0")}`, "ses_p", kinds[index % 2], 5)
      world.add("ses_l_0", "ses_p", "running", 5)
      world.add("ses_l_1", "ses_p", "child", 5)
      world.add("ses_x", "ses_p", "done", 5)
      world.add("ses_x_live", "ses_x", "running", 5)
      const { row } = yield* start(world)
      yield* row("ses_l_0")
      const reads = 20
      world.calls.get = 0
      for (let index = 0; index < reads; index++) {
        const view = yield* row("ses_x")
        expect(view).toEqual({ ...fullScanRow(world, "ses_x"), revision: view.revision })
        expect(view.phase._tag).toBe("Continuing")
      }
      // Per read: ses_x itself (1), then its one live descendant (1). The walk from the finished
      // records' parent up (ses_p, its root: 2) reads what no read before said, once for all the reads.
      expect(world.calls.get).toBe(reads * (1 + 1) + 2)
    })),
  )
})

/** The rows, and a shell exit's owner, of the lifecycle on `world` against the full scan, before and after running work ends. */
const agree = Effect.fn("ChildLifecycleTest.agree")(function* (world: Host, ids: ReadonlyArray<string>, next: (below: number) => number, shared: ReadonlyArray<string> = []) {
  const { fold, row } = yield* start(world)
  const present = ids.filter((id) => world.sessions.has(id))
  const compare = Effect.fn("ChildLifecycleTest.compare")(function* () {
    for (const id of present) {
      const expected = fullScanRow(world, id)
      const actual = yield* row(id)
      expect(actual).toEqual({ ...expected, revision: actual.revision })
    }
  })
  yield* compare()
  // A shell's exit reaches the first owner in key order, and only it.
  for (const shell of ["sh_ses_c_owner", ...shared, ...ids.flatMap((id) => Option.toArray(Option.liftPredicate(`sh_${id}`, () => next(3) === 0)))]) {
    const owner = fullScanOwner(world, shell)
    const before = new Map(stored(world).map(({ key, state }) => [key, state.rev]))
    yield* fold({ id: `evt_exit_${shell}`, created: 50, type: "shell.exited", location: { directory: DIRECTORY }, data: { id: shell } })
    const moved = stored(world).flatMap(({ key, state }) =>
      Option.toArray(Option.liftPredicate(key, () => key !== `${PREFIX}ses_flush` && !Option.contains(Option.fromUndefinedOr(before.get(key)), state.rev))))
    expect(moved.every((key) => Option.contains(owner, key))).toBe(true)
    if (shell === "sh_ses_c_owner" || shared.includes(shell)) expect(moved).toEqual(Option.toArray(owner))
  }
  // Running work that ends leaves the index; the rows still answer as the full scan does.
  for (const id of present.filter((each) => Option.isNone(Option.filter(Option.fromUndefinedOr(world.sessions.get(each)), (session) => Option.isNone(session.idle))))) {
    const session = Option.getOrThrow(Option.fromUndefinedOr(world.sessions.get(id)))
    session.idle = Option.some(40)
    yield* fold({
      id: `evt_end_${id}`, created: 40, type: "session.execution.succeeded", location: { directory: DIRECTORY },
      durable: { aggregateID: id, seq: 3, version: 1 }, data: { sessionID: id },
    })
  }
  yield* compare()
})
