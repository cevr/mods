// A window's key is the name the pool's readings already hold it under, and
// names its span and model back: the seam maps a reading to the domain and
// back without loss.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { AccountId, keyOf, MONTH, ProviderId, recordsOf, rolling, spent, UNSTATED, windowOfKey } from "./domain.ts"

describe("a window's key", () => {
  test("is the pool's name for the span, then the model it alone limits", () => {
    const keys: ReadonlyArray<string> = [keyOf(rolling(300)), keyOf(rolling(10_080)), keyOf(MONTH), keyOf(UNSTATED), keyOf(rolling(90)), keyOf(rolling(43_200)), keyOf(rolling(10_080), Option.some("Model"))]
    expect(keys).toEqual(["5h", "7d", "1mo", "quota", "90m", "43200m", "7d:Model"])
  })

  test("names its span and model back, and a key no span has names none", () => {
    for (const key of ["5h", "7d", "1mo", "quota", "90m", "43200m", "7d:Model", "quota:group a"])
      expect(Option.map(windowOfKey(key), (found): string => keyOf(found.span, found.model))).toEqual(Option.some(key))
    expect(["", "5", "0m", "300m", "10080m", "7d:", "week", "05m"].map((key) => Option.isSome(windowOfKey(key)))).toEqual([false, false, false, false, false, false, false, false])
  })
})

describe("a usage as kept records", () => {
  const usage = {
    at: 1_000,
    windows: [
      { span: rolling(300), used: 1, resetsAt: 5_000 },
      { span: rolling(10_080), used: 0.4 },
      { span: rolling(10_080), model: "Model", used: 0.2, resetsAt: 9_000, at: 400 },
    ],
  }

  test("is one record per window, a carried window at its own time", () => {
    const records: ReadonlyArray<unknown> = recordsOf(ProviderId.make("p"), AccountId.make("a"), usage)
    expect(records).toEqual([
      { provider: "p", account: "a", window: "5h", reading: { used: 1, resetsAt: 5_000 }, at: 1_000 },
      { provider: "p", account: "a", window: "7d", reading: { used: 0.4 }, at: 1_000 },
      { provider: "p", account: "a", window: "7d:Model", reading: { used: 0.2, resetsAt: 9_000 }, at: 400 },
    ])
  })

  test("its spent windows are those at their whole allowance", () => {
    expect(spent(usage).map((window) => window.used)).toEqual([1])
  })
})
