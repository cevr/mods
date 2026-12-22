import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { DOCK_RECORD_MAX, DockChange, decodeDockUnits, landsOf, stepsOf, metadataWith, recordOf, unavailableOf } from "./dock-record.ts"

describe("the dock record on a session's metadata", () => {
  const batch = { batch: "batch-u-1234567", units: ["u"] }

  test("a verify's batch reads back from the session, whenever it is read", () => {
    const verified = metadataWith({}, DockChange.cases.Verified.make({ batch }))
    // The session as the host gives a TUI opened now, or after a restart: its metadata, and nothing of its messages.
    expect(recordOf(Option.some({ id: "ses_root", metadata: verified }))).toEqual({ batches: [batch] })
  })

  test("an older record's lands are no longer read: a unit's land is the ledger's", () => {
    const older = { orchestrate: { batches: [batch], lands: [{ path: "/w/.work/mods/u", at: 90 }] } }
    expect(recordOf(Option.some({ id: "ses_root", metadata: older }))).toEqual({ batches: [batch] })
  })

  test("its other keys stay as they were", () => {
    const held = metadataWith({ owner: "cvr", mark: { held: true } }, DockChange.cases.Verified.make({ batch }))
    expect<unknown>(held).toEqual({ owner: "cvr", mark: { held: true }, orchestrate: { batches: [batch] } })
  })

  test("a session with no record, or another shape under its key, reads empty", () => {
    expect(recordOf(Option.some({ id: "ses_root" }))).toEqual({ batches: [] })
    expect(recordOf(Option.some({ id: "ses_root", metadata: { orchestrate: "x" } }))).toEqual({ batches: [] })
  })

  test("it keeps the newest batches", () => {
    const many = Array.from({ length: DOCK_RECORD_MAX + 5 }, (_, index) => index).reduce(
      (metadata, index) => metadataWith(metadata, DockChange.cases.Verified.make({ batch: { batch: `b${index}`, units: ["u"] } })),
      {},
    )
    const kept = recordOf(Option.some({ metadata: many })).batches
    expect([kept.length, kept[0]?.batch, kept.at(-1)?.batch]).toEqual([DOCK_RECORD_MAX, "b5", `b${DOCK_RECORD_MAX + 4}`])
  })
})

describe("the dock's units from the host's ledger", () => {
  test("a landed unit lands its lane, else its name as a workspace's folder; an open one lands nothing", () => {
    const answer = decodeDockUnits({
      units: [
        { unit: "u", run: "r", lane: "/w/.work/mods/u", phase: "verify", round: 2, status: "landed", head: "abc1234", landedAt: 90 },
        { unit: "v", run: "r", phase: "verify", round: 1, status: "landed", landedAt: 95 },
        { unit: "w", run: "r", lane: "/w/.work/mods/w", phase: "implement", round: 1, status: "open" },
      ],
    })
    expect(Option.map(answer, landsOf)).toEqual(Option.some([{ path: "/w/.work/mods/u", at: 90 }, { path: "v", at: 95 }]))
    expect(Option.flatMap(answer, unavailableOf)).toEqual(Option.none())
  })

  test("a child's step is read by its session; an answer with no steps, or none at all, has none", () => {
    const steps = [{ child: "ses_i", role: "implementor", unit: "u", round: 2 }]
    const answers = [{ units: [], steps }, { units: [] }, { unavailable: "it is down" }]
    expect(answers.map((answer) => Option.map(decodeDockUnits(answer), (each) => [...stepsOf(each).values()]))).toEqual([Option.some(steps), Option.some([]), Option.some([])])
  })

  test("a ledger that does not answer lands nothing and says why", () => {
    const answer = decodeDockUnits({ unavailable: "no orchestrate binary runs at /nonexistent/loop-probe-x" })
    expect(Option.map(answer, landsOf)).toEqual(Option.some([]))
    expect(Option.flatMap(answer, unavailableOf)).toEqual(Option.some("ledger unavailable: no orchestrate binary runs at /nonexistent/loop-probe-x"))
    const homeless = decodeDockUnits({ unavailable: "it has no origin remote", noProject: true })
    expect(Option.flatMap(homeless, unavailableOf)).toEqual(Option.some("no project: it has no origin remote"))
  })
})
