// A reply's table on a narrow pane, on the pinned opentui: a MarkdownRenderable
// in opentui's test renderer, fitted by `fitTables` and hooked by `attach` as
// Prose fits and hooks the host's Markdown. A table whose grid does not fit
// draws as one entry per row, each column's name a heading line with its value
// below, a thematic-break rule between rows; a table that
// fits draws the grid exactly as an unfitted Markdown does; a resize switches
// the form in the very frame that shows the new width; a streamed table never
// shows its grid while narrow; the list's text copies as it reads.
import { describe, expect } from "bun:test"
import {
  createMarkdownCodeBlockRenderer,
  MarkdownRenderable,
  RGBA,
  SyntaxStyle,
  TextAttributes,
  TextRenderable,
  type CapturedSpan,
} from "@opentui/core"
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { Effect, Option, Schedule } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { attach, type Look } from "./emphasis.ts"
import { fitTables, workableWidth } from "./table.ts"

const PASSES = 400
const POLL = "20 millis"

const SUCCESS = RGBA.fromHex("#22aa44")
const ERROR = RGBA.fromHex("#dd3333")
const GROUND = RGBA.fromHex("#113322")
const CODE = RGBA.fromHex("#00ff00")
const RULE = RGBA.fromHex("#7a5c99")

const look: Look = {
  chip: (pill) => ({ fg: Option.getOrElse(Option.as(Option.filter(Option.some(pill.word.tone), (tone) => tone === "error"), ERROR), () => SUCCESS), bg: GROUND, attributes: 0 }),
  mark: () => SUCCESS,
}

const TABLE = [
  "Before the table.",
  "",
  "| unit | state | note | owner |",
  "|---|---|---|---|",
  "| **draw** | [[Failed: 3 tests]] | see `bun test` output, then the long tail of the reply's note | [docs](https://example.com/d) |",
  "| lint | [[Done]] | | cvr |",
  "",
  "After the table.",
].join("\n")

/** The owner's long cell (2026-11-30, a 170-column Rex pane drew this table as a list). */
const SENTENCE = "74% of 21.5 GB allocated is per-test keys, each rebuilding one memo; garbage collection is 51% of CPU"

/** The owner's table: four columns, short cells and one long sentence. */
const OWNER = [
  "Before the table.",
  "",
  "| Command | Instructions | Memory | Where it goes |",
  "|---|---|---|---|",
  `| \`ergo graph export\` on the compiler | 1,146.5 G | 919 MB | ${SENTENCE} |`,
  "| `ergo check` on the compiler | 412.0 G | 610 MB | parsing dominates: 38% in the lexer's token table |",
  "",
  "After the table.",
].join("\n")

/** The owner's table at 45 columns: the heading list, a rule between its rows. */
const OWNER_LIST = [
  "Before the table.",
  "",
  "Command",
  "ergo graph export on the compiler",
  "Instructions",
  "1,146.5 G",
  "Memory",
  "919 MB",
  "Where it goes",
  "74% of 21.5 GB allocated is per-test keys,",
  "each rebuilding one memo; garbage collection",
  "is 51% of CPU",
  "─────────────────────────────────────────────",
  "Command",
  "ergo check on the compiler",
  "Instructions",
  "412.0 G",
  "Memory",
  "610 MB",
  "Where it goes",
  "parsing dominates: 38% in the lexer's token",
  "table",
  "",
  "After the table.",
]

/** Two columns, one long cell. */
const TWO = [
  "Before the table.",
  "",
  "| who | what |",
  "|---|---|",
  `| cvr | ${SENTENCE} |`,
  "",
  "After the table.",
].join("\n")

/** The list the table draws as on a 45-column pane, line by line: headings, their values below, a rule between rows. */
const LIST = [
  "Before the table.",
  "",
  "unit",
  "draw",
  "state",
  " ✗ Failed: 3 tests",
  "note",
  "see bun test output, then the long tail of",
  "the reply's note",
  "owner",
  "docs (https://example.com/d)",
  "─────────────────────────────────────────────",
  "unit",
  "lint",
  "state",
  " ✓ Done",
  "note",
  "owner",
  "cvr",
  "",
  "After the table.",
]

const NARROW = 45
const WIDE = 160

const renderer = (width: number) =>
  Effect.acquireRelease(
    Effect.promise(() => createTestRenderer({ width, height: 40 })),
    (setup) => Effect.promise(() => setup.dispose()),
  )

/** A Markdown as the host's ui.Markdown makes it; `fit` fits its tables and draws its emphasis, as Prose does. */
const markdown = (setup: TestRendererSetup, options: { readonly content: string; readonly streaming: boolean; readonly fit: boolean }) => {
  const syntaxStyle = SyntaxStyle.fromStyles(
    {
      default: { fg: RGBA.fromHex("#ffffff") },
      conceal: { fg: RULE },
      "markup.raw": { fg: CODE },
      "markup.strong": { fg: RGBA.fromHex("#ffffff"), bold: true },
      "markup.heading": { fg: RGBA.fromHex("#ffffff"), bold: true },
    },
    setup.renderer.nativeScene,
  )
  const made = new MarkdownRenderable(setup.renderer, {
    syntaxStyle,
    conceal: true,
    streaming: options.streaming,
    content: options.content,
    tableOptions: { style: "grid", cellPaddingX: 1 },
  })
  setup.renderer.root.add(made)
  attach(made, look)
  if (options.fit) fitTables(made)
  return made
}

const until = (setup: TestRendererSetup, ready: (frame: string) => boolean) =>
  Effect.promise(() => setup.renderOnce()).pipe(
    Effect.map(() => setup.captureCharFrame()),
    Effect.filterOrFail(ready, () => "the frame never showed it"),
    Effect.retry({ schedule: Schedule.spaced(POLL), times: PASSES }),
    Effect.orDie,
  )

const lines = (frame: string) => {
  const all = frame.split("\n").map((line) => line.trimEnd())
  while (all.at(-1) === "") all.pop()
  return all
}

/** Whether a frame draws a grid: a box-drawing corner, junction or column border (a rule draws `─` alone). */
const grid = (frame: string) => /[┌┐└┘│├┤┬┴┼]/.test(frame)

const spanOf = (setup: TestRendererSetup, text: string) =>
  Option.fromNullishOr(
    setup
      .captureSpans()
      .lines.flatMap((line): ReadonlyArray<CapturedSpan> => line.spans)
      .find((span) => span.text.includes(text)),
  )
const channels = (color: { readonly r: number; readonly g: number; readonly b: number }) => [color.r, color.g, color.b].map((value) => Math.round(value * 255))

describe("a reply's table fits its pane", () => {
  effectTest(
    "the rule: each column its widest cell when narrower, else its longest word held to 10..20, plus padding and borders",
    Effect.sync(() => {
      const cell = (text: string) => [{ __isChunk: true as const, text }]
      const content = [
        [cell("a"), cell("bbb"), cell("a long sentence of short words that wraps"), cell("see https://example.com/a/very/long/path")],
        [cell("cc"), cell("d"), cell("x"), cell("y")],
      ]
      expect(workableWidth(content, { paddingX: 1, borders: true, outerBorder: true, columnGap: 0 })).toBe(2 + 2 + 3 + 2 + 10 + 2 + 20 + 2 + 5)
      expect(workableWidth(content, { paddingX: 0, borders: false, outerBorder: false, columnGap: 2 })).toBe(2 + 3 + 10 + 20 + 3 * 2)
    }),
    hangGuard("unit-law"),
  )

  effectTest(
    "the owner's table (one long-sentence cell): a grid at 170 and at 100 columns, the long cell wrapped, the list at 45",
    Effect.gen(function* () {
      const ready = (shown: string) => shown.includes("After") && shown.includes("610 MB")
      const wide = yield* renderer(170)
      markdown(wide, { content: OWNER, streaming: false, fit: true })
      const at170 = lines(yield* until(wide, ready))
      expect(grid(at170.join("\n"))).toBe(true)
      expect(at170.some((line) => line.includes(SENTENCE))).toBe(true)
      const mid = yield* renderer(100)
      markdown(mid, { content: OWNER, streaming: false, fit: true })
      const at100 = lines(yield* until(mid, ready))
      expect(grid(at100.join("\n"))).toBe(true)
      expect(at100.every((line) => line.length <= 100)).toBe(true)
      // The long cell wraps at word boundaries inside its column: its lines, read in order, are the sentence.
      const last = (line: string) => Option.getOrElse(Option.fromUndefinedOr(line.split("│").at(-2)), () => "").trim()
      const column = at100.filter((line) => line.startsWith("│")).map(last)
      expect(column.join(" ")).toContain(SENTENCE)
      expect(column.filter((line) => SENTENCE.includes(line) && line !== "").length).toBeGreaterThan(1)
      const phone = yield* renderer(NARROW)
      markdown(phone, { content: OWNER, streaming: false, fit: true })
      const at45 = lines(yield* until(phone, ready))
      expect(grid(at45.join("\n"))).toBe(false)
      expect(at45).toEqual(OWNER_LIST)
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "a 2-column table with one long cell at 60 columns is a grid, the long cell wrapped",
    Effect.gen(function* () {
      const setup = yield* renderer(60)
      markdown(setup, { content: TWO, streaming: false, fit: true })
      const frame = lines(yield* until(setup, (shown) => shown.includes("After") && shown.includes("cvr")))
      expect(grid(frame.join("\n"))).toBe(true)
      expect(frame.every((line) => line.length <= 60)).toBe(true)
      expect(frame.filter((line) => line.startsWith("│")).length).toBeGreaterThan(3)
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "narrow (45 columns): each column's name a heading line, its value wrapped below, a rule between rows, styling kept",
    Effect.gen(function* () {
      const setup = yield* renderer(NARROW)
      markdown(setup, { content: TABLE, streaming: false, fit: true })
      const frame = yield* until(setup, (shown) => shown.includes("After") && shown.includes("Done"))
      expect(lines(frame)).toEqual(LIST)
      expect(grid(frame)).toBe(false)
      const bold = (text: string) => Option.map(spanOf(setup, text), (span) => (span.attributes & TextAttributes.BOLD) !== 0)
      expect(bold("state")).toEqual(Option.some(true))
      expect(bold("owner")).toEqual(Option.some(true))
      expect(bold("cvr")).toEqual(Option.some(false))
      expect(bold("draw")).toEqual(Option.some(true))
      expect(Option.map(spanOf(setup, "──"), (span) => channels(span.fg))).toEqual(Option.some(channels(RULE)))
      expect(Option.map(spanOf(setup, "bun test"), (span) => channels(span.fg))).toEqual(Option.some(channels(CODE)))
      const pill = spanOf(setup, " ✗ Failed: 3 tests ")
      expect(Option.map(pill, (span) => [channels(span.fg), channels(span.bg)])).toEqual(Option.some([channels(ERROR), channels(GROUND)]))
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "wide: the grid exactly as an unfitted Markdown draws it",
    Effect.gen(function* () {
      const fitted = yield* renderer(WIDE)
      markdown(fitted, { content: TABLE, streaming: false, fit: true })
      const plain = yield* renderer(WIDE)
      markdown(plain, { content: TABLE, streaming: false, fit: false })
      const ready = (shown: string) => shown.includes("After") && shown.includes("Done")
      const want = yield* until(plain, ready)
      const got = yield* until(fitted, ready)
      expect(grid(got)).toBe(true)
      expect(got).toBe(want)
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "a resize switches the form in the first frame at the new width, both ways",
    Effect.gen(function* () {
      const setup = yield* renderer(WIDE)
      markdown(setup, { content: TABLE, streaming: false, fit: true })
      const wide = yield* until(setup, (shown) => shown.includes("After") && shown.includes("Done"))
      expect(grid(wide)).toBe(true)
      for (const _ of [1, 2]) {
        setup.resize(NARROW, 40)
        yield* Effect.promise(() => setup.renderOnce())
        expect(lines(setup.captureCharFrame())).toEqual(LIST)
        setup.resize(WIDE, 40)
        yield* Effect.promise(() => setup.renderOnce())
        expect(setup.captureCharFrame()).toBe(wide)
      }
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "streamed while narrow: the grid while it fits, the list from the first frame it does not, never the grid again",
    Effect.gen(function* () {
      const setup = yield* renderer(NARROW)
      const made = markdown(setup, { content: "", streaming: true, fit: true })
      // The first row's workable grid is 4 + 10 + 10 + the owner column, 8 padding, 5 borders: the open link draws as
      // "docs" (5); once its row's line ends (streaming holds the undecided last line), "docs (https://example.com/d)"
      // asks for 20 and the grid (57) no longer fits 45.
      const overflows = (shown: string) => shown.includes("example.com/d) |\n")
      const wrong: Array<string> = []
      for (let end = 1; end <= TABLE.length; end += 3) {
        const shown = TABLE.slice(0, end)
        made.content = shown
        yield* Effect.promise(() => setup.renderOnce())
        const frame = setup.captureCharFrame()
        // The list, and no grid, exactly when the grid would overflow.
        const listed = frame.includes("unit") && lines(frame).includes("draw") && !grid(frame)
        if (listed !== overflows(shown)) wrong.push(`${end}: listed ${listed}`)
      }
      made.content = TABLE
      made.streaming = false
      const frame = yield* until(setup, (shown) => lines(shown).join("\n") === LIST.join("\n"))
      expect(wrong).toEqual([])
      expect(lines(frame)).toEqual(LIST)
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "a block renderer the host sets later is wrapped, so the tables stay fitted and its code blocks still render",
    Effect.gen(function* () {
      const setup = yield* renderer(NARROW)
      const made = markdown(setup, { content: `${TABLE}\n\n\`\`\`demo\nx\n\`\`\``, streaming: false, fit: true })
      const host = createMarkdownCodeBlockRenderer({ demo: () => new TextRenderable(setup.renderer, { content: "DEMO BLOCK" }) })
      made.renderBlock = host
      expect(made.renderBlock).toBe(host)
      const frame = yield* until(setup, (shown) => shown.includes("DEMO BLOCK") && shown.includes("After"))
      expect(lines(frame)).toEqual([...LIST, "", "DEMO BLOCK"])
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "the rule between rows is drawn as the Markdown draws a thematic break: its glyphs, its colour, its width",
    Effect.gen(function* () {
      const setup = yield* renderer(NARROW)
      markdown(setup, { content: `${TABLE}\n\n---`, streaming: false, fit: true })
      const frame = yield* until(setup, (shown) => shown.includes("After") && shown.includes("cvr"))
      const ruled = lines(frame).filter((line) => line.startsWith("─"))
      expect(ruled).toEqual(["─".repeat(NARROW), "─".repeat(NARROW)])
      const rules = setup
        .captureSpans()
        .lines.flatMap((line): ReadonlyArray<CapturedSpan> => line.spans)
        .filter((span) => span.text.startsWith("──"))
        .map((span) => channels(span.fg))
      expect(rules).toEqual([channels(RULE), channels(RULE)])
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  effectTest(
    "the list copies as it reads: headings and values a line each, the rule nothing",
    Effect.gen(function* () {
      const setup = yield* renderer(NARROW)
      markdown(setup, { content: TABLE, streaming: false, fit: true })
      yield* until(setup, (shown) => shown.includes("After") && shown.includes("Done"))
      yield* Effect.promise(() => setup.mockMouse.drag(0, 9, 3, 13))
      yield* Effect.promise(() => setup.renderOnce())
      const text = Option.map(Option.fromNullishOr(setup.renderer.getSelection()), (selection) => selection.getSelectedText())
      expect(text).toEqual(Option.some("owner\ndocs (https://example.com/d)\nunit\nlint"))
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )
})
