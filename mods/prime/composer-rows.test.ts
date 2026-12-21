// The rows around the composer at every width: never an ellipsis, never wider than the row, never part of a word;
// short forms before a segment drops; no way down (`↓`) in the tray, ever; and, where the long forms fit, the very
// rows origin/main 6d5f9bce drew (composer-rows.fixture.ts, captured from its own words and layout at 100, 140 and
// 200 columns) less its `↓ subagents`, everything else in the same columns.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Boolean as Bool, Option } from "effect"
import { type CurrentModel, modelWord, type Usage, usageShort } from "./chrome.ts"
import { type Fitted, hintRow, type HintInput, type HintLeft, rowText, runsText, trayRow, type TrayInput, upstreamShort } from "./composer-rows.ts"
import { HINT, TRAY } from "./composer-rows.fixture.ts"

const MODELS: ReadonlyArray<Option.Option<CurrentModel>> = [
  Option.some({ providerID: "anthropic", modelID: "claude-fable-5-2" }),
  Option.some({ providerID: "anthropic", modelID: "claude-opus-5-5", variant: "high" }),
  Option.some({ providerID: "openai", modelID: "gpt-5.1-codex" }),
  Option.some({ providerID: "fireworks", modelID: "accounts/fireworks/models/some-very-long-unknown-model-name-instruct-2025-11-01" }),
  Option.none(),
]
const QUEUED = [Option.none(), Option.some<CurrentModel>({ providerID: "anthropic", modelID: "claude-opus-5-5", variant: "max" })]
const PERCENTS = [0, 7, 42, 100]
const USAGES: ReadonlyArray<Option.Option<Usage>> = [
  Option.none(),
  ...PERCENTS.flatMap((percent) => [
    { tokens: percent * 2000, percent },
    ...[0, 99, 100].map((cache) => ({ tokens: percent * 2000, percent, cache })),
  ]).map(Option.some),
  Option.some({ tokens: 64_000, cache: 0 }),
  ...([
    { tokens: 84_000, percent: 42, cache: 99, rate: 84 },
    { tokens: 84_000, percent: 42, rate: 84 },
    { tokens: 64_000, cache: 0, rate: 84 },
    { tokens: 850, percent: 3, rate: 1 },
  ] as ReadonlyArray<Usage>).map(Option.some),
]
const HINTS = [
  { child: false, others: 0 },
  { child: false, others: 4 },
  { child: true, others: 0 },
  { child: true, others: 2 },
]
const WIDTHS = Arr.range(20, 200)
const FABLE = Option.some<CurrentModel>({ providerID: "anthropic", modelID: "claude-fable-5-2" })
const FABLE_USAGE = Option.some<Usage>({ tokens: 84_000, percent: 42, cache: 99 })

const LONG_UPSTREAM = { lead: "upstream +167", rest: " · merge blocked" }
const LEFTS: ReadonlyArray<HintLeft> = [
  { kind: "send", hint: "Ctrl+Enter interrupt and send" },
  { kind: "send", hint: "" },
  { kind: "leader", keys: "ctrl+x" },
  { kind: "starting", line: Option.some({ lead: "server starting", rest: " · 42s · a prompt sent now waits for it" }) },
]
const UPSTREAMS = [Option.none(), Option.some(LONG_UPSTREAM), Option.some({ lead: "update failed", rest: " · pool: Cannot find package; rolled back" })]

const cells = (text: string) => [...text].length
const split = (text: string) => text.split(/\s+/).filter((word) => word !== "")
/** The words of the rows' sides as whole forms. */
const words = (rows: ReadonlyArray<Fitted>) => rows.flatMap((row) => [row.left, row.right].flatMap((runs) => split(runsText(runs))))

/**
 * What breaks the law in a row: wider than its width, a word that is no word of its forms' (part of one, cut), or an
 * ellipsis (a leader chord's own `…`, origin/main's mark that the chord waits, is not a cut).
 */
function broken(row: Fitted, width: number, known: ReadonlySet<string>) {
  const text = rowText(row, width)
  const marks = text.replace(/Ctrl\+X …/, "")
  return cells(text) > width || split(text).some((word) => !known.has(word)) || marks.includes("…") || marks.includes("...")
}

describe("the tray under the composer", () => {
  test("at every width 20..200, for every model, usage and hint, drops whole segments and never cuts one", () => {
    const inputs: ReadonlyArray<TrayInput> = MODELS.flatMap((model) =>
      QUEUED.flatMap((queued) => USAGES.flatMap((usage) => HINTS.map((hint) => ({ model, queued, usage, ...hint })))),
    )
    const bad = inputs.flatMap((input) => {
      // The words a whole segment can show: its long forms, and its short ones as chrome.ts says them.
      const short = [
        Option.match(input.model, { onNone: () => "?", onSome: (model) => modelWord(model.modelID) }),
        ...Option.toArray(Option.map(input.queued, (next) => `→ ${modelWord(next.modelID)}`)),
        ...Option.toArray(Option.map(input.usage, usageShort)),
        "↑ back · ←/→",
      ]
      const known = new Set([...words([trayRow(10_000, input)]), ...split(short.join(" "))])
      return WIDTHS.flatMap((width) => Arr.filter([`${width} ${input.child} ${input.others} → ${rowText(trayRow(width, input), width)}`], () => broken(trayRow(width, input), width, known)))
    })
    expect(inputs.length).toBe(5 * 2 * 22 * 4)
    expect(bad.slice(0, 5)).toEqual([])
  })

  test("never shows the way down, at any width 20..200, for any model, usage, hint or subagent count", () => {
    const down = MODELS.flatMap((model) =>
      QUEUED.flatMap((queued) =>
        USAGES.flatMap((usage) =>
          HINTS.flatMap((hint) =>
            WIDTHS.flatMap((width) => Arr.filter([`${width} ${hint.child} ${hint.others}`], () => rowText(trayRow(width, { model, queued, usage, ...hint }), width).includes("↓"))),
          ),
        ),
      ),
    )
    expect(down.slice(0, 5)).toEqual([])
  })

  test("reads the model as its family word and the usage as context%/cache% once it is tight", () => {
    const fable = { model: FABLE, queued: Option.none(), usage: FABLE_USAGE, child: false, others: 4 }
    expect(rowText(trayRow(37, fable), 37)).toBe(" ".repeat(22) + "fable · 42%/99%")
    expect(rowText(trayRow(100, fable), 100)).toBe(" ".repeat(60) + "claude-fable-5-2 · 84k (42%) · cache 99%")
    expect(rowText(trayRow(30, { ...fable, usage: Option.some({ tokens: 84_000, percent: 42 }) }), 30)).toBe(" ".repeat(19) + "fable · 42%")
  })

  test("puts tokens per second right after the cache part, or after the window part when there is no cache", () => {
    const wide = { model: FABLE, queued: Option.none(), child: false, others: 0 }
    const at = (usage: Usage) => rowText(trayRow(140, { ...wide, usage: Option.some(usage) }), 140)
    expect(at({ tokens: 207_000, percent: 42, cache: 99, rate: 84 })).toEndWith("claude-fable-5-2 · 207k (42%) · cache 99% · 84 tok/s")
    expect(at({ tokens: 207_000, percent: 42, rate: 84 })).toEndWith("claude-fable-5-2 · 207k (42%) · 84 tok/s")
    expect(at({ tokens: 64_000, cache: 0, rate: 84 })).toEndWith("claude-fable-5-2 · 64k · cache 0% · 84 tok/s")
    expect(at({ tokens: 64_000, rate: 84 })).toEndWith("claude-fable-5-2 · 64k · 84 tok/s")
  })

  test("keeps the base's row at every width where the short form is used today", () => {
    const base = { model: FABLE, queued: Option.none(), child: false, others: 0 }
    const plain: Usage = { tokens: 84_000, percent: 42, cache: 99 }
    const shortWidths = Arr.range(20, 200).filter((width) => !runsText(trayRow(width, { ...base, usage: Option.some(plain) }).right).includes("cache"))
    expect(shortWidths.length).toBeGreaterThan(1)
    const unequal = shortWidths.filter((width) => rowText(trayRow(width, { ...base, usage: Option.some({ ...plain, rate: 84 }) }), width) !== rowText(trayRow(width, { ...base, usage: Option.some(plain) }), width))
    expect(unequal).toEqual([])
    expect(rowText(trayRow(37, { ...base, usage: Option.some({ ...plain, rate: 84 }) }), 37)).toBe(" ".repeat(22) + "fable · 42%/99%")
  })

  test("never lets the right side exceed its box at any width 20..200 with a rate", () => {
    const usages: ReadonlyArray<Usage> = [
      { tokens: 207_000, percent: 42, cache: 99, rate: 84 },
      { tokens: 207_000, percent: 42, rate: 84 },
      { tokens: 64_000, cache: 0, rate: 1234 },
      { tokens: 850, percent: 3, rate: 1 },
    ]
    const bad = usages.flatMap((usage) =>
      HINTS.flatMap((hint) =>
        WIDTHS.flatMap((width) => {
          const row = trayRow(width, { model: FABLE, queued: Option.none(), usage: Option.some(usage), ...hint })
          return Arr.filter([`${width} ${runsText(row.right)}`], () => cells(runsText(row.right)) > width)
        }),
      ),
    )
    expect(bad.slice(0, 5)).toEqual([])
  })

  test("drops the way across first, then the way back, then the model, keeping the context share longest", () => {
    const input = { model: FABLE, queued: Option.none(), usage: FABLE_USAGE, child: true, others: 2 }
    expect(rowText(trayRow(31, input), 31)).toBe("↑ back · ←/→    fable · 42%/99%")
    expect(rowText(trayRow(30, input), 30)).toBe("↑ back         fable · 42%/99%")
    expect(rowText(trayRow(24, input), 24)).toBe("         fable · 42%/99%")
    expect(rowText(trayRow(18, input), 18)).toBe(" ".repeat(11) + "42%/99%")
  })

  test("keeps every pressable part over exactly its text, in short forms too", () => {
    const none = { model: Option.none(), queued: Option.none(), usage: Option.none() }
    expect(trayRow(30, { ...none, child: true, others: 2 }).left).toEqual([
      { text: "↑ back", move: "parent" },
      { text: " · " },
      { text: "←", move: "previous" },
      { text: "/" },
      { text: "→", move: "next" },
    ])
    expect(trayRow(30, { ...none, child: true, others: 0 }).left).toEqual([{ text: "↑ back to parent", move: "parent" }])
    expect(trayRow(30, { ...none, child: false, others: 3 }).left).toEqual([])
  })

  test("is the row origin/main 6d5f9bce drew wherever its long forms fit (100, 140, 200 columns), less its way down", () => {
    // That row with its `↓ subagents` blanked: the way back and across, the model and the usage stay in their columns.
    const DOWN = "↓ subagents"
    const expected = TRAY.map((shown) =>
      Bool.match(shown.row.startsWith(DOWN), { onTrue: () => (" ".repeat(DOWN.length) + shown.row.slice(DOWN.length)).trimEnd(), onFalse: () => shown.row }),
    )
    expect(TRAY.filter((shown) => shown.row.startsWith(DOWN)).length).toBeGreaterThan(100)
    const drawn = TRAY.map((shown) =>
      rowText(
        trayRow(shown.width, {
          model: Option.fromNullishOr(shown.model),
          queued: Option.fromNullishOr(shown.queued),
          usage: Option.fromNullishOr(shown.usage),
          child: shown.child,
          others: shown.others,
        }),
        shown.width,
      ),
    )
    expect(TRAY.length).toBeGreaterThan(400)
    expect(drawn).toEqual(expected)
  })
})

describe("the hint line above the composer", () => {
  test("at every width 20..200, with a long upstream notice, drops whole segments and never cuts one", () => {
    const inputs: ReadonlyArray<HintInput> = LEFTS.flatMap((left) => [false, true].flatMap((update) => UPSTREAMS.map((upstream) => ({ left, update, upstream }))))
    const bad = inputs.flatMap((input) => {
      const short = ["Ctrl+Enter send now", "Ctrl+x", "server starting · 42s", "restart to update", ...Option.toArray(Option.map(input.upstream, (notice) => Object.values(upstreamShort(notice)).join("")))]
      const known = new Set([...words([hintRow(10_000, input)]), ...split(short.join(" "))])
      return WIDTHS.flatMap((width) => Arr.filter([`${width} ${input.left.kind} → ${rowText(hintRow(width, input), width)}`], () => broken(hintRow(width, input), width, known)))
    })
    expect(bad.slice(0, 5)).toEqual([])
  })

  test("reads the upstream notice short before it drops", () => {
    const input: HintInput = { left: { kind: "send", hint: "" }, update: false, upstream: Option.some(LONG_UPSTREAM) }
    expect(rowText(hintRow(37, input), 37)).toBe(" ".repeat(8) + "upstream +167 · merge blocked")
    expect(rowText(hintRow(30, input), 30)).toBe(" ".repeat(18) + "+167 blocked")
    expect(upstreamShort({ lead: "upstream +12", rest: "" })).toEqual({ lead: "+12", rest: "" })
    expect(upstreamShort({ lead: "update failed", rest: " · guard: not loaded" })).toEqual({ lead: "update failed", rest: "" })
  })

  test("is the row origin/main drew wherever its long forms fit (100, 140, 200 columns)", () => {
    const leftOf = (shown: (typeof HINT)[number]["left"]): HintLeft => {
      if (shown.kind === "starting") return { kind: "starting", line: Option.some(shown.line) }
      return shown
    }
    const drawn = HINT.map((shown) => rowText(hintRow(shown.width, { left: leftOf(shown.left), update: shown.update, upstream: Option.fromNullishOr(shown.upstream) }), shown.width))
    expect(HINT.length).toBeGreaterThan(60)
    expect(drawn).toEqual(HINT.map((shown) => shown.row))
  })
})

describe("the short forms", () => {
  test("name a model by its family word, OpenAI's by gpt- and its version, an unknown one by its last meaningful part", () => {
    expect(
      [
        "claude-fable-5-2",
        "claude-opus-5-5",
        "claude-sonnet-4-5-20250929",
        "claude-haiku-4-5",
        "gpt-5.1-codex",
        "openai/gpt-4o-mini",
        "gemini-2.5-pro",
        "accounts/x/models/nova-max-instruct-2025-11-01",
      ].map(modelWord),
    ).toEqual(["fable", "opus", "sonnet", "haiku", "gpt-5.1", "gpt-4o", "gemini", "max"])
  })

  test("read the usage context first, cache second", () => {
    expect(usageShort({ tokens: 84_000, percent: 42, cache: 99 })).toBe("42%/99%")
    expect(usageShort({ tokens: 84_000, percent: 42 })).toBe("42%")
    expect(usageShort({ tokens: 64_000, cache: 0 })).toBe("64k/0%")
  })
})
