// LV-2b T4 (mods/log-view/SPEC.md, section LV-2b): the two QueueStore implementations agree.
//
// The sims run the queue plugin on the memory store (sim/plugins.ts `queue`); production runs it on the file store
// (cmd/queue/server.ts `live`). A law that holds on one and not the other hides what the other does: the verifier's
// I1 (an ask kept on a done item) could not show in a sim. So the store's normalisation is stated here as a law every
// QueueStore owes, and the two implementations are held to each other under the store laws (mods/queue/laws.ts: a
// write answers the queue as stored, exactly what the next read gives):
//
// - the normal form: a store keeps an item's `ask` only in a state that can wait on one (needs-you, waiting), and
//   every other field of the item, the revision and the touch times as written;
// - a read written back changes nothing (the normal form is a fixed point);
// - parity: over generated writes and removes, the memory store and the file store answer every write alike and read
//   alike after it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, type Scope } from "effect"
import { expect, it } from "effect-bun-test"
import type { Item, State } from "../item.ts"
import * as MemoryStore from "../memory/store.ts"
import type { Snapshot } from "../queue.ts"
import { QueueStore } from "../service.ts"
import * as FileStore from "./store.ts"

const SESSION = "ses_a"

interface Kind {
  readonly name: string
  readonly open: Effect.Effect<QueueStore["Service"], never, Scope.Scope | FileSystem.FileSystem>
}

const opened = (layer: Layer.Layer<QueueStore>) => Effect.map(Layer.build(layer), (context) => Context.get(context, QueueStore))

const memoryKind: Kind = { name: "memory", open: Effect.suspend(() => opened(MemoryStore.layer(MemoryStore.empty()))) }
const fileKind: Kind = {
  name: "file",
  open: Effect.flatMap(Effect.orDie(Effect.flatMap(FileSystem.FileSystem, (files) => files.makeTempDirectoryScoped({ prefix: "lv2b-queue-parity-" }))), (dir) =>
    opened(FileStore.layer(dir)),
  ),
}

/** ORACLE (pure, tiny): the normal form of a queue, the states that can wait on an ask as mods/queue/item.ts names them. */
const WAITS: ReadonlyArray<State> = ["needs-you", "waiting"]
const normalItem = (item: Item): Item => {
  const { ask: _ask, ...rest } = item
  if (!WAITS.includes(item.state)) return rest
  return item
}
const normal = (snapshot: Snapshot): Snapshot => ({ ...snapshot, items: snapshot.items.map(normalItem) })

/** A small seeded generator (mulberry32), so a failing sequence replays from its seed. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const STATES: Arr.NonEmptyReadonlyArray<State> = ["needs-you", "running", "waiting", "scheduled", "next", "done"]
const IDS: ReadonlyArray<string> = ["a", "b", "c", "d"]

/** An item in any state with any of its fields, an ask on any state among them (an agent's patch may leave one). */
const itemOf = (random: () => number, id: string): Item => {
  const sometimes = <A extends object>(chance: number, fields: A): Partial<A> => Option.getOrElse(Option.liftPredicate(fields, () => random() < chance), () => ({}))
  const state = Option.getOrElse(Arr.get(STATES, Math.floor(random() * STATES.length)), () => Arr.headNonEmpty(STATES))
  return {
    id,
    text: `Item ${id} ${Math.floor(random() * 3)}`,
    state,
    owner: "mine",
    ...sometimes(0.6, { ask: `q${1 + Math.floor(random() * 3)}` }),
    ...sometimes(0.3, { who: "wC:p6", detail: "pane 3" }),
    ...sometimes(0.3, { session: "ses_child", unit: "lv-2b", level: "red" as const }),
    ...sometimes(0.3, { after: ["z"], on: { accepted: "land" }, choices: [{ label: "Yes", description: "Ship it" }, { label: "No" }] }),
    ...sometimes(0.3, { at: "2099-01-01T00:00:00.000Z" }),
    ...sometimes(0.3, { wake: "w0ab12c", commits: ["c0ffee1", "abc1234"] }),
    ...sometimes(0.3, { doneAt: 1_700_000_000_000 }),
    ...sometimes(0.3, { answered: { answer: "Yes", at: 1_700_000_000_001 } }),
  }
}

const snapshotOf = (random: () => number, revision: number): Snapshot => {
  const items = IDS.flatMap((id) => Arr.filter([id], () => random() < 0.6)).map((id) => itemOf(random, id))
  const touched = Object.fromEntries(items.map((item) => [item.id, 1_700_000_000_000 + revision]))
  return { revision, items, ...Option.getOrElse(Option.liftPredicate({ touched }, () => random() < 0.8), () => ({})) }
}

const SEEDS = Array.from({ length: 40 }, (_, at) => at + 1)
const snapshotsOf = (seed: number): ReadonlyArray<Snapshot> => {
  const random = randomOf(seed)
  return Array.from({ length: 12 }, (_, at) => snapshotOf(random, at + 1))
}

/** The verifier's I1 as a stored queue: an ask on a done item beside one on an item that waits on it. */
const I1: Snapshot = {
  revision: 3,
  items: [
    { id: "gate", text: "Approve rollout", state: "needs-you", owner: "mine", ask: "q2" },
    { id: "word", text: "Wait for owner", state: "done", owner: "mine", ask: "q1", doneAt: 1_700_000_000_000 },
  ],
  touched: { gate: 1_700_000_000_000, word: 1_700_000_000_000 },
}

for (const kind of [fileKind, memoryKind]) {
  describe(`LV-2b T4: the ${kind.name} QueueStore keeps the normal form`, () => {
    it.scopedLive("a write answers, and the next read gives, the queue in its normal form: an ask only on an item that can wait on one, every other field as written", () =>
      Effect.gen(function* () {
        const store = yield* kind.open
        for (const snapshot of [I1, ...SEEDS.flatMap(snapshotsOf)]) {
          const answered = yield* store.write(SESSION, snapshot)
          expect([snapshot.revision, answered]).toEqual([snapshot.revision, normal(snapshot)])
          expect(yield* store.read(SESSION)).toEqual(normal(snapshot))
        }
      }).pipe(Effect.provide(BunServices.layer)),
    )

    it.scopedLive("a read written back changes nothing", () =>
      Effect.gen(function* () {
        const store = yield* kind.open
        for (const snapshot of [I1, ...SEEDS.flatMap(snapshotsOf)]) {
          yield* store.write(SESSION, snapshot)
          const first = yield* store.read(SESSION)
          expect(yield* store.write(SESSION, first)).toEqual(first)
          expect(yield* store.read(SESSION)).toEqual(first)
        }
      }).pipe(Effect.provide(BunServices.layer)),
    )
  })
}

describe("LV-2b T4: the memory QueueStore and the file QueueStore agree", () => {
  it.scopedLive("over generated writes and removes, both answer every write alike and read alike after it", () =>
    Effect.gen(function* () {
      const memory = yield* memoryKind.open
      const file = yield* fileKind.open
      for (const seed of SEEDS) {
        const random = randomOf(seed + 1_000)
        for (const snapshot of [I1, ...snapshotsOf(seed)]) {
          const label = `seed ${seed} revision ${snapshot.revision}`
          expect([label, yield* memory.write(SESSION, snapshot)]).toEqual([label, yield* file.write(SESSION, snapshot)])
          expect([label, yield* memory.read(SESSION)]).toEqual([label, yield* file.read(SESSION)])
          if (random() < 0.2) {
            yield* memory.remove(SESSION)
            yield* file.remove(SESSION)
            expect([label, yield* memory.read(SESSION)]).toEqual([label, yield* file.read(SESSION)])
          }
        }
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
