// A window's key is the name the pool's readings already hold it under, and
// names its span and model back: the seam maps a reading to the domain and
// back without loss.
import { describe, expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import { absences, AccountId, bind, keyOf, MONTH, type Provider, ProviderId, recordsOf, resetHolds, RESET_SLACK_MS, rolling, spent, UNSTATED, Usage, WindowKey, windowOfKey } from "./domain.ts"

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

describe("a usage holds all a reading of the pool holds", () => {
  const full = {
    at: 2_000,
    status: "allowed_warning",
    evidence: { at: 1_500, samples: 2 },
    windows: [{ span: rolling(300), used: 0.9, resetsAt: 9_000 }],
    absent: ["7d", "1mo"],
    absentAt: { "7d": 700 },
    unrecognised: ["five_hour"],
    limit: { kind: "usage-limit", scope: "account", until: 9_000 },
  }

  test("the provider's word on the account, its usage endpoint's evidence and each absence's own time are fields of it", () => {
    const decoded: unknown = Schema.decodeUnknownSync(Usage)(full)
    expect(decoded).toEqual(full)
  })

  test("an absence is read at its own time when carried, else at the usage's", () => {
    expect(absences(Schema.decodeUnknownSync(Usage)(full))).toEqual([{ window: WindowKey.make("7d"), at: 700 }, { window: WindowKey.make("1mo"), at: 2_000 }])
    expect(absences({ at: 1, windows: [] })).toEqual([])
  })
})

describe("a reset a reader gives", () => {
  test("holds when it is the provider's own or later by less than the slack, never when earlier", () => {
    expect([resetHolds(5_000, 5_000), resetHolds(6_001, 5_000), resetHolds(5_000 + RESET_SLACK_MS - 1, 5_000)]).toEqual([true, true, true])
    expect([resetHolds(4_999, 5_000), resetHolds(5_000 + RESET_SLACK_MS, 5_000)]).toEqual([false, false])
  })
})

describe("whose an integration is", () => {
  const data = (id: string, integrations: readonly [string, ...Array<string>]): Provider => ({
    id: ProviderId.make(id), name: id, integrations, login: "key", windows: [], resets: false, admission: { placement: "client", gated: false },
  })
  const [one, two] = [data("one", ["one", "one-b"]), data("two", ["two"])]
  const bound = (providers: ReadonlyArray<Provider>, bindings: Record<string, string>) =>
    Result.match(bind(providers, Object.fromEntries(Object.entries(bindings).map(([integration, id]) => [integration, ProviderId.make(id)]))), {
      onSuccess: (pairs) => pairs.map(([integration, id]) => `${integration}=${id}`).join(" "),
      onFailure: (clash) => `clash ids:${clash.ids.join(",")} integrations:${clash.integrations.join(",")} unknown:${clash.unknown.join(",")}`,
    })

  test("is the configuration's to say, and a provider's default when it is silent", () => {
    expect(bound([one, two], {})).toBe("one=one one-b=one two=two")
    expect(bound([one, two], { elsewhere: "two", "one-b": "two" })).toBe("elsewhere=two one-b=two one=one two=two")
  })

  test("is nobody's to guess: a shared default with no binding, a binding to no provider and a doubled id are clashes", () => {
    expect(bound([one, two, data("rival", ["two"])], {})).toBe("clash ids: integrations:two unknown:")
    expect(bound([one, two, data("rival", ["two"])], { two: "rival" })).toBe("two=rival one=one one-b=one")
    expect(bound([one, two], { elsewhere: "none" })).toBe("clash ids: integrations: unknown:elsewhere")
    expect(bound([one, data("one", ["other"])], {})).toBe("clash ids:one integrations: unknown:")
  })
})
