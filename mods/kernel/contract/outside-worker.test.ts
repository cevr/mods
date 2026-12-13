// Outside workers left with Luau (engines.ts `outsideWorkerOf`): an environment that still names one gets one plain
// line, never a silent run of the engines' own workers in its place.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { outsideWorkerOf } from "./engines.ts"

describe("an outside worker named in the environment", () => {
  test("KERNEL_WORKER_ENGINE=luau: Luau was retired, the engines named", () =>
    expect(outsideWorkerOf(Option.some("luau"), Option.some('["/nonexistent/loop-probe-x"]'))).toEqual(Option.some("Luau was retired; the engines are bun, psychoscript")))

  test("KERNEL_WORKER for any column: outside workers were retired with Luau, the last commit that held them named", () => {
    for (const engine of [Option.some("bun"), Option.none()])
      expect(Option.getOrThrow(outsideWorkerOf(engine, Option.some('["/nonexistent/loop-probe-x"]')))).toStartWith("KERNEL_WORKER: outside workers were retired with Luau (the line-JSON contract, last held at 00c95d0f)")
  })

  test("neither set: the engines run their own workers", () => expect(outsideWorkerOf(Option.none(), Option.none())).toEqual(Option.none()))
})
