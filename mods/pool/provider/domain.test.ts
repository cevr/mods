// A window's key is the name the pool's readings already hold it under, and
// names its span and model back: the seam maps a reading to the domain and
// back without loss.
import { describe, expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import { agreeOn, agreesOnLaunch, countedBy, FLEET_BUSY, FLEET_UNAVAILABLE, LAUNCH_PROTOCOL, LaunchAgreement, launchTargetsOf, PEER_SKEW_MS, PeerStanding, reportStanding, saidOf, saidOfUnread, signInStep, SILENT_PEER_MS, skippedPeersText, UNMARKED, unreachableStanding } from "./domain.ts"
import { absences, AccountId, bind, clearedBy, declaredModelWindows, type Defaults, defaultsFlaws, familyOf, flaws, keyOf, kindLabel, kindOf, KindRule, modelWindows, MONTH, policyOf, priceOf, pricesOf, type Provider, ProviderId, recordsOf, reportKeys, resetHolds, signInFor, resetKinds, type ResetPolicy, RESET_SLACK_MS, rolling, spent, spillsFrom, UNSTATED, Usage, WindowKey, windowOfKey } from "./domain.ts"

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

describe("a provider's resets, models and reports are data", () => {
  const base = (id: string): Provider => ({ id: ProviderId.make(id), name: id, integrations: [id], login: "key", windows: [keyOf(rolling(300)), keyOf(rolling(10_080))], resets: false, admission: { placement: "client", gated: false } })
  const named: ResetPolicy = {
    key: "grants",
    kinds: [{ kind: "short", label: "short reset", notice: "s reset", period: keyOf(rolling(300)) }, { kind: "long", label: "long reset" }, { kind: "gift", label: "gift reset" }, { kind: "whole", label: "whole reset" }],
    kind: KindRule.cases.Named.make({ givesBack: "gift", alone: { name: "short_window", kind: "short" }, others: "long", both: "whole" }),
    clears: "named",
    names: { short_window: keyOf(rolling(300)), long_window: keyOf(rolling(10_080)) },
    deadline: "kept",
  }
  const one: ResetPolicy = { key: "credits", kinds: [{ kind: "credit", label: "credit reset" }], kind: KindRule.cases.One.make({ kind: "credit" }), clears: "all", names: {}, deadline: "restarted" }
  const placed: Provider = {
    ...base("placed"),
    windows: [keyOf(rolling(300)), keyOf(rolling(10_080)), keyOf(rolling(10_080), Option.some("Big"))],
    resets: true,
    reset: named,
    models: { family: { pattern: "^alpha-([a-z]+)", capital: true }, prices: { "alpha-big-1": [4, 5, 0.2, 20], "alpha-big-2": [8, 10, 0.4, 40], "alpha-small-1": [1, 1.25, 0.1, 5] } },
    admission: { placement: "pool", gated: false },
  }
  const paced: Provider = { ...base("paced"), resets: true, reset: one, models: { family: { pattern: "^beta-[\\d.]+-(.+)$", capital: false }, prices: { "beta-1.5-swift": [2, 2.5, 0.1, 10] } } }
  const telling: Provider = { ...base("telling"), windows: [keyOf(rolling(300), Option.some("group"))], reports: true }
  const all = [placed, paced, telling, base("plain")]

  test("a credit is of the kind it names, else of the kind its provider's rule tells by what it clears", () => {
    expect([
      kindOf(named, { clears: ["short_window"] }), kindOf(named, { clears: ["long_window"] }), kindOf(named, { clears: ["short_window", "long_window"] }), kindOf(named, {}),
      kindOf(named, { clears: ["long_window"], givesBack: true }), kindOf(named, { kind: "long", clears: ["short_window"], givesBack: true }),
    ]).toEqual(["short", "long", "whole", "whole", "gift", "long"])
    expect([kindOf(one, {}), kindOf(one, { kind: "short", clears: ["short_window"], givesBack: true })]).toEqual(["credit", "credit"])
  })

  test("a kind is read and told by its provider's words, and a kind nobody declares by its own name", () => {
    expect(resetKinds(all).map((each) => each.kind)).toEqual(["short", "long", "gift", "whole", "credit"])
    expect([kindLabel(all, "short"), kindLabel(all, "short", "notice"), kindLabel(all, "credit"), kindLabel(all, "credit", "notice"), kindLabel(all, "unheard", "notice")]).toEqual(["short reset", "s reset", "credit reset", "credit reset", "unheard"])
  })

  test("a policy is found by the key its resets are stored under, and a credit's names are window keys by its provider's map", () => {
    expect(["grants", "credits", "placed"].map((key) => Option.match(policyOf(all, key), { onNone: () => "none", onSome: (policy) => `${policy.clears} ${policy.deadline}` }))).toEqual(["named kept", "all restarted", "none"])
    expect(clearedBy(named, ["short_window", "long_window", "7d:Big", "elsewhere"])).toEqual(["5h", "7d", "7d:Big", "elsewhere"])
  })

  test("a model is of the family its provider's pattern names, whatever integration and case it is asked in, else of its own id", () => {
    expect(["alpha-big-2", "one/Alpha-Small-9", "beta-1.5-swift", "two/beta-2-swift-turbo", "gamma-7", "alpha"].map((model) => familyOf(all, model))).toEqual(["Big", "Small", "swift", "swift-turbo", "gamma-7", "alpha"])
  })

  test("a model weighs as its own row, else the first row of its family, else of the family that one extends, else nothing", () => {
    expect(pricesOf(all).map(([model]) => model)).toEqual(["alpha-big-1", "alpha-big-2", "alpha-small-1", "beta-1.5-swift"])
    expect(["alpha-big-2", "one/alpha-big-2", "alpha-big-9", "beta-2-swift-turbo-max", "gamma-7", "beta-2-slow"].map((model) => Option.getOrElse(Option.map(priceOf(all, model), (price) => price[0]), () => -1))).toEqual([8, 8, 4, 2, -1, -1])
  })

  test("the model windows asked before any reading are those of the providers the pool places requests on", () => {
    expect([modelWindows(placed), modelWindows(telling), declaredModelWindows(all), declaredModelWindows([paced, telling])]).toEqual([[WindowKey.make("7d:Big")], [WindowKey.make("5h:group")], [WindowKey.make("7d:Big")], []])
  })

  test("the providers that report are the wire's keys, by their ids", () => {
    expect([reportKeys(all), reportKeys([placed, paced])]).toEqual([[ProviderId.make("telling")], []])
  })

  test("sound data has no flaw", () => {
    expect(flaws(all)).toEqual([])
  })

  test("a flaw is told: resets with no policy or a policy with no resets, a key or a kind two providers share, a rule's undeclared kind, a name that is no window key, a pattern with no group", () => {
    expect(flaws([{ ...base("bare"), resets: true }, { ...base("extra"), reset: one }])).toEqual(["bare: resets and its reset policy disagree", "extra: resets and its reset policy disagree"])
    expect(flaws([paced, { ...base("twin"), resets: true, reset: one }])).toEqual(["two providers store resets under credits", "the reset kind credit is declared twice"])
    expect(flaws([{ ...paced, reset: { ...one, kind: KindRule.cases.One.make({ kind: "other" }) } }])).toEqual(["credits: its rule gives the undeclared kind other"])
    expect(flaws([{ ...placed, reset: { ...named, names: { short_window: WindowKey.make("soon") }, kinds: [...named.kinds, { kind: "odd", label: "odd reset", period: WindowKey.make("later") }] } }])).toEqual(["grants: later is no window key", "grants: soon is no window key"])
    expect(flaws([{ ...paced, models: { family: { pattern: "^beta-", capital: false }, prices: {} } }, { ...placed, models: { family: { pattern: "(", capital: false }, prices: {} } }])).toEqual(["paced: its family pattern is no pattern with a group", "placed: its family pattern is no pattern with a group"])
  })

  test("held work spills where the host's defaults say, by the keys the resets are stored under", () => {
    const defaults: Defaults = { integration: "placed", spill: [{ from: placed.id, to: paced.id }] }
    const bound = Result.getOrThrow(bind(all, {}))
    expect([spillsFrom(all, defaults, "credits"), spillsFrom(all, defaults, "grants"), spillsFrom(all, { ...defaults, spill: [] }, "credits")]).toEqual([["grants"], [], []])
    expect(defaultsFlaws(all, bound, defaults)).toEqual([])
    expect(defaultsFlaws(all, bound, { integration: "nobody", spill: [{ from: placed.id, to: telling.id }, { from: paced.id, to: paced.id }] })).toEqual(["the default integration nobody is nobody's", "work spills by telling, which gives no resets here", "paced spills to itself"])
  })

  test("a label typed to the sign-in command is the provider's whose prefix it carries, else the bare one's, whole", () => {
    const signing = [{ ...placed, signIn: {} }, paced, { ...telling, signIn: { prefix: "tell" } }]
    const whose = (providers: ReadonlyArray<Provider>, label: string) => Option.match(signInFor(providers, label), { onNone: () => "nobody", onSome: (found) => `${found.provider} ${found.label}` })
    expect(["tell:main", "main", "other:main", "tell:", "tellmain"].map((label) => whose(signing, label))).toEqual(["telling main", "placed main", "placed other:main", "telling ", "placed tellmain"])
    expect([whose([paced, { ...telling, signIn: { prefix: "tell" } }], "main"), whose([paced], "tell:main")]).toEqual(["nobody", "nobody"])
    expect(flaws([{ ...placed, signIn: {} }, { ...paced, signIn: {} }, { ...telling, signIn: { prefix: "tell" } }, { ...base("plain"), signIn: { prefix: "tell" } }])).toEqual(["two providers sign in bare labels", "two providers sign in under tell:"])
  })
})

describe("the sign-in mark's one rule", () => {
  test("a reading says a sign-in only by a refusal of that kind; an unread only by a signed-out login", () => {
    expect([saidOf(Option.some("signin")), saidOf(Option.some("usage-limit")), saidOf(Option.some("unauthorized")), saidOf(Option.none())]).toEqual(["signin", "ordinary", "ordinary", "ordinary"])
    expect([saidOfUnread("signed-out"), saidOfUnread("network"), saidOfUnread("unknown")]).toEqual(["signed-out", "unreadable", "unreadable"])
  })

  test("a sign-in or a signed-out login marks, an ordinary reading clears, an unreadable one and anything read before the mark change nothing", () => {
    const marked = signInStep(UNMARKED, "signed-out", 10)
    expect([marked, signInStep(UNMARKED, "signin", 10), signInStep(marked, "ordinary", 10)]).toEqual([{ needed: true, at: 10 }, { needed: true, at: 10 }, { needed: false, at: 10 }])
    expect([signInStep(marked, "unreadable", 11), signInStep(marked, "ordinary", 9), signInStep(marked, "signin", 9)].every((after) => after === marked)).toBe(true)
  })
})

describe("which spends a window counts", () => {
  const FIVE_HOURS = keyOf(rolling(300))
  const GRP = keyOf(rolling(300), Option.some("grp"))
  const REST = keyOf(rolling(10_080), Option.some("rest"))
  const data = (windows: Provider["windows"], models: NonNullable<Provider["models"]>): Provider => ({ id: ProviderId.make("law-grouped"), name: "Law", integrations: ["law-grouped"], login: "app", windows, resets: false, models, admission: { placement: "client", gated: false } })
  const models = { family: { pattern: "^(grp)-4-", capital: true }, prices: { "grp-4-a": [2, 2, 0.2, 12] } } as const
  const grouped = data([GRP, REST], { ...models, groups: { grp: "^grp", rest: "^(?!grp)" } })

  test("a window of the whole account counts every family; one on a model counts the family of its name, spelled as it is, when its provider says no group", () => {
    const none = Option.none<Provider>()
    expect(["Fable", "fable", "Opus"].map(countedBy(none, "7d:Fable"))).toEqual([true, false, false])
    expect(["Fable", "anything"].map(countedBy(none, "7d"))).toEqual([true, true])
    expect(["Grp", "grp"].map(countedBy(Option.some(data([GRP], models)), GRP))).toEqual([false, true])
  })

  test("a window on a quota group counts the families its provider's pattern says, in any case: each family in one group", () => {
    const families = ["Grp", "grp-3-old", "grp-9-new", "Opus", "sol"]
    expect(families.map(countedBy(Option.some(grouped), "5h:grp"))).toEqual([true, true, true, false, false])
    expect(families.map(countedBy(Option.some(grouped), "7d:rest"))).toEqual([false, false, false, true, true])
  })

  test("the data is unsound when a family of its price rows is counted by no window, when a group is no window's model, and when its pattern is none", () => {
    expect(flaws([grouped])).toEqual([])
    expect(flaws([data([GRP], models)])).toEqual(["law-grouped: none of its windows counts its family Grp"])
    expect(flaws([data([GRP], { ...models, groups: { grp: "^grp", other: "(" } })])).toEqual(["law-grouped: its quota group other is the model of none of its windows", "law-grouped: the pattern of its quota group other is no pattern"])
    expect(flaws([data([FIVE_HOURS, GRP], models)])).toEqual([])
  })

  test("the data is unsound when a provider's price row is named by an earlier provider's pattern", () => {
    const first: Provider = { ...data([FIVE_HOURS], { family: { pattern: "^([a-z]+)-", capital: false }, prices: { "any-1": [1, 1, 1, 1] } }), id: ProviderId.make("law-first"), integrations: ["law-first"] }
    expect(flaws([first, grouped])).toEqual(["law-grouped: its price row grp-4-a is named by another provider's pattern"])
    expect(flaws([grouped, first])).toEqual([])
  })
})

describe("launch agreement across peers", () => {
  test("a silent peer passes and is named; refusing, legacy, skewed and incompatible peers hold", () => {
    expect(SILENT_PEER_MS).toBe(30_000)
    expect(PEER_SKEW_MS).toBe(60_000)
    expect(reportStanding({ launchProtocol: LAUNCH_PROTOCOL, at: 100_000 }, 100_000)).toEqual(PeerStanding.cases.Agrees.make({}))
    expect(reportStanding({ at: 100_000 }, 100_000)).toEqual(PeerStanding.cases.Unusable.make({ cause: "legacy", why: "has not installed negotiated launch admission" }))
    expect(reportStanding({ launchProtocol: LAUNCH_PROTOCOL, at: 100_000 - PEER_SKEW_MS - 1 }, 100_000)).toEqual(PeerStanding.cases.Unusable.make({ cause: "skewed", why: "clock is outside the launch agreement's tolerance" }))
    expect(unreachableStanding({ message: "HTTP 500", answered: true })).toEqual(PeerStanding.cases.Unusable.make({ cause: "incompatible", why: "HTTP 500" }))
    expect(unreachableStanding({ message: "no answer in 10s" })).toEqual(PeerStanding.cases.Silent.make({ why: "no answer in 10s" }))

    const passed = agreeOn([
      { peer: "workbox", standing: PeerStanding.cases.Agrees.make({}) },
      { peer: "third", standing: PeerStanding.cases.Silent.make({ why: "no answer in 10s" }) },
    ])
    expect(passed).toEqual(LaunchAgreement.cases.Proceed.make({ skipped: [{ peer: "third", why: "no answer in 10s" }] }))
    expect(LaunchAgreement.match(passed, { Proceed: ({ skipped }) => skippedPeersText(skipped), Held: () => Option.none() })).toEqual(Option.some("launch agreement skipped third: no answer in 10s"))
    expect(skippedPeersText([])).toEqual(Option.none())

    expect(agreeOn([
      { peer: "third", standing: PeerStanding.cases.Refuses.make({ reason: "lent to another" }) },
      { peer: "fourth", standing: PeerStanding.cases.Silent.make({ why: "no answer in 10s" }) },
    ])).toEqual(LaunchAgreement.cases.Held.make({ reasonCode: FLEET_BUSY, reason: "launch agreement held: third: lent to another" }))

    expect(agreeOn([
      { peer: "third", standing: PeerStanding.cases.Unusable.make({ cause: "incompatible", why: "HTTP 500" }) },
      { peer: "fourth", standing: PeerStanding.cases.Silent.make({ why: "no answer in 10s" }) },
    ])).toEqual(LaunchAgreement.cases.Held.make({ reasonCode: FLEET_UNAVAILABLE, reason: "launch agreement unavailable: third: HTTP 500" }))
  })

  test("agreesOnLaunch selects non-gated providers by admission.gated alone", () => {
    const paced: Provider = { id: ProviderId.make("law-paced"), name: "Paced", integrations: ["law-paced"], login: "key", windows: [keyOf(rolling(300))], resets: false, admission: { placement: "client", gated: false } }
    const gated: Provider = { id: ProviderId.make("law-gated"), name: "Gated", integrations: ["law-gated"], login: "app", windows: [keyOf(rolling(300))], resets: false, admission: { placement: "client", gated: true } }
    expect(agreesOnLaunch(paced)).toBe(true)
    expect(agreesOnLaunch(gated)).toBe(false)
    expect(launchTargetsOf([paced, gated])).toEqual([{ provider: paced, providerID: "law-paced", model: "law-model" }])
  })
})
