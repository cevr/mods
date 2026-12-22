// The dock's steps over its life (dock-steps.ts): what an ended child keeps, what an ask names, and what an answer that
// says nothing new costs.
import { expect, test } from "bun:test"
import { ASK_MAX, type DockStep, type DockUnits } from "@dotfiles/decider/dock-record"
import { Array as Arr, Option } from "effect"
import { dockSteps } from "./dock-steps.ts"

const stepOf = (child: string, round = 1): DockStep => ({ child, role: "implementor", unit: `unit-${child}`, round })
const answer = (steps: ReadonlyArray<DockStep>, phase = "implement"): Option.Option<DockUnits> =>
  Option.some({ units: [{ unit: "u", run: "r", phase, round: 1, status: "open" }], steps })
const never = () => false

test("a child that ended keeps the step it had once the answers leave it out", () => {
  const steps = dockSteps()
  steps.take(answer([stepOf("a"), stepOf("b")]))
  expect([...steps.take(answer([stepOf("b", 2)])).values()]).toEqual([stepOf("a"), stepOf("b", 2)])
  expect([...steps.take(Option.some({ unavailable: "down" })).keys()]).toEqual(["a", "b"])
})

test("an answer with no new step gives the same map, whatever its units say", () => {
  const steps = dockSteps()
  const first = steps.take(answer([stepOf("a"), stepOf("b")]))
  expect(steps.take(answer([stepOf("a")], "verify"))).toBe(first)
})

test("an ask names the rows shown with no step and no start loaded, each until the ledger answered it", () => {
  const steps = dockSteps()
  steps.take(answer([stepOf("known")]))
  const shown = ["known", "loaded", "worker", "old"]
  const ask = () => steps.ask(shown, (child) => child === "loaded")
  expect(ask()).toEqual(["worker", "old"])
  expect(ask()).toEqual(["worker", "old"])
  steps.answered(ask())
  expect(ask()).toEqual([])
})

test("more rows than one ask takes are named over the next ones, each once", () => {
  const steps = dockSteps()
  const shown = Arr.makeBy(2 * ASK_MAX + 1, String)
  const asks = Arr.makeBy(4, () => {
    const ask = steps.ask(shown, never)
    steps.answered(ask)
    return ask
  })
  expect(asks.map((ask) => ask.length)).toEqual([ASK_MAX, ASK_MAX, 1, 0])
  expect(asks.flat()).toEqual(shown)
})
