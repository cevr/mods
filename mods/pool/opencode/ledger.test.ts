// OpenCode's ledger over a stand-in for the plugin's storage that answers one
// entry per page, so every restore walks the pages; and over a storage that
// fails, which the ledger reads as empty and writes past.
import { expect, test } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Scope, type Schema } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { PoolId, RequestRefused } from "../account-pool.ts"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { type Hold, spentWindowCause } from "../hold.ts"
import { windowReading } from "../quota.ts"
import { ledgerLaws } from "../laws.ts"
import { Ledger } from "../service.ts"
import * as OpenCodeLedger from "./ledger.ts"

const pagedByOne = (entries: Map<string, Schema.Json>): OpenCodeLedger.Storage => ({
  scan: ({ prefix, after }) =>
    Effect.sync(() => {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const [key, ...rest] = keys
      return key === undefined
        ? { entries: [] }
        : { entries: [{ key, value: entries.get(key) }], ...(rest.length > 0 ? { next: key } : {}) }
    }),
  set: (key, value) => Effect.sync(() => void entries.set(key, value)),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
})

ledgerLaws("OpenCode's Ledger", () => OpenCodeLedger.layer(pagedByOne(new Map())))

test("a storage that fails restores an empty ledger, and a write to it is lost without failing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ledger = yield* Ledger
      const pool = PoolId.make("broken")
      yield* ledger.record(pool, [RequestRefused.make({ credentialID: "cred-a", hold: { kind: "rate-limit", until: 2, at: 1 } })])
      expect(yield* ledger.restore(pool)).toEqual({ holds: {}, readings: {}, steps: [], recent: {} })
    }).pipe(
      Effect.provide(
        OpenCodeLedger.layer({
          scan: () => Effect.fail("storage down"),
          set: () => Effect.fail("storage down"),
          remove: () => Effect.fail("storage down"),
        }),
      ),
    ),
  ))

const virtual = TestClock.layer()
effectTest("a newer process slot cannot read for a send until the older slot drains, including its pending write",
  Effect.scoped(Effect.gen(function* () {
    const version = OpenCodeLedger.HOLD_AUTHORITY_VERSION
    const old = OpenCodeLedger.processHoldAuthority(version)
    const next = OpenCodeLedger.processHoldAuthority(version + 1)
    const records = pagedByOne(new Map())
    const failed = { once: true }
    const storage = {
      ...records,
      set: (key: string, value: Schema.Json) => Effect.suspend(() => {
        if (!failed.once) return records.set(key, value)
        failed.once = false
        return Effect.fail("temporary write fault")
      }),
    }
    const prior = yield* Scope.make()
    const services = yield* Layer.buildWithScope(OpenCodeLedger.layer(storage, void 0, old), prior)
    const oldLedger = Context.get(services, Ledger)
    const newLayer = OpenCodeLedger.layer(storage, void 0, next)
    const newLedger = Context.get(yield* Layer.build(newLayer), Ledger)
    const pool = PoolId.make("slot-version-test")
    yield* oldLedger.record(pool, [RequestRefused.make({ credentialID: "a", hold: { kind: "rate-limit", at: 0, until: 90_000 } })])
    yield* TestClock.adjust(2_000)
    const read = newLedger.withHolds(newLedger.holds(pool))
    const closed = yield* Effect.option(read)
    expect(Option.isNone(closed)).toBe(true)
    yield* Scope.close(prior, Exit.void)
    expect(yield* read).toEqual({ a: { kind: "rate-limit", at: 0, until: 90_000, cause: "recorded before holds kept their cause" } })
  }).pipe(Effect.provide(virtual))), hangGuard("unit-law"))

effectTest("a stored reading written at 04287dc0 with fiveHourAbsentAt restores with 5h ABSENT",
  Effect.gen(function* () {
    const at = 1_800_000_000_000
    const ledger = yield* Ledger
    const pool = PoolId.make("anthropic")
    const restored = yield* ledger.restore(pool)
    const row = Option.fromUndefinedOr(restored.readings["ultra"])
    expect(Option.map(row, (reading) => [reading.absent, windowReading(reading, "5h")._tag])).toEqual(Option.some([[{ name: "5h", at }], "Absent"]))
    const first = yield* ledger.firstReading(pool, "ultra", Effect.succeed(Option.none()))
    expect(Option.map(first, (reading) => [reading.absent, windowReading(reading, "5h")._tag])).toEqual(Option.some([[{ name: "5h", at }], "Absent"]))
  }).pipe(Effect.provide(OpenCodeLedger.layer(pagedByOne(new Map([
    ["anthropic/reading/ultra", { at: 1_800_000_000_000, windows: [{ name: "7d", utilization: 0.2, resetAt: 1_800_086_400_000 }], fiveHourAbsentAt: 1_800_000_000_000, usage: { at: 1_800_000_000_000, samples: 1 } }],
  ]))))), hangGuard("unit-law"))

// ── The bound a stored hold is read back by (hold.ts `withinWindow`) ──
// A reading hold is bounded by its spent window's reset, the reset by the window's own length; a refusal hold by
// MAX_REFUSAL. An older build's spent-window hold, which names no window, is named by the login's stored reading.
const DAY = 24 * 60 * 60_000
const NOW = 1_800_000_000_000
/** The hold `hold` (beside `reading`, when given) reads back as: restored, confirmed for a send, and as left in the store. */
const stored = (hold: Schema.Json, reading: Option.Option<Schema.Json> = Option.none()) => {
  const entries = new Map<string, Schema.Json>([["p/hold/a", hold], ...Option.toArray(Option.map(reading, (value): [string, Schema.Json] => ["p/reading/a", value]))])
  return Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const ledger = yield* Ledger
    const pool = PoolId.make("p")
    const restored = Option.fromUndefinedOr((yield* ledger.restore(pool)).holds["a"])
    const confirmed = Option.fromUndefinedOr((yield* ledger.holds(pool, "a"))["a"])
    return { restored, confirmed, written: Option.fromUndefinedOr(entries.get("p/hold/a")) }
  }).pipe(Effect.provide(OpenCodeLedger.layer(pagedByOne(entries))), Effect.provide(virtual))
}
const spentMonth = (resetAt: number) => ({ at: NOW, windows: [{ name: "1mo", utilization: 1, resetAt }, { name: "7d", utilization: 0.2, resetAt: NOW + 3 * DAY }] })
const kindOf = (hold: Option.Option<Hold>) => Option.map(hold, (each) => each.kind)

effectTest("a spent month's hold, 25 days long and naming its window, reads back whole, restored and confirmed",
  Effect.gen(function* () {
    const hold: Hold = { kind: "usage-limit", until: NOW + 25 * DAY, at: NOW, cause: "its month window is spent", window: { name: "1mo", resetAt: NOW + 25 * DAY } }
    const { restored, confirmed } = yield* stored(hold)
    expect([restored, confirmed]).toEqual([Option.some(hold), Option.some(hold)])
  }), hangGuard("unit-law"))

const CORRUPT: ReadonlyArray<Schema.Json> = [
  { kind: "usage-limit", until: NOW + 25 * DAY, at: NOW, cause: "c", window: { name: "1mo", resetAt: NOW + 20 * DAY } },
    { kind: "usage-limit", until: NOW + 40 * DAY, at: NOW, cause: "c", window: { name: "1mo", resetAt: NOW + 40 * DAY } },
    { kind: "usage-limit", until: NOW + 8 * DAY, at: NOW, cause: "c", window: { name: "7d", resetAt: NOW + 8 * DAY } },
    { kind: "usage-limit", until: NOW + 25 * DAY, at: NOW, cause: "c", window: { name: "1y", resetAt: NOW + 25 * DAY } },
    { kind: "rate-limit", until: NOW + 8 * DAY, at: NOW, cause: "c" },
]
effectTest("a hold past its own window's reset, a reset no such window can have, an unknown window or no window past 7 days reads as unreadable",
  Effect.forEach(CORRUPT, (hold) => Effect.gen(function* () {
    const { restored, confirmed } = yield* stored(hold)
    expect([kindOf(restored), kindOf(confirmed)]).toEqual([Option.some("record-unreadable"), Option.some("record-unreadable")])
    // Held no shorter than the bound allows: to its 7-day clamp.
    expect(Option.map(confirmed, (each) => each.until)).toEqual(Option.some(NOW + 7 * DAY))
  })), hangGuard("unit-law"))

effectTest("an older build's spent-month hold, naming no window, is named by the login's stored reading, and written back named",
  Effect.gen(function* () {
    const reset = NOW + 25 * DAY
    const legacy = { kind: "usage-limit", until: reset, at: NOW, refusedUntil: reset, cause: "the meter reads a window at its limit" }
    const replaced = { kind: "record-unreadable", until: NOW + 7 * DAY, at: NOW, cause: "the stored hold record could not be read", rawKind: "usage-limit", raw: legacy }
    for (const hold of [legacy, replaced]) {
      const { restored, confirmed, written } = yield* stored(hold, Option.some(spentMonth(reset)))
      const named: Hold = { ...legacy, kind: "usage-limit", window: { name: "1mo", resetAt: reset }, cause: spentWindowCause({ name: "1mo", resetAt: reset }, Option.some(legacy.cause)) }
      expect([restored, confirmed, written]).toEqual([Option.some(named), Option.some(named), Option.some(named)])
    }
  }), hangGuard("unit-law"))

effectTest("an older build's long hold whose reading names no spent window says so, held no shorter than before",
  Effect.forEach([
    Option.none(),
    Option.some(spentMonth(NOW + 20 * DAY)),
    Option.some({ at: NOW, windows: [{ name: "1mo", utilization: 0.4, resetAt: NOW + 25 * DAY }] }),
  ], (reading) => Effect.gen(function* () {
    const { restored, confirmed } = yield* stored({ kind: "usage-limit", until: NOW + 25 * DAY, at: NOW, cause: "c" }, reading)
    for (const each of [restored, confirmed]) {
      expect(kindOf(each)).toEqual(Option.some("record-unreadable"))
      expect(Option.map(each, (hold) => hold.until)).toEqual(Option.some(NOW + 7 * DAY))
      expect(Option.flatMap(each, (hold) => Option.fromUndefinedOr(hold.cause))).toEqual(Option.some(
        `the stored usage-limit hold ends ${formatNotificationTime(NOW + 25 * DAY)}, past its bound, and no spent window of the login's stored reading bounds it`))
    }
  })), hangGuard("unit-law"))
