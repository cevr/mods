// LV-3 at the plugins (mods/log-view/SPEC.md, section LV-3; laws T1 and T3): the cache the plugins keep is the fold
// of the session log, rebuilt from it, and a removed session's live unit is not lost.
//
// The real orchestrate plugin and the real memory plugin run on the simulated host, the memory plugin beside a
// stand-in for the fork's session tools (../memory/lv3-world.ts: the installed read path). Sessions make
// state-carrying calls: orchestrate's own lane, and a stand-in for kernel cells whose results carry the records given.
//
// No law here names what starts a scan (a timer, an event, a read: the plan leaves it to the implementor). Each gives
// the plugins ten virtual minutes with no activity, asks orchestrate's retention index once (the read plan 7.4 ii puts
// on the cache), then looks for the cache where the shared store keeps it (a key shared:<project>:logview:<key>) in
// whichever plugin's storage holds it. An eager scanner and a lazy one both pass.
//
// - T1: after generated activity in two sessions with a /compact in the middle, the cache is foldStores over every
//   record the calls wrote; with its rows wiped, the cache the plugins rebuild is the same bytes (SHA-256) as before.
// - T3: the owner removes a session holding an open unit: a tombstone of at most 1 KiB is kept for it, and the unit is
//   in the cache as it was, also after the cache is wiped and rebuilt.
import { Effect, Schema } from "effect"
import * as MemoryFiles from "../../mods/memory/memory/files.ts"
import { foldBytes, type Head, hashOf, headOf, jobRecord, laneRecord, queueRecord, rowsRecord } from "../../mods/log-view/lv3-laws.ts"
import { INDEX } from "../../mods/orchestrate/retention-index.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { cacheIn, compactIn, makeForkSession, makeKeeper, RECORD_TOOL, recordsOf, recordTool, tombstonesIn, turnIn, wipeCacheIn } from "../memory/lv3-world.ts"
import { liveWith, make } from "../memory/server.ts"
import { boot, PROBE, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/logview-sync.sim.test.ts")

const DB = "/scratch/state/memory.db"
/** The quiet the plugins get before a law looks at the cache. */
const QUIET_MS = 10 * 60_000
/** A tombstone's ceiling, bytes as stored. */
const TOMBSTONE_MAX = 1024

const open = Effect.fn("LogviewSync.open")(function* (seed: number) {
  const run = yield* boot(seed, true, { unitsAnswer: true })
  const files = yield* MemoryFiles.make
  const keeper = makeKeeper()
  const fork = makeForkSession(run.world, keeper)
  yield* run.world.load(keeper.plugin, { directory: WORK })
  yield* run.world.load(recordTool, { directory: WORK })
  yield* run.world.load(fork.beside(make(liveWith(files.files))), { directory: WORK, options: { path: DB, retention: false } })
  const call = turnIn(run.world, PROBE)
  const minted = { seq: new Map<string, number>(), tick: 0 }
  /** A record written into sessionID's log on a call's metadata, its seq the session's next. */
  const write = (sessionID: string, record: (head: Head) => Schema.Json) =>
    Effect.suspend(() => {
      const seq = (minted.seq.get(sessionID) ?? 0) + 1
      minted.seq.set(sessionID, seq)
      minted.tick += 1
      return call(sessionID, RECORD_TOOL, { records: [record(headOf("rec-" + sessionID + "-" + seq, seq, sessionID, minted.tick))] })
    })
  /** Ten quiet minutes, one ask of orchestrate's index (answered or not), then the cache as the plugins left it. */
  const synced = Effect.gen(function* () {
    yield* run.world.advance(QUIET_MS)
    yield* Effect.exit(run.world.rpc(INDEX.id, "index", {}))
    return yield* cacheIn(run.world)
  })
  return { ...run, keeper, call, write, synced, compact: compactIn(run.world) }
})

seeded("T1: after generated activity and a /compact the plugins' cache is the fold of the log, and wiped it is rebuilt to the same bytes", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const roots = [yield* run.world.session(WORK), yield* run.world.session(WORK)]
    const state = { random: (seed + 1) >>> 0, queueRev: 0, round: 0 }
    const below = (bound: number) => {
      state.random = (Math.imul(state.random, 1_664_525) + 1_013_904_223) >>> 0
      return state.random % bound
    }
    const root = () => roots[below(roots.length)] ?? ""
    // A state-carrying call of the real plugin, then a unit the kernel stand-in opens.
    yield* run.call(roots[0] ?? "", "orchestrate", { action: "lane", unit: "billing", purpose: "Bill each seat once" })
    yield* run.write(roots[1] ?? "", (head) => laneRecord(head, "unit-sync"))
    for (let step = 0; step < 9; step += 1) {
      if (step === 4) yield* run.compact(roots[0] ?? "")
      const kind = below(3)
      if (kind === 0) {
        state.queueRev += 1
        yield* run.write(root(), (head) => queueRecord(head, state.queueRev, ["running", "waiting", "done"].slice(0, 1 + below(3))))
      }
      if (kind === 1) {
        state.round += 1
        yield* run.write(root(), (head) => rowsRecord(head, "unit-sync", "open", "implement", state.round))
      }
      if (kind === 2) yield* run.write(root(), (head) => jobRecord(head, "job-" + step, below(2)))
    }
    const written = recordsOf(run.world, run.keeper)
    expect(written.length).toBeGreaterThanOrEqual(10)
    const fold = foldBytes(written)

    const first = yield* run.synced
    expect(first.stores).toBe(fold)

    expect(wipeCacheIn(run.world)).toBeGreaterThan(0)
    const rebuilt = yield* run.synced
    expect({ rows: hashOf(rebuilt.rows), stores: rebuilt.stores }).toEqual({ rows: hashOf(first.rows), stores: fold })
  }).pipe(Effect.scoped),
)

seeded("T3: the owner removes a session holding an open unit: a tombstone of at most 1 KiB is kept, and the unit stays in the cache through a wipe and a rebuild", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* open(seed)
    const orphan = yield* run.world.session(WORK)
    const stays = yield* run.world.session(WORK)
    yield* run.write(orphan, (head) => laneRecord(head, "unit-orphan"))
    yield* run.write(orphan, (head) => rowsRecord(head, "unit-orphan", "open", "implement", 1))
    yield* run.write(stays, (head) => queueRecord(head, 1, ["running"]))
    const before = yield* run.synced
    expect(before.units).toContain("unit-orphan")

    yield* run.world.remove(orphan)
    const after = yield* run.synced
    const tombstone = tombstonesIn(run.world, orphan)
    expect({ keys: tombstone.keys, within: tombstone.bytes <= TOMBSTONE_MAX, units: after.units }).toEqual({ keys: 1, within: true, units: before.units })

    expect(wipeCacheIn(run.world)).toBeGreaterThan(0)
    expect((yield* run.synced).units).toBe(before.units)
    // The session that stays has no tombstone: only a removed session's live unit needs one.
    expect(tombstonesIn(run.world, stays).keys).toBe(0)
  }).pipe(Effect.scoped),
)
