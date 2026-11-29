// The dock's law, over sequences of child events: a child starts, waits on a
// background shell, hands back, its shell ends, the parent reads the hand-back,
// the server restarts (every shell dies with it, a running child is resumed),
// and the TUI misses one owner notification. After every read the TUI makes,
// the rows the dock shows are exactly the children with work in flight, the
// header's count equals the rows, a row has a clock only while its child is in
// flight, and the subagents tool's state follows the child's record.
//
// The pipeline is the real one from the owner's facts to the drawn rows: the
// kernel's projection (`evolve`, `present`), the owner's answer (`ownerAnswer`),
// the TUI's view of it (`rowView`, `ownedSessionOf`), the rows (`subagents`,
// `visible`) and the count (`workingIDs`, `othersWorking`).
import { describe, expect, test } from "bun:test"
import type { Family, Session } from "@dotfiles/opencode-subagents/family"
import { ownedSessionOf } from "@dotfiles/opencode-subagents/opencode/view"
import { rowView } from "@dotfiles/opencode-subagents/solid/owner-rows"
import { live, subagents, visible } from "@dotfiles/opencode-subagents/subagent-row"
import { Data, Option, type Types } from "effect"
import { Fact, initial, present, Terminal, evolve, type Projection, type Snapshot } from "../../kernel/child-lifecycle.ts"
import { ownerAnswer } from "../../kernel/opencode/child-lifecycle.ts"
import { stateOf } from "../../kernel/subagents.ts"
import { MarkRead } from "../../wake/latch.ts"
import { othersWorking } from "../subagent.ts"
import { workingIDs } from "./family.ts"

const ROOT = "ses_root"
const HOUR = 3_600_000

type Child = {
  readonly id: string
  running: boolean
  shells: Set<string>
  busyAt: Option.Option<number>
  idleAt: Option.Option<number>
  outcome: Option.Option<"succeeded">
  state: Projection
}

type Event = Data.TaggedEnum<{
  start: { readonly child: number }
  shell: { readonly child: number }
  handBack: { readonly child: number }
  shellEnds: { readonly child: number }
  parentReads: {}
  restart: {}
  drop: {}
}>
const Event = Data.taggedEnum<Event>()

const inFlight = (child: Child) => child.running || child.shells.size > 0

/** The host and the kernel's owner, as one world the events move. */
class World {
  children: Child[]
  activation = 1
  seq = 0
  now = 0
  shellCount = 0
  /** The owner rows the TUI holds: refreshed at each read, kept through a missed notification. */
  shown: Map<string, ReturnType<typeof rowView>> = new Map()
  missNext = false

  constructor(count: number) {
    this.children = Array.from({ length: count }, (_, index) => ({
      id: `ses_child${index}`, running: false, shells: new Set<string>(),
      busyAt: Option.none(), idleAt: Option.none(), outcome: Option.none(), state: initial(`ses_child${index}`, ROOT),
    }))
  }

  private record(child: Child, fact: Fact) {
    child.state = evolve(child.state, { ...fact, seenIn: this.activation })
  }

  private start(child: Child) {
    this.seq++
    child.running = true
    child.busyAt = Option.some(this.now)
    this.record(child, Fact.cases.Execution.make({ child: child.id, parent: ROOT, segment: { point: { id: `evt_${this.seq}`, seq: this.seq, at: this.now } } }))
  }

  /** Applies `event`; whether the TUI reads the owner after it. */
  apply(event: Event): boolean {
    this.now += 7 * HOUR
    const read = !this.missNext
    this.missNext = false
    switch (event._tag) {
      case "start": {
        const child = this.children[event.child]!
        if (!child.running) this.start(child)
        break
      }
      case "shell": {
        const child = this.children[event.child]!
        if (!child.running) break
        const id = `sh_${++this.shellCount}`
        child.shells.add(id)
        this.record(child, Fact.cases.Work.make({ child: child.id, parent: ROOT, id, work: { kind: "Shell", running: true, at: this.now, native: true, backgrounded: true } }))
        break
      }
      case "handBack": {
        const child = this.children[event.child]!
        if (!child.running) break
        this.seq++
        child.running = false
        child.idleAt = Option.some(this.now)
        child.outcome = Option.some("succeeded")
        this.record(child, Fact.cases.Execution.make({
          child: child.id, parent: ROOT,
          segment: { point: { id: `evt_${this.seq}`, seq: this.seq, at: this.now }, terminal: Terminal.cases.Ended.make({ outcome: "succeeded", cause: "Unknown" }) },
        }))
        break
      }
      case "shellEnds": {
        const child = this.children[event.child]!
        for (const id of child.shells) this.record(child, Fact.cases.ShellRemoved.make({ child: child.id, parent: ROOT, id }))
        child.shells.clear()
        break
      }
      case "parentReads":
        break
      case "restart":
        // Every shell dies with the server and no fact of its end reaches the owner; a running child is resumed.
        this.activation++
        for (const child of this.children) {
          child.shells.clear()
          if (child.running) this.start(child)
        }
        this.shown = new Map()
        return true
      case "drop":
        this.missNext = true
        return true
    }
    return read
  }

  private answer(child: Child) {
    const snapshot: Types.Mutable<Snapshot> = { running: child.running }
    if (Option.isSome(child.busyAt)) snapshot.busyAt = child.busyAt.value
    if (Option.isSome(child.idleAt)) snapshot.idleAt = child.idleAt.value
    if (Option.isSome(child.outcome)) snapshot.outcome = child.outcome.value
    const view = present(child.state, snapshot, this.activation)
    const at = Option.getOrElse(Option.orElse(child.idleAt, () => child.busyAt), () => 0)
    return ownerAnswer(view, MarkRead.cases.Unreadable.make({}), at, child.state.rev)
  }

  /** The TUI's read of the owner: every child's answer now. */
  readOwner() {
    this.shown = new Map(this.children.map((child) => [child.id, rowView(this.answer(child))]))
  }

  family(): Family {
    const root: Session = { id: ROOT, time: { created: 0 }, running: true, shells: [], shellsRead: true, permissions: [], questions: [], messages: [] }
    return {
      root: ROOT,
      sessions: [
        root,
        ...this.children.flatMap((child, index) =>
          Option.toArray(Option.map(Option.fromUndefinedOr(this.shown.get(child.id)), (owned) =>
            // The host's shell registry lists the shells the world runs for the child.
            ownedSessionOf(child.id, { messages: [] }, { id: child.id, parentID: ROOT, time: { created: index + 1 } }, owned, { shells: [...child.shells].map((id) => ({ id, command: "sleep 600" })), read: true })))),
      ],
    }
  }

  inFlight(): ReadonlyArray<string> {
    return this.children.filter(inFlight).map((child) => child.id)
  }

  private started(): ReadonlyArray<Child> {
    return this.children.filter((child) => Option.isSome(child.busyAt))
  }

  /** The subagents tool's state for each child, from the same owner answer and the host's record. */
  toolStates(): ReadonlyArray<string> {
    return this.started().map((child) => stateOf({
      id: child.id, parentID: Option.some(ROOT), agent: "implementor", description: "unit",
      outcome: child.outcome, busy: child.busyAt, idle: child.idleAt,
      observation: this.answer(child).observation,
    }))
  }

  toolTruth(): ReadonlyArray<string> {
    return this.started().map((child) => ["done", "running"][Number(inFlight(child))]!)
  }
}

/** What the dock draws from the world: its rows, their clocks, and the header's count. */
const dock = (world: World) => {
  const family = world.family()
  const rows = visible(subagents(family, ROOT), world.now)
  return { rows, count: othersWorking(workingIDs(family), ROOT, () => true) }
}

/** The law at one read: what the dock and the tool say, beside what the world holds; the trace names a failure. */
const check = (world: World, trace: ReadonlyArray<Event>) => {
  const { rows, count } = dock(world)
  const said = {
    rows: rows.map((row) => row.id),
    count,
    clocks: rows.filter((row) => Option.isSome(Option.fromUndefinedOr(row.elapsed)) && !live(row.state)).map((row) => row.id),
    tool: world.toolStates(),
  }
  const truth = { rows: [...world.inFlight()], count: world.inFlight().length, clocks: new Array<string>(), tool: world.toolTruth() }
  expect(said, trace.map((event) => Object.values(event).join(" ")).join(", ")).toEqual(truth)
}

const run = (count: number, trace: ReadonlyArray<Event>) => {
  const world = new World(count)
  const done: Event[] = []
  for (const event of trace) {
    done.push(event)
    if (!world.apply(event) || event._tag === "drop") continue
    world.readOwner()
    check(world, done)
  }
}

/** A small seeded generator: the same sequences on every run. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

/** One event, by where `pick` falls among the events' shares. */
const eventAt = (pick: number, child: number): Event => {
  if (pick < 0.25) return Event.start({ child })
  if (pick < 0.45) return Event.shell({ child })
  if (pick < 0.65) return Event.handBack({ child })
  if (pick < 0.78) return Event.shellEnds({ child })
  if (pick < 0.86) return Event.parentReads()
  if (pick < 0.93) return Event.restart()
  return Event.drop()
}

describe("the dock's rows, its count and the tool's state follow the children's records", () => {
  test("the capture: two children that handed back with a shell running days before a restart leave the dock", () => {
    run(3, [
      Event.start({ child: 0 }), Event.shell({ child: 0 }), Event.handBack({ child: 0 }),
      Event.start({ child: 2 }), Event.shell({ child: 2 }), Event.handBack({ child: 2 }),
      Event.parentReads(), Event.restart(),
      Event.start({ child: 1 }), Event.shell({ child: 1 }), Event.parentReads(),
    ])
  })

  test("a child that handed back leaves at the read after, with no linger", () => {
    run(1, [Event.start({ child: 0 }), Event.handBack({ child: 0 }), Event.parentReads()])
  })

  test("a missed notification is corrected at the next read", () => {
    run(2, [Event.start({ child: 0 }), Event.drop(), Event.handBack({ child: 0 }), Event.start({ child: 1 })])
  })

  test("random sequences of child events", () => {
    const next = random(20_261_128)
    for (let round = 0; round < 400; round++) {
      const count = 1 + Math.floor(next() * 3)
      const trace = Array.from({ length: 4 + Math.floor(next() * 20) }, () => {
        const child = Math.floor(next() * count)
        return eventAt(next(), child)
      })
      run(count, trace)
    }
  })
})
