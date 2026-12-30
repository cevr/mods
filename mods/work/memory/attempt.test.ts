// One attempt of a merge queue's run (model.ts `attempt`) over the memory layers: what is pushed, what is not, and what an
// attempt taken up again after a stop does. The rules of blame are run.test.ts's; the queue is the orchestrate mod's.
import { expect } from "bun:test"
import { Array as Arr, Data, Effect, Layer } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import * as MemoryDebts from "./debts.ts"
import * as MemoryLanding from "./landing.ts"
import * as MemoryNotices from "./notices.ts"
import * as MemoryRifts from "./rifts.ts"
import * as MemorySessionDirectories from "./session-directories.ts"
import * as MemoryWorkbox from "./workbox.ts"
import type { Merged } from "../land.ts"
import * as Model from "../model.ts"

const SOURCE = "/code/app"
const INTEGRATE = "/code/.work/app/integrate"
const laneOf = (unit: string) => `/code/.work/app/${unit}`
const unit = (name: string) => ({ unit: name, path: laneOf(name), head: `head-${name}`, law: `law ${name}` })

const bench = (options: Parameters<typeof MemoryLanding.config>[3] = {}) => ({
  rifts: MemoryRifts.world([SOURCE], ["x", "y"].map((name) => MemoryRifts.clean(laneOf(name), `feat/${name}`))),
  landing: MemoryLanding.world({ [SOURCE]: MemoryLanding.config("main", "bun run gate", "bun run accept", options) }),
  woken: Arr.empty<MemoryNotices.Woken>(),
  debts: MemoryDebts.world(),
})
type Bench = ReturnType<typeof bench>

/** Attempts one after another in one tool's life. */
const attempts = (made: Bench, asks: ReadonlyArray<ReadonlyArray<string>>, apart = false) =>
    Effect.gen(function* () {
      const tool = yield* Model.RiftTool
      return yield* Effect.forEach(asks, (names) => tool.attempt({ sessionID: "ses_1", source: SOURCE, batch: "batch-7", units: names.map(unit), apart }))
    }).pipe(
      Effect.provide(
        Model.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              MemoryRifts.layer(made.rifts),
              MemorySessionDirectories.layer({ ses_1: SOURCE }),
              MemoryLanding.layer(made.landing),
              MemoryNotices.layer(made.woken),
              MemoryWorkbox.layer(false, []),
              MemoryDebts.layer(made.debts),
            ),
          ),
        ),
      ),
      Effect.scoped,
      Effect.orDie,
    )

const GUARD = hangGuard("in-memory")
const { Conflict } = Data.taggedEnum<Merged>()
const names = (each: { readonly landed: ReadonlyArray<{ readonly unit: string }>; readonly fallen: ReadonlyArray<{ readonly unit: string; readonly line: string }> }) => [each.landed.map((one) => one.unit), each.fallen.map((one) => [one.unit, one.line])]
const kinds = (made: Bench) => made.landing.steps.map((step) => step.split(" ")[0])

effectTest("every line runs once before the one push, and nothing that checks runs after it", Effect.gen(function* () {
  const made = bench()
  const done = yield* attempts(made, [["x", "y"]])
  expect(done.map(names)).toEqual([[["x", "y"], []]])
  expect(done.flatMap((each) => each.lines).map((line) => line.name).toSorted()).toEqual(["accept", "gate", "law x", "law y"])
  const push = kinds(made).indexOf("push")
  expect([kinds(made).filter((kind) => kind === "push").length, kinds(made).slice(push).some((kind) => ["gate", "merge-check", "accept", "focus"].includes(kind ?? ""))]).toEqual([1, false])
  expect([made.woken, [...made.rifts.rifts.keys()]]).toEqual([[], [INTEGRATE]])
}), GUARD)

effectTest("a red accept is a red line: nothing is pushed", Effect.gen(function* () {
  const made = bench()
  made.landing.checks.set(`${INTEGRATE} accept`, { code: 1, output: "1 fail" })
  const done = yield* attempts(made, [["x"]])
  expect([done.map(names), made.landing.pushes]).toEqual([[[[], [["x", "accept"]]]], 0])
}), GUARD)

effectTest("a conflict sends back only the unit that does not merge, before any line runs", Effect.gen(function* () {
  const made = bench()
  made.landing.merges.set("feat/y", Conflict({ files: ["src/a.ts"] }))
  const done = yield* attempts(made, [["x", "y"]])
  expect(done.map(names)).toEqual([[[], [["y", "conflict"]]]])
  expect(done[0]?.fallen[0]?.detail).toContain("src/a.ts")
  expect(kinds(made)).not.toContain("gate")
}), GUARD)

effectTest("main moved under the push: nobody is blamed, nothing landed, and the next attempt runs again on main as it is", Effect.gen(function* () {
  const made = bench()
  made.landing.mainMoves = 1
  const done = yield* attempts(made, [["x"], ["x"]])
  expect(done.map((each) => [each.moved, names(each)])).toEqual([[true, [[], []]], [false, [["x"], []]]])
  expect(made.landing.pushes).toBe(1)
}), GUARD)

effectTest("units main holds already land with no run: an attempt taken up after a stop between its push and its record", Effect.gen(function* () {
  const made = bench()
  const first = yield* attempts(made, [["x"]])
  const steps = made.landing.steps.length
  const again = yield* attempts(made, [["x"]])
  expect([again.map(names), again.map((each) => each.pushed), made.landing.pushes]).toEqual([first.map(names), again.map((each) => each.base), 1])
  expect(kinds(made).slice(steps)).toEqual(["start"])
}), GUARD)

effectTest("a repository whose land pushes nothing: the units are green, main stays, their lanes stay", Effect.gen(function* () {
  const made = bench({ push: false })
  const done = yield* attempts(made, [["x"]])
  expect([done.map(names), done.some((each) => "pushed" in each), made.landing.pushes]).toEqual([[[["x"], []]], false, 0])
  expect(made.rifts.rifts.has(laneOf("x"))).toBe(true)
}), GUARD)

effectTest("an attempt apart has an integration workspace of its own", Effect.gen(function* () {
  const made = bench()
  yield* attempts(made, [["x"]], true)
  expect(made.landing.steps[0]).toBe(`start ${INTEGRATE}-batch-7 main`)
}), GUARD)
