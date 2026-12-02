// The dock's units: which unit an agent works, its stage from the dock's data, and its row's columns.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Option } from "effect"
import { windowed } from "./rows.ts"
import { message } from "@dotfiles/opencode-subagents/opencode/view"
import { batchesOf, landsOf, MARKS, namedOf, shownUnits, toneOf, TRACK_WIDTH, textOf, unitColumns, unitLine, unitsOf, type Unit } from "./units.ts"

const NOW = 10_000_000
const row = (id: string, role: string, unit: string, state: Row["state"], extra: Partial<Row> = {}): Row => ({ id, depth: 0, role, tone: "other", unit, state, update: `${id} says`, ...extra })
const LANE = "/w/.work/mods/dock-routes"

describe("the unit an agent works", () => {
  test("the skill's form names the unit and its lane; any other description is a unit of its own", () => {
    expect(namedOf({ role: "implementor", unit: `dock-routes r1 — the dock's units (lane: ${LANE})` })).toEqual({ name: "dock-routes", lane: Option.some(LANE), role: "implementor" })
    expect(namedOf({ role: "worker", unit: "worker sweep r2 - census" })).toEqual({ name: "sweep", lane: Option.none(), role: "worker" })
    expect(namedOf({ role: "general", unit: "Explore the dock code" })).toEqual({ name: "Explore the dock code", lane: Option.none(), role: "general" })
  })
})

describe("a unit's stage", () => {
  const rows = [
    row("a", "implementor", `dock-routes r1 — x (lane: ${LANE})`, "working", { since: NOW - 60_000 }),
    row("b", "implementor", "dock-routes r1", "waiting", { since: NOW - 5_000 }),
    row("c", "verifier", "batch-7 r1", "working", { since: NOW - 1_000 }),
    row("d", "implementor", "old r1 (lane: /w/.work/mods/old)", "done", { ended: NOW - 7_200_000 }),
    row("e", "worker", "sweep r1", "done", { ended: NOW - 60_000 }),
    row("f", "implementor", "parked r1 (lane: /w/.work/mods/parked)", "done", { ended: NOW - 30_000 }),
  ]
  const units = unitsOf(rows, [{ path: "/w/.work/mods/old/", at: NOW - 3_600_000 }], NOW)

  test("implement while implementors work it, counted; verify while a verifier does; landed once its lane landed; ended with no lane, done; ended with one, its last stage", () => {
    expect(units.map((unit) => [unit.name, unit.stage, unit.done, unit.working, unit.active, unit.id])).toEqual([
      ["parked", "implement", false, 0, false, "f"],
      ["sweep", "implement", true, 0, false, "e"],
      ["old", "landed", false, 0, false, "d"],
      ["batch-7", "verify", false, 1, true, "c"],
      ["dock-routes", "implement", false, 2, true, "a"],
    ])
    expect(units.map((unit) => Option.getOrUndefined(unit.age))).toEqual([30_000, 60_000, 3_600_000, 1_000, 60_000])
  })

  test("only units with a live agent show; the landed, done and ended unlanded ones only when asked", () => {
    expect(shownUnits(units, false).map((unit) => unit.name)).toEqual(["batch-7", "dock-routes"])
    expect(shownUnits(units, true)).toHaveLength(5)
  })

  test("newest first by when they first started, whatever they do: no activity, state or status moves a row, and a new one comes first", () => {
    const names = ["first", "second", "third", "fourth"]
    const STATES: ReadonlyArray<Row["state"]> = ["working", "waiting", "blocked", "latched"]
    // Every sequence of 30 events on the four rows (a new state, a new status, newer activity), drawn from a fixed seed.
    let seed = 7
    const next = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed % below
    }
    let rows = names.map((name) => row(name, "implementor", `${name} r1`, "working", { since: NOW - 60_000 }))
    for (let event = 0; event < 30; event++) {
      const at = next(rows.length)
      const changed = { ...rows[at]!, state: STATES[next(STATES.length)]!, update: `said ${event}`, since: NOW - next(600_000), heard: NOW - next(60_000) }
      rows = rows.with(at, changed)
      expect(shownUnits(unitsOf(rows, [], NOW), false).map((unit) => unit.name)).toEqual(names.toReversed())
    }
    expect(shownUnits(unitsOf([...rows, row("new", "implementor", "fifth r1", "working", { since: NOW })], [], NOW), false).map((unit) => unit.name)).toEqual(["fifth", ...names.toReversed()])
  })

  // A 111-unit dock: 107 ended unlanded (one not known, quiet for days), and 4 working, started last.
  const ended = Array.from({ length: 107 }, (_, at) => row(`o${at}`, "implementor", `old-${at} r1 (lane: /w/old-${at})`, "done", { ended: NOW - 3_600_000 + at }))
  const lost = row("u", "implementor", "lost r1 (lane: /w/lost)", "unknown", {})
  const working = ["a", "b", "c", "d"].map((id) => row(id, "implementor", `live-${id} r1 (lane: /w/live-${id})`, "working", { since: NOW - 7_200_000 }))
  const dock = unitsOf([...ended.slice(1), lost, ...working], [], NOW)

  test("a 111-unit dock with 4 working shows the 4; the 107 ended, and the one not known, show only when asked", () => {
    expect(shownUnits(dock, false).map((unit) => unit.name)).toEqual(["live-d", "live-c", "live-b", "live-a"])
  })

  test("asked, its first screenful still shows the 4 working first", () => {
    expect(windowed(shownUnits(dock, true), 0).rows.map((unit) => unit.name).slice(0, 4)).toEqual(["live-d", "live-c", "live-b", "live-a"])
  })

  test("a done unit's row: its last mark filled, the word done", () => {
    const sweep = units[1]!
    expect(textOf(unitLine(sweep, 80, unitColumns([sweep], 80), Option.none()))).toBe("sweep  ●──○──○  done       1m 00s  e says")
  })

  test("a land reads from the root's completed land calls' metadata, kernel calls too", () => {
    const call = (status: "completed" | "error", metadata: Readonly<Record<string, string | ReadonlyArray<{ readonly path: string; readonly head: string }>>>) => ({ type: "call" as const, tool: "orchestrate", status, input: {}, metadata, completed: 7 })
    const lands = landsOf([
      { type: "assistant", parts: [call("completed", { action: "land", landed: [{ path: LANE, head: "abc" }] }), call("error", { action: "land", landed: [{ path: "/x", head: "d" }] })] },
      // A cell's land, as the kernel keeps it (mods/kernel/operations.ts): no time of its own, so its kernel call's end.
      { type: "assistant", parts: [{ ...call("completed", { action: "status" }), tool: "kernel", completed: 9, calls: [{ type: "call", tool: "work", status: "completed", input: {}, metadata: { action: "land", landed: [{ path: "/y" }] } }] }] },
    ])
    expect(lands).toEqual([{ path: LANE, at: 7 }, { path: "/y", at: 9 }])
  })
})

describe("a land or verify a cut cell kept running", () => {
  // The root's cell called orchestrate; its waiting bound cut it, and the call ran on as a handle (mods/kernel/operations.ts).
  const cutCell = (action: string) => ({
    type: "assistant",
    time: { created: 1, completed: 4 },
    content: [{ type: "tool", name: "kernel", time: { ran: 1, completed: 4 }, state: { status: "completed", input: { code: "…" }, metadata: { operations: [{ tool: "orchestrate", status: "running", input: { action }, output: "→ h_1", handle: "h_1" }] } } }],
  })
  // Its end: the handle's letter (mods/wake/handle.ts `letterOf`), carrying the call's record.
  /** A kept call's record, as the kernel's journal keeps it (mods/kernel/operations.ts `Operation`). */
  type Ended = {
    readonly tool: string
    readonly status: "completed" | "error"
    readonly input: { readonly action: string }
    readonly handle: string
    readonly output?: string
    readonly error?: string
    readonly metadata?: { readonly action: string; readonly landed?: ReadonlyArray<{ readonly path: string }>; readonly batch?: string; readonly units?: ReadonlyArray<string> }
  }
  const letter = (disposition: "succeeded" | "failed", record: Ended) => ({
    type: "synthetic",
    time: { created: 90 },
    text: "1 handle settled.",
    metadata: { source: "handles", handles: [{ id: "h_1", kind: "call", disposition, at: 90, record }], more: 0 },
  })
  const read = (items: ReadonlyArray<unknown>) => items.flatMap((item) => message(item) ?? [])
  const LANDED: Ended = { tool: "orchestrate", status: "completed", input: { action: "land" }, output: "Landed", metadata: { action: "land", landed: [{ path: LANE }] }, handle: "h_1" }

  test("lands when its letter comes, at the letter's time; while it runs, nothing has landed", () => {
    expect(landsOf(read([cutCell("land")]))).toEqual([])
    expect(landsOf(read([cutCell("land"), letter("succeeded", LANDED)]))).toEqual([{ path: LANE, at: 90 }])
  })

  test("a kept land that failed lands nothing, and its failure is the call's", () => {
    const failed = read([cutCell("land"), letter("failed", { tool: "orchestrate", status: "error", input: { action: "land" }, error: "cannot land u", handle: "h_1" })])
    expect(landsOf(failed)).toEqual([])
    const errors = failed.flatMap((each) => Option.toArray(Option.liftPredicate(each, (step) => step.type === "assistant"))).flatMap((step) => ("parts" in step && step.parts) || [])
    expect(errors.flatMap((part) => Option.toArray(Option.liftPredicate(part, (call) => call.type === "call" && call.status === "error"))).map((part) => "error" in part && part.error)).toEqual(["cannot land u"])
  })

  test("a kept verify names its batch's units when its letter comes", () => {
    const verified: Ended = { tool: "orchestrate", status: "completed", input: { action: "verify" }, metadata: { action: "verify", batch: "batch-u-1234567", units: ["u"] }, handle: "h_1" }
    expect(batchesOf(read([cutCell("verify")]))).toEqual([])
    expect(batchesOf(read([cutCell("verify"), letter("succeeded", verified)]))).toEqual([{ batch: "batch-u-1234567", units: ["u"] }])
  })
})

describe("a unit's row", () => {
  const unit = (name: string, stage: Unit["stage"], working: number, update: string): Unit => ({ name, id: name, ids: [name], stage, active: true, done: false, working, update, state: "working", age: Option.some(90_000), wait: Option.none(), parent: Option.none(), branch: "", model: "", effort: "" })
  const units = [unit("dock-routes", "implement", 2, "running bun test"), unit("batch-7", "verify", 1, "editing"), unit("old", "landed", 0, "12 steps")]
  const cols = unitColumns(units, 80)
  const lines = units.map((each) => textOf(unitLine(each, 80, cols, Option.none())))

  test("its name, a track whose marks share columns row to row with its stage's a diamond, its stage, the agents at it, then what it does and how long", () => {
    expect(lines).toEqual([
      "dock-routes  ◆──○──○  implement ×2  1m 30s  running bun test",
      "batch-7      ●──◆──○  verify        1m 30s  editing",
      "old          ●──●──◆  landed        1m 30s  12 steps",
    ])
    // Each stage's mark sits in the same column on every row, on the rail, one cell wide.
    const track = 13
    lines.forEach((line) => {
      expect([0, 3, 6].map((at) => line[track + at]).join("")).toMatch(/^[●◆○]{3}$/)
      expect(line.slice(track, track + TRACK_WIDTH).replace(/[●◆○]/g, "").split("")).toEqual(Array(4).fill("─"))
    })
    expect(lines.map((line) => line.indexOf(MARKS.now))).toEqual([track, track + 3, track + 6])
  })

  test("narrower, the track drops first, then the update, then the name gives up its width; a subagent's view leads with the mark column", () => {
    expect(textOf(unitLine(units[0]!, 44, unitColumns(units, 44), Option.none()))).toBe("dock-ro…  implement ×2  1m 30s  running bun…")
    expect(textOf(unitLine(units[0]!, 30, unitColumns(units, 30), Option.none()))).toBe("dock-ro…  implement ×2  1m 30s")
    expect(textOf(unitLine(units[1]!, 80, unitColumns(units, 78), Option.some(true)))).toMatch(/^› batch-7 {6}●──◆──○/)
  })
})

describe("what a row waits on, and how the rows relate", () => {
  const lane = (unit: string) => `${unit} r1 (lane: /w/${unit})`
  const working = (id: string, unit: string, update: string, extra: Partial<Row> = {}) =>
    row(id, "implementor", lane(unit), "working", { since: NOW - 120_000, update, ...extra })
  const worker = (id: string, unit: string, parent: string, state: Row["state"], extra: Partial<Row> = {}) =>
    row(id, "worker", `worker ${unit} r1`, state, { since: NOW - 180_000, parent, ...extra })
  const drawn = (rows: ReadonlyArray<Row>, width = 90) => {
    const shown = shownUnits(unitsOf(rows, [], NOW), false)
    const cols = unitColumns(shown, width)
    return shown.map((unit) => textOf(unitLine(unit, width, cols, Option.none())))
  }

  test("each wait in a few words in the status column, after the stage word; a working row's status is what it does", () => {
    expect(
      drawn([
        working("a", "parser", "editing src/parse.ts"),
        row("b", "implementor", lane("held"), "latched", { since: NOW - 60_000, wait: { on: "held", what: "rate limit until 14:20" } }),
        row("c", "implementor", lane("sabbath"), "latched", { since: NOW - 60_000, wait: { on: "held", what: "Sabbath" } }),
        row("d", "implementor", lane("signin"), "latched", { since: NOW - 60_000, wait: { on: "held", what: "sign-in" } }),
        row("e", "implementor", lane("tests"), "waiting", { since: NOW - 180_000, wait: { on: "shell" } }),
        row("f", "implementor", lane("asks"), "blocked", { since: NOW - 60_000, wait: { on: "you", what: "Which lane?" } }),
      ]),
    ).toEqual([
      "asks     ◆──○──○  implement  1m 00s  waits on you: Which lane?",
      "tests    ◆──○──○  implement  3m 00s  waits on its shell",
      "signin   ◆──○──○  implement  1m 00s  held: sign-in",
      "sabbath  ◆──○──○  implement  1m 00s  held: Sabbath",
      "held     ◆──○──○  implement  1m 00s  held: rate limit until 14:20",
      "parser   ◆──○──○  implement  2m 00s  editing src/parse.ts",
    ])
  })

  test("a child sits under the unit that started it, one level per parent; a parent waiting on it names it", () => {
    expect(
      drawn([
        row("p", "implementor", lane("parser"), "waiting", { since: NOW - 300_000, wait: { on: "child", id: "s" } }),
        worker("s", "scan", "p", "working", { update: "reading units.ts" }),
        worker("t", "probe", "s", "waiting", { wait: { on: "shell" } }),
      ]),
    ).toEqual([
      "parser       ◆──○──○  implement  5m 00s  waits on scan",
      "└─ scan      ◆──○──○  implement  3m 00s  reading units.ts",
      "   └─ probe  ◆──○──○  implement  3m 00s  waits on its shell",
    ])
  })

  test("narrow, the track drops, then a long name gives up its width to what it waits on", () => {
    const long = [row("a", "implementor", lane("a-very-long-unit-name-here"), "blocked", { since: NOW, wait: { on: "you", what: "Which lane?" } })]
    expect(drawn(long, 60)).toEqual(["a-very-long-unit-name-h…  implement      0s  waits on you:…"])
    expect(drawn(long, 50)).toEqual(["a-very-long-unit…  implement      0s  waits on yo…"])
    expect(drawn(long, 36)).toEqual(["a-very-…  implement      0s  waits…"])
  })

  test("a root with 9 active rows in 3 chains reads as 3 small trees", () => {
    expect(
      drawn(
        [
          row("dw", "implementor", lane("dock-waits"), "waiting", { since: NOW - 300_000, wait: { on: "child", id: "sr" }}),
          worker("sr", "scan-rows", "dw", "working", { update: "reading mods/prime/units.ts", since: NOW - 60_000}),
          worker("pt", "probe-tree", "dw", "waiting", { wait: { on: "shell" }, since: NOW - 240_000}),
          working("ph", "pool-hold", "running bun test mods/pool", { since: NOW - 720_000}),
          worker("pc", "pool-census", "ph", "waiting", { wait: { on: "child", id: "pp" }, since: NOW - 400_000}),
          worker("pp", "pool-probe", "pc", "working", { update: "reading limits", since: NOW - 90_000}),
          row("hc", "implementor", lane("handle-cleanup"), "blocked", { since: NOW - 600_000, wait: { on: "you", what: "Drop the old handles?" }}),
          worker("ks", "kernel-scan", "hc", "working", { update: "editing mods/kernel/handles.ts", since: NOW - 300_000}),
          worker("ws", "wake-scan", "hc", "latched", { wait: { on: "held", what: "rate limit until 14:20" }, since: NOW - 120_000}),
        ],
        100,
      ),
    ).toEqual([
      "handle-cleanup    ◆──○──○  implement     10m  waits on you: Drop the old handles?",
      "├─ wake-scan      ◆──○──○  implement  2m 00s  held: rate limit until 14:20",
      "└─ kernel-scan    ◆──○──○  implement  5m 00s  editing mods/kernel/handles.ts",
      "pool-hold         ◆──○──○  implement     12m  running bun test mods/pool",
      "└─ pool-census    ◆──○──○  implement  6m 40s  waits on pool-probe",
      "   └─ pool-probe  ◆──○──○  implement  1m 30s  reading limits",
      "dock-waits        ◆──○──○  implement  5m 00s  waits on scan-rows",
      "├─ probe-tree     ◆──○──○  implement  4m 00s  waits on its shell",
      "└─ scan-rows      ◆──○──○  implement  1m 00s  reading mods/prime/units.ts",
    ])
  })

  test("a held chain, and a single working row", () => {
    expect(
      drawn(
        [
          row("lo", "implementor", lane("ledger-one"), "waiting", { since: NOW - 120_000, wait: { on: "child", id: "ls" } }),
          worker("ls", "ledger-survey", "lo", "latched", { wait: { on: "held", what: "Sabbath until Sat 17:12" }, since: NOW - 120_000 }),
        ],
        100,
      ),
    ).toEqual(["ledger-one        ◆──○──○  implement  2m 00s  waits on ledger-survey", "└─ ledger-survey  ◆──○──○  implement  2m 00s  held: Sabbath until Sat 17:12"])
    expect(drawn([working("dw", "dock-waits", "editing mods/prime/units.ts", { since: NOW - 754_000 })], 100)).toEqual(["dock-waits  ◆──○──○  implement     12m  editing mods/prime/units.ts"])
  })

  test("its colour follows its state: working the accent, waiting dim, blocked on the owner the warning", () => {
    expect((["working", "waiting", "latched", "blocked"] as const).map((state) => toneOf({ active: true, state }))).toEqual(["accent", "dim", "dim", "warning"])
    expect(toneOf({ active: false, state: "done" })).toBe("faint")
  })
})
