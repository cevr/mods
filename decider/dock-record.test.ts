import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { DOCK_RECORD_MAX, DockChange, metadataWith, recordOf } from "./dock-record.ts"

describe("the dock record on a session's metadata", () => {
  const batch = { batch: "batch-u-1234567", units: ["u"] }
  const land = { path: "/w/.work/mods/u", at: 90 }

  test("a verify's batch and a land's workspaces read back from the session, whenever it is read", () => {
    const verified = metadataWith({}, DockChange.cases.Verified.make({ batch }))
    const landed = metadataWith(verified, DockChange.cases.Landed.make({ lands: [land] }))
    // The session as the host gives a TUI opened now, or after a restart: its metadata, and nothing of its messages.
    expect(recordOf(Option.some({ id: "ses_root", metadata: landed }))).toEqual({ batches: [batch], lands: [land] })
  })

  test("its other keys stay as they were", () => {
    const held = metadataWith({ owner: "cvr", mark: { held: true } }, DockChange.cases.Verified.make({ batch }))
    expect<unknown>(held).toEqual({ owner: "cvr", mark: { held: true }, orchestrate: { batches: [batch], lands: [] } })
  })

  test("a session with no record, or another shape under its key, reads empty", () => {
    expect(recordOf(Option.some({ id: "ses_root" }))).toEqual({ batches: [], lands: [] })
    expect(recordOf(Option.some({ id: "ses_root", metadata: { orchestrate: "x" } }))).toEqual({ batches: [], lands: [] })
  })

  test("it keeps the newest batches and lands", () => {
    const many = Array.from({ length: DOCK_RECORD_MAX + 5 }, (_, index) => index).reduce(
      (metadata, index) => metadataWith(metadata, DockChange.cases.Verified.make({ batch: { batch: `b${index}`, units: ["u"] } })),
      metadataWith({}, DockChange.cases.Landed.make({ lands: [] })),
    )
    const kept = recordOf(Option.some({ metadata: many })).batches
    expect([kept.length, kept[0]?.batch, kept.at(-1)?.batch]).toEqual([DOCK_RECORD_MAX, "b5", `b${DOCK_RECORD_MAX + 4}`])
  })
})
