// Ctrl+O's levels: the host's activity fold and what Prime's rows show step together.
import { expect, test } from "bun:test"
import { detailOf, nextLevel, type Level } from "./detail.ts"

test("Ctrl+O steps collapsed -> thoughts -> open and wraps to collapsed; Prime's rows open whole only at the last", () => {
  const steps: Level[] = ["collapsed"]
  for (const _ of [1, 2, 3, 4]) steps.push(nextLevel(steps.at(-1) ?? "collapsed"))
  expect(steps).toEqual(["collapsed", "thoughts", "open", "collapsed", "thoughts"])
  expect(steps.map(detailOf)).toEqual(["details", "details", "all", "details", "details"])
})
