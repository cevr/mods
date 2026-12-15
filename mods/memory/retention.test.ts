// The retention rule (retention.ts) over random forests: random parents (some lost, as a half-finished delete
// leaves them), random activity times, random live markers and random retentions. Exactly the trees the rule names
// are chosen, none holds a protected session, none is ever chosen in part, and a longer retention never chooses more.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { chosen, DAY_MS, type Guard, GUARDS, type SessionFact, staleTrees, Summary, summaryLine, treesOf } from "./retention.ts"

const NOW = Date.UTC(2026, 11, 2)

/** mulberry32: a seeded draw in [0, 1). */
const drawer = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface World {
  readonly sessions: ReadonlyArray<SessionFact>
  readonly guards: ReadonlyMap<string, ReadonlyArray<Guard>>
  readonly days: number
}

/** A root three times in ten, a lost parent once in twenty, else an earlier session. */
const parentOf = (i: number, draw: () => number): Option.Option<string> => {
  const roll = draw()
  if (i === 0 || roll < 0.3) return Option.none()
  if (roll < 0.35) return Option.some(`ses_gone${i}`)
  return Option.some(`ses_${Math.floor(draw() * i)}`)
}

const worldOf = (seed: number): World => {
  const draw = drawer(seed)
  const count = Math.floor(draw() * 40)
  const sessions: Array<SessionFact> = []
  for (let i = 0; i < count; i++) {
    const parentID = parentOf(i, draw)
    sessions.push({
      id: `ses_${i}`,
      parentID,
      activity: NOW - Math.floor(draw() * 70 * DAY_MS),
      running: draw() < 0.04,
      archived: draw() < 0.04,
    })
  }
  const guards = new Map<string, ReadonlyArray<Guard>>()
  for (const session of sessions) if (draw() < 0.08) guards.set(session.id, [GUARDS[Math.floor(draw() * GUARDS.length)]!])
  return { sessions, guards, days: 1 + Math.floor(draw() * 60) }
}

/** The reference: each session's root by walking its parents while they are here, then the rule as written. */
const reference = (world: World, days: number) => {
  const byID = new Map(world.sessions.map((session) => [session.id, session]))
  const rootOf = (session: SessionFact): string => {
    let at = session
    for (;;) {
      const parent = Option.flatMap(at.parentID, (id) => Option.fromNullishOr(byID.get(id)))
      if (Option.isNone(parent)) return at.id
      at = parent.value
    }
  }
  const members = new Map<string, Array<SessionFact>>()
  for (const session of world.sessions) members.set(rootOf(session), [...(members.get(rootOf(session)) ?? []), session])
  const cutoff = NOW - days * DAY_MS
  const named = [...members.entries()].filter(([, tree]) =>
    tree.every((session) => session.activity < cutoff && !session.running && !session.archived && (world.guards.get(session.id) ?? []).length === 0),
  )
  return { members, named: new Set(named.map(([root]) => root)) }
}

const SEEDS = Array.from({ length: 600 }, (_, i) => i + 1)

describe("the retention rule over random forests", () => {
  test("exactly the trees the rule names are chosen, whole, and none holds a protected session", () => {
    let reached = 0
    for (const seed of SEEDS) {
      const world = worldOf(seed)
      const picked = chosen(world.sessions, world.guards, NOW, world.days)
      const { members, named } = reference(world, world.days)
      expect(new Set(picked.map((tree) => tree.root)), `seed ${seed}`).toEqual(named)
      reached += picked.length
      for (const tree of picked) {
        expect(new Set(tree.ids), `seed ${seed}: the whole tree of ${tree.root}`).toEqual(new Set((members.get(tree.root) ?? []).map((session) => session.id)))
        for (const id of tree.ids) {
          const session = world.sessions.find((each) => each.id === id)!
          expect(session.running || session.archived || (world.guards.get(id) ?? []).length > 0, `seed ${seed}: ${id} protected`).toBe(false)
        }
      }
    }
    // A law no case reaches proves little.
    expect(reached).toBeGreaterThan(200)
  })

  test("a longer retention never chooses more", () => {
    for (const seed of SEEDS) {
      const world = worldOf(seed)
      const shorter = new Set(chosen(world.sessions, world.guards, NOW, world.days).map((tree) => tree.root))
      for (const longer of [world.days + 1, world.days + 7, world.days * 2]) {
        const more = chosen(world.sessions, world.guards, NOW, longer)
        for (const tree of more) expect(shorter.has(tree.root), `seed ${seed}: ${tree.root} at ${longer} days`).toBe(true)
      }
    }
  })

  test("a 31-day-old child under a root active yesterday keeps its tree; a lost parent makes its child a root", () => {
    const sessions: ReadonlyArray<SessionFact> = [
      { id: "ses_root", parentID: Option.none(), activity: NOW - DAY_MS, running: false, archived: false },
      { id: "ses_child", parentID: Option.some("ses_root"), activity: NOW - 31 * DAY_MS, running: false, archived: false },
      { id: "ses_orphan", parentID: Option.some("ses_gone"), activity: NOW - 40 * DAY_MS, running: false, archived: false },
    ]
    expect(treesOf(sessions).map((tree) => tree.root).sort()).toEqual(["ses_orphan", "ses_root"])
    expect(staleTrees(sessions, NOW, 30).map((tree) => tree.root)).toEqual(["ses_orphan"])
  })

  test("the summary line holds counts only", () => {
    expect(summaryLine(Summary.Done({ removedTrees: 2, removedSessions: 7, kept: { protected: 1, incomplete: 2, projectNotIndexed: 3, ledgerUnread: 0, noProject: 0, noted: 0 }, failed: 0, waiting: 3 }))).toBe(
      "memory retention: removed 2 trees (7 sessions), kept: protected 1, incomplete 2, project-not-indexed 3, ledger-unread 0, no-project 0, 0 failed, 3 waiting, noted 0",
    )
    expect(summaryLine(Summary.Busy({ busy: 4 }))).toBe("memory retention: skipped, 4 sessions running")
  })
})
