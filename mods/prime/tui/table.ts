// A reply's table on a narrow pane: the host's Markdown (an opentui
// MarkdownRenderable) draws a table as a grid that squeezes its columns when
// it does not fit. Here a table whose grid does not fit is drawn as a list
// instead: one entry per row, each column's header a heading line (in the
// heading style the grid's header row has) with the cell's value wrapped on
// the lines below it, and a rule between rows drawn as Markdown draws a
// thematic break (`---`: a top border, the conceal colour). A table that fits
// keeps the grid. No fork change: Markdown's public `renderBlock` wraps each
// top-level table's own renderable (which Markdown still fills, cells already
// styled and through the inline hook, our pills included) in a box that holds
// the list beside it and shows one of the two.
//
// The fit rule: the grid's workable width (each column as wide as it needs to
// read with its cells word-wrapped: its widest cell if that is narrower, else
// its longest word held between 10 and 20 cells; plus the cell padding and the
// vertical borders) against the width the box is laid out at. A long sentence
// in a cell never makes a list: the grid (opentui's, word wrap on) wraps it. The box decides when its width changes (in the
// layout round, so the frame that shows the new width shows the form that
// suits it) and when Markdown fills the table anew (before the next layout).
import {
  BoxRenderable,
  StyledText,
  TextRenderable,
  type ColorInput,
  type MarkdownOptions,
  type MarkdownRenderable,
  type Renderable,
  type RenderNodeContext,
  type TextChunk,
  type TextTableCellContent,
  type TextTableContent,
  type TextTableRenderable,
} from "@opentui/core"
import { Option } from "effect"

type RenderBlock = NonNullable<MarkdownOptions["renderBlock"]>

/** Whether a renderable is opentui's table, by its shape, so a second copy of opentui's classes still matches. */
function isTable(renderable: Renderable): renderable is TextTableRenderable {
  return "columnAlignments" in renderable && "cellPaddingX" in renderable && "showBorders" in renderable
}

/** A cell's chunks, none for an empty cell. */
const pieces = (cell: TextTableCellContent): ReadonlyArray<TextChunk> => Option.getOrElse(Option.fromNullishOr(cell), () => [])

/** A cell's text. */
const textOf = (cell: TextTableCellContent) =>
  pieces(cell)
    .map((piece) => piece.text)
    .join("")

/** The widest of `parts`, in terminal cells. */
const widest = (parts: ReadonlyArray<string>) => Math.max(0, ...parts.map((part) => Bun.stringWidth(part)))

/** A cell's widest line, in terminal cells. */
const cellWidth = (cell: TextTableCellContent) => widest(textOf(cell).split("\n"))

/** A cell's longest word: what the grid's word wrap cannot break without breaking the word. */
const wordWidth = (cell: TextTableCellContent) => widest(textOf(cell).split(/\s+/))

/** The narrowest a wrapping column still reads at, in terminal cells: a column of short words is given this much. */
export const COLUMN_FLOOR = 10
/** The most a column's longest word asks for: a longer word (a URL, a path) breaks inside, as it would in a list. */
export const COLUMN_CAP = 20

/** The shape of a grid: its padding and borders, as the table renderable holds them. */
export interface Grid {
  readonly paddingX: number
  readonly borders: boolean
  readonly outerBorder: boolean
  readonly columnGap: number
}

const sameGrid = (a: Grid, b: Grid) => a.paddingX === b.paddingX && a.borders === b.borders && a.outerBorder === b.outerBorder && a.columnGap === b.columnGap

/**
 * The narrowest the grid reads at with its cells wrapping: each column as wide as it needs (its widest cell when that
 * is narrower than its workable width, else its longest word held between `COLUMN_FLOOR` and `COLUMN_CAP`), with its
 * padding, and the borders between.
 */
export function workableWidth(content: TextTableContent, grid: Grid): number {
  const columns = Math.max(0, ...content.map((row) => row.length))
  if (columns === 0) return 0
  let width = 0
  for (let column = 0; column < columns; column++) {
    const cells = content.map((row) => row[column])
    const natural = Math.max(0, ...cells.map(cellWidth))
    const word = Math.min(COLUMN_CAP, Math.max(COLUMN_FLOOR, ...cells.map(wordWidth)))
    width += Math.min(natural, word) + 2 * grid.paddingX
  }
  if (!grid.borders) return width + grid.columnGap * (columns - 1)
  // A border between each two columns, and one each side with the outer border.
  return width + columns - 1 + 2 * Number(grid.outerBorder)
}

/**
 * Whether the table draws as a list at `width`: it has a body row and even its workable grid does not fit, so the
 * list is for a narrow (phone) pane; a wider pane keeps the grid, whose word wrap fits a long cell into it.
 */
export function narrow(content: TextTableContent, grid: Grid, width: number): boolean {
  return content.length > 1 && width > 0 && workableWidth(content, grid) > width
}

const chunk = (text: string, like?: TextChunk): TextChunk => ({ __isChunk: true, text, fg: like?.fg, bg: like?.bg, attributes: like?.attributes })

/** The text of a cell, nothing for a blank one (Markdown fills a missing cell with one space). */
const blank = (cell: ReadonlyArray<TextChunk>) => cell.every((piece) => piece.text.trim() === "")

/**
 * The entries a table's list draws, one per body row: for each column, its header's chunks (the grid's header row,
 * in the heading's style) on a line of their own, then the cell's chunks as the grid styles them on the line below.
 * A blank header draws no heading line; a blank cell draws no value line.
 */
export function listEntries(content: TextTableContent): ReadonlyArray<ReadonlyArray<TextChunk>> {
  const [header = [], ...body] = content
  return body.map((row) => {
    const lines: Array<ReadonlyArray<TextChunk>> = []
    for (let column = 0; column < Math.max(header.length, row.length); column++) {
      for (const line of [pieces(header[column]), pieces(row[column])]) if (!blank(line)) lines.push(line)
    }
    // A line break before every line but the first.
    return lines.flatMap((line, index) => [chunk("\n"), ...line].slice(Number(index === 0)))
  })
}

/** A table's grid and its list, one of them shown: the list when the grid does not fit the box's width. */
class FitTable extends BoxRenderable {
  private readonly table: TextTableRenderable
  private readonly list: BoxRenderable
  /** Each entry's text, and the rule above each entry but the first. */
  private readonly entries: Array<TextRenderable> = []
  private readonly rules: Array<BoxRenderable> = []
  private drawn: Option.Option<TextTableContent> = Option.none()
  /** What the last fit measured, and what it found. */
  private measured: Option.Option<{ readonly content: TextTableContent; readonly grid: Grid; readonly width: number; readonly narrow: boolean }> = Option.none()
  /** The colour of a rule: Markdown's thematic break's, read when Markdown shows the table. */
  ruleColor: ColorInput

  constructor(table: TextTableRenderable, ruleColor: ColorInput) {
    super(table.ctx, { id: `${table.id}-fit`, width: "100%", flexShrink: 0, flexDirection: "column" })
    this.table = table
    this.ruleColor = ruleColor
    this.list = new BoxRenderable(table.ctx, { id: `${table.id}-list`, width: "100%", flexShrink: 0, flexDirection: "column", visible: false })
    this.add(table)
    this.add(this.list)
    // Markdown fills the table outside the frame; the next frame's lifecycle pass, before its layout, reads it.
    this.onLifecyclePass = () => this.fit(this.width)
    // A new width: decided in the layout round that brought it, so no frame shows the other form at it.
    this.onSizeChange = () => this.fit(this.width)
  }

  private grid(): Grid {
    return {
      paddingX: this.table.cellPaddingX,
      borders: this.table.showBorders,
      outerBorder: this.table.outerBorder,
      columnGap: this.table.columnGap,
    }
  }

  private fit(width: number): void {
    const content = this.table.content
    const grid = this.grid()
    // Asked each frame, and measured only when the table was filled anew or its room changed.
    const isNarrow = Option.getOrElse(
      Option.map(Option.filter(this.measured, (last) => last.content === content && last.width === width && sameGrid(last.grid, grid)), (last) => last.narrow),
      () => narrow(content, grid, width),
    )
    this.measured = Option.some({ content, grid, width, narrow: isNarrow })
    if (isNarrow && !Option.contains(this.drawn, content)) {
      this.draw(listEntries(content))
      this.drawn = Option.some(content)
    }
    if (this.list.visible !== isNarrow) this.list.visible = isNarrow
    if (this.table.visible === isNarrow) this.table.visible = !isNarrow
    // A hidden renderable still takes part in a selection: the hidden form is made unselectable too.
    for (const [part, shown] of [...this.entries.map((entry) => [entry, isNarrow] as const), [this.table, !isNarrow] as const]) {
      if (part.selectable !== shown) part.selectable = shown
    }
  }

  /** The list's entries and the rules between them, the renderables of the last draw kept and rewritten. */
  private draw(entries: ReadonlyArray<ReadonlyArray<TextChunk>>): void {
    while (this.entries.length > entries.length) this.entries.pop()?.destroyRecursively()
    while (this.rules.length > Math.max(0, entries.length - 1)) this.rules.pop()?.destroyRecursively()
    entries.forEach((chunks, index) => {
      if (index > 0 && this.rules.length < index) {
        const rule = new BoxRenderable(this.ctx, { id: `${this.id}-rule-${index}`, width: "100%", height: 1, border: ["top"], flexShrink: 0 })
        this.rules.push(rule)
        this.list.add(rule)
      }
      if (this.entries.length <= index) {
        const entry = new TextRenderable(this.ctx, { id: `${this.id}-entry-${index}`, width: "100%", flexShrink: 0, wrapMode: "word" })
        this.entries.push(entry)
        this.list.add(entry)
      }
      Option.map(Option.fromUndefinedOr(this.entries[index]), (entry) => {
        entry.fg = this.table.fg
        entry.content = new StyledText([...chunks])
      })
    })
    for (const rule of this.rules) rule.borderColor = this.ruleColor
  }
}

/** The fitting box of each table Markdown made, so a redraw of the same table keeps its box. */
const boxes = new WeakMap<TextTableRenderable, FitTable>()

/** A block renderer that fits each top-level table, and leaves every other block to `prior` (the host's). */
export function fitRenderer(prior: Option.Option<RenderBlock>, ruleColor: (context: RenderNodeContext) => ColorInput): RenderBlock {
  return (block, context) => {
    if (block.kind !== "table") return Option.getOrUndefined(Option.map(prior, (render) => render(block, context)))
    const table = context.defaultRender()
    if (!table || !isTable(table)) return table
    const known = boxes.get(table)
    if (known && !known.isDestroyed) {
      // Markdown shows the table again after a restyle, and fills it after: the next draw takes the new colour.
      known.ruleColor = ruleColor(context)
      return known
    }
    const box = new FitTable(table, ruleColor(context))
    boxes.set(table, box)
    return box
  }
}

/** The colour Markdown draws a thematic break in: its conceal style's, else its text's, else grey. */
const breakColor =
  (markdown: MarkdownRenderable) =>
  (context: RenderNodeContext): ColorInput =>
    Option.fromNullishOr(context.syntaxStyle.getStyle("conceal")).pipe(
      Option.flatMap((style) => Option.fromNullishOr(style.fg)),
      Option.orElse(() => Option.fromNullishOr(markdown.fg)),
      Option.getOrElse((): ColorInput => "#888888"),
    )

/**
 * Fits the tables of one Markdown renderable. Its block renderer becomes ours over the host's; a renderer the host
 * sets later (a plugin registers a code block's language) is wrapped the same way, so the fit is never dropped.
 */
export function fitTables(markdown: MarkdownRenderable): void {
  // The class's own accessor, reached past the instance's one set below.
  const inherited = Object.getPrototypeOf(markdown)
  // Reads give back what the host set, as they did before.
  let host = markdown.renderBlock
  const install = (value: MarkdownOptions["renderBlock"]) => {
    host = value
    Reflect.set(inherited, "renderBlock", fitRenderer(Option.fromUndefinedOr(value), breakColor(markdown)), markdown)
  }
  install(host)
  // The same renderer set again keeps the blocks, as Markdown's own setter does.
  const again = (value: MarkdownOptions["renderBlock"]) => {
    if (value !== host) install(value)
  }
  Object.defineProperty(markdown, "renderBlock", { configurable: true, get: () => host, set: again })
}
