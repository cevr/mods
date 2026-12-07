// The dock's one Automations tab: every pending automation — an alarm, a
// repeating alarm, a monitor — is one row of one list, soonest next time
// first, ties by id. The list the dock's tab draws is the union of what its
// two old tabs (Wakes and Monitors) drew, and its count is that union's size.
import { describe, expect, test } from "bun:test"
import { Option, Order } from "effect"
import { AUTOMATIONS_TAB, automationEntries, EMPTY, type WakeEntry } from "./wakes.ts"

const NOW = 1_793_804_400_000

/** One pending automation, the words the dock reads filled in. */
const wake = (over: Partial<WakeEntry> & Pick<WakeEntry, "id">): WakeEntry => ({ kind: "alarm", dueAt: NOW + 60_000, note: `note ${over.id}`, mode: "wake", ...over })
const alarm = (id: string, dueAt: number): WakeEntry => wake({ id, kind: "alarm", dueAt, note: `${id} note` })
const monitor = (id: string, dueAt: number): WakeEntry => wake({ id, kind: "monitor", dueAt, note: id, command: `${id} check`, intervalSeconds: 60 })

describe("the dock's one Automations tab", () => {
  test("lists every pending alarm and monitor in one list, soonest next time first, ties by id", () => {
    const reading = { now: NOW, entries: [monitor("mn01", NOW + 120_000), alarm("wk02", NOW + 120_000), alarm("wk01", NOW + 60_000), alarm("wk03", NOW + 30_000)], notices: 0 }
    expect(automationEntries(Option.some(reading)).map((entry) => entry.id)).toEqual(["wk03", "wk01", "mn01", "wk02"])
    expect(automationEntries(Option.none())).toEqual([])
    expect(automationEntries(Option.some({ now: NOW, entries: [], notices: 0 }))).toEqual([])
  })

  test("over generated sets of alarms and monitors, it is exactly their union and its count is the union's size", () => {
    // mulberry32: a failing set names its seed.
    const random = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const builder = { alarm, monitor } as const
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed)
      const count = (kind: "alarm" | "monitor") =>
        Array.from({ length: Math.floor(next() * 6) }, (_, at) => {
          const prefix = { alarm: "wk", monitor: "mn" }[kind]
          const id = `${prefix}${String(at)}${String(Math.floor(next() * 10))}`
          const dueAt = NOW + Math.floor(next() * 4) * 60_000
          return builder[kind](id, dueAt)
        })
      const entries = [...count("alarm"), ...count("monitor")]
      const ids = automationEntries(Option.some({ now: NOW, entries, notices: 0 })).map((entry) => entry.id)
      const want = [...entries].toSorted((a, b) => a.dueAt - b.dueAt || Order.String(a.id, b.id)).map((entry) => entry.id)
      expect(ids, `seed ${seed}`).toEqual(want)
      expect(ids.length, `seed ${seed}`).toBe(entries.length)
      expect(new Set(ids).size, `seed ${seed}`).toBe(ids.length)
    }
  })

  test("the one tab has its own id and its own empty words", () => {
    expect(AUTOMATIONS_TAB).toBe("automations")
    expect(EMPTY).toBe("No pending automations")
  })
})
