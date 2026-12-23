// The owner's answers through a refetch, as the Prime strip and the dock draw
// them (`visible` over the family, and the count of who works): a long root
// with hundreds of children that finished weeks ago and four that work now.
// Its event stream reconnects after a service restart (`server.connected`) and
// host work keeps arriving (`shell.created`, a job's update) while the owner's
// read is in flight. Every list the reader publishes is checked, so a list
// painted for a single frame counts: the strip may never draw a child of an
// earlier run, nor drop a live one, and the count always equals the rows drawn.
import { describe, expect, test } from "bun:test"
import { Effect, Option, Queue } from "effect"
import { it } from "effect-bun-test"
import type { RowsReply } from "../../kernel/opencode/child-row.ts"
import { Phase } from "../../kernel/child-lifecycle.ts"
import { RowFact } from "../../kernel/child-row.ts"
import { MarkRead } from "../../wake/latch.ts"
import type { OwnedRow, Session } from "../family.ts"
import { message, read, type Reads, type SessionInfo } from "../opencode/view.ts"
import { subagents, visible, type Wait } from "../subagent-row.ts"
import { worksNow } from "../works.ts"
import { followOwner, type ReadRows, rowView } from "./owner-rows.ts"

const DAY = 86_400_000
/** Three weeks after the old children ended. */
const NOW = 21 * DAY
const OLD = Array.from({ length: 300 }, (_, index) => `ses_old${String(index).padStart(3, "0")}`)
const LIVE = ["ses_live0", "ses_live1", "ses_live2", "ses_live3"]
const CHILDREN = [...OLD, ...LIVE]
const LOCATION = { directory: "/scratch/root" }
const isLive = (child: string) => LIVE.includes(child)

/** The owner's answer for `child` at `revision`: the old ones settled weeks ago, the live ones running. */
const answer = (child: string, revision: number) => {
  const live = Option.liftPredicate(child, isLive)
  return {
    child,
    mark: MarkRead.cases.Unreadable.make({}),
    observation: {
      version: 1 as const,
      child,
      revision,
      basis: "current" as const,
      phase: Option.match(live, {
        onSome: () => Phase.cases.Running.make({}),
        onNone: () => Phase.cases.Settled.make({ outcome: "succeeded", cause: "Unknown" }),
      }),
    },
    at: Option.match(live, { onSome: () => NOW - 60_000, onNone: () => 1_000 }),
    fact: RowFact.cases.NoFact.make({}),
  }
}

const infos = new Map<string, SessionInfo>([
  ["root", { id: "root", time: { created: 0 } }],
  ...CHILDREN.map((id, index) => [id, { id, parentID: "root", time: { created: index + 1 } }] as const),
])

/** What the strip draws from one published answer: its rows' ids, and the dock's count of who works. */
const drawn = (reads: Reads<typeof LOCATION>, rows: ReadonlyArray<OwnedRow>) => {
  const family = read(reads, "root", LOCATION, message, new Map(rows.map((row) => [row.child, row])))
  const works = worksNow(family)
  return {
    rows: visible(subagents(family, "root"), NOW).map((row) => row.id),
    count: family.sessions.filter((session) => session.id !== "root" && Option.isSome(Option.fromUndefinedOr(works(session.id)))).length,
  }
}

it.effect("a reconnect and host work during a refetch never draw an old child, never drop a live one, and the count equals the rows", () =>
    Effect.gen(function* () {
      const published = yield* Queue.unbounded<ReadonlyArray<OwnedRow>>()
      const handlers = new Set<(event: { readonly details: object }) => void>()
      const reads: Reads<typeof LOCATION> = {
        listen: (handler) => {
          handlers.add(handler)
          return () => handlers.delete(handler)
        },
        session: {
          get: (id) => infos.get(id),
          root: () => "root",
          family: () => ["root", ...CHILDREN],
          status: (id) => Option.match(Option.liftPredicate(id, isLive), { onSome: () => "running" as const, onNone: () => "idle" as const }),
          permission: { list: () => [] },
          form: { list: () => [] },
          message: { list: () => [] },
        },
        shell: { list: () => [] },
      }
      // Each read is answered at the next revision once the scheduler runs again: the events emitted with its
      // start land while it is in flight.
      let revision = 0
      const readRows: ReadRows<never> = (children) =>
        Effect.yieldNow.pipe(
          Effect.map((): RowsReply => {
            revision++
            return { rows: children.map((child) => answer(child, revision)) }
          }),
        )
      // Events emitted together, as a burst arrives: the first starts a read, the rest land while it is in flight.
      const emit = (...types: ReadonlyArray<string>) =>
        Effect.sync(() => types.forEach((type) => handlers.forEach((handler) => handler({ details: { type, data: {} } }))))
      /** Checks the next list the strip draws. */
      const check = Effect.gen(function* () {
        const shown = drawn(reads, yield* Queue.take(published))
        expect(shown.rows).toEqual(LIVE)
        expect(shown.count).toBe(shown.rows.length)
      })
      const stop = followOwner(readRows)(reads, CHILDREN, (rows) => {
        Queue.offerUnsafe(published, rows)
      })
      yield* check
      // The service restarted: the event stream reconnects, and host work arrives while the read it starts is in
      // flight: that read's answer (superseded), then the coalesced read's.
      yield* emit("server.connected", "shell.created")
      yield* check
      yield* check
      // More host work in a burst.
      yield* emit("experimental.job.updated", "shell.exited")
      yield* check
      yield* check
      expect(revision).toBe(5)
      // Nothing else was painted.
      expect(yield* Queue.clear(published)).toEqual([])
      yield* Effect.sync(stop)
    }),
)

// The law of a long family's reads (server-reads-per-session): after the first read, an event that names one child's
// session (its shell's start and end, its execution, its job) has the owner read that child's row alone, whatever the
// family's size; an event of a session outside the family reads none. Before, every such event read every child's
// row, so a busy family of N children cost N rows per event and N² a second.
type Field = string | { readonly [key: string]: Field }
/** A host event as the reader hears it. */
type HostEvent = { readonly type: string; readonly data: { readonly [key: string]: Field } }
describe("a family's reads per event do not grow with its children", () => {
  const followed = (size: number) =>
    Effect.gen(function* () {
      const old = Array.from({ length: size }, (_, index) => `ses_old${index}`)
      const children = [...old, ...LIVE]
      const handlers = new Set<(event: { readonly details: object }) => void>()
      const reads: Reads<typeof LOCATION> = {
        listen: (handler) => {
          handlers.add(handler)
          return () => handlers.delete(handler)
        },
        session: {
          get: (id) => infos.get(id),
          // Another root's session is its own root; every other session is this family's.
          root: (id) => Option.getOrElse(Option.liftPredicate(id, (each) => each === "ses_elsewhere"), () => "root"),
          family: () => ["root", ...children],
          status: () => "idle" as const,
          permission: { list: () => [] },
          form: { list: () => [] },
          message: { list: () => [] },
        },
        shell: { list: () => [] },
      }
      const asked: Array<number> = []
      const published = yield* Queue.unbounded<ReadonlyArray<OwnedRow>>()
      const readRows: ReadRows<never> = (wanted) => Effect.sync((): RowsReply => {
        asked.push(wanted.length)
        return { rows: wanted.map((child) => answer(child, 1)) }
      })
      const stop = followOwner(readRows)(reads, children, (rows) => Queue.offerUnsafe(published, rows))
      const settle = Effect.gen(function* () {
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      })
      yield* Queue.take(published)
      const send = (details: HostEvent) => Effect.sync(() => handlers.forEach((handler) => handler({ details })))
      const events: ReadonlyArray<HostEvent> = [
        { type: "shell.created", data: { info: { id: "sh_1", metadata: { sessionID: LIVE[0] } } } },
        { type: "shell.exited", data: { id: "sh_1" } },
        { type: "shell.deleted", data: { id: "sh_1" } },
        { type: "session.execution.started", data: { sessionID: LIVE[1] } },
        { type: "experimental.job.updated", data: { info: { sessionID: LIVE[2] } } },
        { type: "session.execution.succeeded", data: { sessionID: "ses_elsewhere" } },
      ]
      for (const event of events) {
        yield* send(event)
        yield* settle
      }
      const rows = (yield* Queue.clear(published)).map((list) => list.length)
      yield* Effect.sync(stop)
      return { first: asked[0], after: asked.slice(1), rows }
    })
  it.effect("one row per event that names a child, none for a session outside the family, at 10 and 300 children", () =>
    Effect.gen(function* () {
      for (const size of [10, 300]) {
        const { first, after, rows } = yield* followed(size)
        expect(first).toBe(size + LIVE.length)
        expect(after).toEqual([1, 1, 1, 1, 1])
        // Each list published is the row read: the rows not read stay as shown, and nothing walks them.
        expect(rows).toEqual([1, 1, 1, 1, 1])
      }
    }),
  )
})

// The law of a lost shell under a long family (server-reads-per-session r2; cmd/prime/prime-dock-lost-shell.sim.test.tsx
// is its sim): a child's shell starts, the owner's answer is shown, the shell is lost (its end and its deletion), and a
// newer answer comes on the root's next host event (a prompt the root queues): that event reads the child's row again,
// so the newer answer, judged by the registry without the shell, replaces the one shown.
it.effect("a lost shell's child is read again on the root's next host event", () =>
  Effect.gen(function* () {
    const child = LIVE[0]
    const children = [...OLD.slice(0, 10), child]
    const handlers = new Set<(event: { readonly details: object }) => void>()
    const reads: Reads<typeof LOCATION> = {
      listen: (handler) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      session: {
        get: (id) => infos.get(id),
        root: () => "root",
        family: () => ["root", ...children],
        status: () => "idle" as const,
        permission: { list: () => [] },
        form: { list: () => [] },
        message: { list: () => [] },
      },
      shell: { list: () => [] },
    }
    const asked: Array<ReadonlyArray<string>> = []
    const published = yield* Queue.unbounded<ReadonlyArray<OwnedRow>>()
    const readRows: ReadRows<never> = (wanted) => Effect.sync((): RowsReply => {
      asked.push(wanted)
      return { rows: wanted.map((each) => answer(each, asked.length)) }
    })
    const stop = followOwner(readRows)(reads, children, (rows) => Queue.offerUnsafe(published, rows))
    const settle = Effect.gen(function* () {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
    })
    const send = (details: LostShellEvent) => Effect.sync(() => handlers.forEach((handler) => handler({ details })))
    yield* settle
    yield* send({ type: "shell.created", data: { info: { id: "sh_lost", metadata: { sessionID: child } } } })
    yield* settle
    yield* send({ type: "shell.exited", data: { id: "sh_lost" } })
    yield* send({ type: "shell.deleted", data: { id: "sh_lost" } })
    yield* settle
    const before = asked.length
    yield* send({ type: "session.inbox.enqueued", data: { sessionID: "root" } })
    yield* settle
    yield* Effect.sync(stop)
    expect(asked.slice(before).some((wanted) => wanted.includes(child))).toBe(true)
    // The finished children are not read again for the root's work.
    expect(asked.slice(before).flat().filter((each) => each !== child)).toEqual([])
  }),
)
// An owner that cannot answer (no rows RPC, as in a sim with no owner) is not asked again in a loop: the read that
// went unanswered leaves the native rows, and only the next event that may change a row reads them all again.
it.effect("an owner that cannot answer is asked once per event, not in a loop", () =>
  Effect.gen(function* () {
    const children = OLD.slice(0, 5)
    const handlers = new Set<(event: { readonly details: object }) => void>()
    const reads: Reads<typeof LOCATION> = {
      listen: (handler) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      session: {
        get: (id) => infos.get(id),
        root: () => "root",
        family: () => ["root", ...children],
        status: () => "idle" as const,
        permission: { list: () => [] },
        form: { list: () => [] },
        message: { list: () => [] },
      },
      shell: { list: () => [] },
    }
    let asked = 0
    const readRows: ReadRows<string> = () => Effect.suspend(() => {
      asked++
      return Effect.fail("no owner")
    })
    const stop = followOwner(readRows)(reads, children, () => {})
    const settle = Effect.gen(function* () {
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow
    })
    yield* settle
    const first = asked
    yield* Effect.sync(() => handlers.forEach((handler) => handler({ details: { type: "session.execution.started", data: { sessionID: children[0] } } })))
    yield* settle
    yield* Effect.sync(stop)
    expect(first).toBe(1)
    expect(asked).toBe(2)
  }),
)
type LostShellField = string | { readonly [key: string]: LostShellField }
type LostShellEvent = { readonly type: string; readonly data: { readonly [key: string]: LostShellField } }

// The dock's row of a running subagent whose request the pool holds on its Step (the owner's `Held` phase): it reads
// as a held start does, `held: <what holds it>`, never working. One law per reason the pool holds a Step for
// (pool-hold-resume handback §2), in the pool's own words.
describe("a subagent the pool holds on its Step, in the dock", () => {
  const AT = Date.parse("2026-11-04T13:00:00Z")
  const OPENS = Date.parse("2026-11-04T14:20:00Z")
  const cause = (what: string) => ({ on: "held", what, until: OPENS }) as const
  const POOL_HOLDS: ReadonlyArray<readonly [string, Wait]> = [
    ["dotfiles-opencode.pool: every pool account needs a new sign-in (store:a, store:b). Sign in to them again; it may go again at Nov 4, 2026, 9:21:00 AM EST if a login is signed in.", { on: "held", what: "sign-in" }],
    ["dotfiles-opencode.pool: all pool accounts are held; it may go again at Nov 4, 2026, 9:20:00 AM EST", cause("all pool accounts are held")],
    ["dotfiles-opencode.pool: every pool account is held or refused claude-x (the provider's refusal of that model; its other models still go out); it may go again at Nov 4, 2026, 9:20:00 AM EST", cause("every pool account is held or refused claude-x")],
    ["held by the pool until Nov 4, 2026, 9:20:00 AM EST: not an error of the task; retry at or after that time. dotfiles-opencode.pool: the request is held: the week's pace is ahead of its even line", cause("the week's pace is ahead of its even line")],
    ["dotfiles-opencode.pool: the request is held: the pool could not confirm its current holds; retry the hold store read; it may go again at Nov 4, 2026, 9:20:00 AM EST", cause("the pool could not confirm its current holds")],
    ["dotfiles-opencode.pool: the request is held: a login's hold record is unreadable; the pool checks fresh authenticated usage after its recheck time; it may go again at Nov 4, 2026, 9:20:00 AM EST", cause("a login's hold record is unreadable")],
    ["dotfiles-opencode.pool: the request is held: no login that passed the dispatch check is still available; it may go again at Nov 4, 2026, 9:20:00 AM EST", cause("no login that passed the dispatch check is still available")],
  ]
  const dock = (reason: string) => {
    const answer = {
      child: "a", mark: MarkRead.cases.Unreadable.make({}), at: AT, fact: RowFact.cases.NoFact.make({}),
      observation: { version: 1 as const, child: "a", revision: 3, basis: "current" as const, phase: Phase.cases.Held.make({ reason, until: OPENS }) },
    }
    const root: Session = { id: "root", time: { created: 0 }, running: true, shells: [], shellsRead: true, permissions: [], questions: [], messages: [] }
    const child: Session = { ...root, id: "a", parentID: "root", agent: "worker", time: { created: 1, busy: AT }, ...rowView(answer) }
    return subagents({ root: "root", sessions: [root, child] }, "root", { timeZone: "UTC" }).map((row) => [row.state, row.wait])
  }
  for (const [reason, wait] of POOL_HOLDS)
    test(`reads its hold, what and until, for: ${reason.slice(0, 70)}…`, () => {
      expect(dock(reason)).toEqual([["latched", wait]])
    })
})
