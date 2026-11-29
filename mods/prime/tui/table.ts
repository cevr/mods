// A reply's table on a narrow pane: the host's Markdown (an opentui
// MarkdownRenderable) draws a table as a grid that squeezes its columns when
// it does not fit. Here a table whose grid does not fit is drawn as a list
// instead, as Claude Code does: one entry per row, each cell on its own line
// after its column's header, a blank line between rows. A table that fits
// keeps the grid. No fork change: Markdown's public `renderBlock` wraps each
// top-level table's own renderable (which Markdown still fills, cells already
// styled and through the inline hook, our pills included) in a box that holds
// the list beside it and shows one of the two.
//
// The fit rule: the grid's natural width (each column as wide as its widest
// cell, plus the cell padding, plus the vertical borders) against the width
// the box is laid out at. The box decides when its width changes (in the
// layout round, so the frame that shows the new width shows the form that
// suits it) and when Markdown fills the table anew (before the next layout).
import {
  BoxRenderable,
  StyledText,
  TextRenderable,
  type MarkdownOptions,
  type MarkdownRenderable,
  type Renderable,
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

/** A cell's chunks' widest line, in terminal cells. */
function cellWidth(cell: TextTableCellContent): number {
  const text = pieces(cell)
    .map((piece) => piece.text)
    .join("")
  return Math.max(0, ...text.split("\n").map((line) => Bun.stringWidth(line)))
}

/** The shape of a grid: its padding and borders, as the table renderable holds them. */
export interface Grid {
  readonly paddingX: number
  readonly borders: boolean
  readonly outerBorder: boolean
  readonly columnGap: number
}

/** The grid's natural width: every column as wide as its widest cell, with its padding, and the borders between. */
export function naturalWidth(content: TextTableContent, grid: Grid): number {
  const columns = Math.max(0, ...content.map((row) => row.length))
  if (columns === 0) return 0
  let width = 0
  for (let column = 0; column < columns; column++) {
    width += Math.max(0, ...content.map((row) => cellWidth(row[column]))) + 2 * grid.paddingX
  }
  if (!grid.borders) return width + grid.columnGap * (columns - 1)
  // A border between each two columns, and one each side with the outer border.
  return width + columns - 1 + 2 * Number(grid.outerBorder)
}

/** Whether the table draws as a list at `width`: it has a body row and its grid does not fit. */
export function narrow(content: TextTableContent, grid: Grid, width: number): boolean {
  return content.length > 1 && width > 0 && naturalWidth(content, grid) > width
}

const chunk = (text: string, like?: TextChunk): TextChunk => ({ __isChunk: true, text, fg: like?.fg, bg: like?.bg, attributes: like?.attributes })

/** The text of a cell, nothing for a blank one (Markdown fills a missing cell with one space). */
const blank = (cell: ReadonlyArray<TextChunk>) => cell.every((piece) => piece.text.trim() === "")

/**
 * The list a table draws as: for each body row, one line per column, the header's chunks (in the heading's style)
 * then `: ` then the cell's chunks as styled in the grid; a blank line between rows.
 */
export function listChunks(content: TextTableContent): ReadonlyArray<TextChunk> {
  const [header = [], ...body] = content
  const out: Array<TextChunk> = []
  body.forEach((row, index) => {
    if (index > 0) out.push(chunk("\n\n"))
    const columns = Math.max(header.length, row.length)
    for (let column = 0; column < columns; column++) {
      if (column > 0) out.push(chunk("\n"))
      const label = pieces(header[column])
      if (!blank(label)) out.push(...label, chunk(":", label.at(-1)), chunk(" "))
      const cell = pieces(row[column])
      if (!blank(cell)) out.push(...cell)
    }
  })
  return out
}

/** A table's grid and its list, one of them shown: the list when the grid does not fit the box's width. */
class FitTable extends BoxRenderable {
  private readonly table: TextTableRenderable
  private readonly list: TextRenderable
  private drawn: Option.Option<TextTableContent> = Option.none()

  constructor(table: TextTableRenderable) {
    super(table.ctx, { id: `${table.id}-fit`, width: "100%", flexShrink: 0, flexDirection: "column" })
    this.table = table
    this.list = new TextRenderable(table.ctx, { id: `${table.id}-list`, width: "100%", flexShrink: 0, wrapMode: "word", visible: false })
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
    const isNarrow = narrow(content, this.grid(), width)
    if (isNarrow && !Option.contains(this.drawn, content)) {
      this.list.fg = this.table.fg
      this.list.content = new StyledText([...listChunks(content)])
      this.drawn = Option.some(content)
    }
    // A hidden renderable still takes part in a selection: the one hidden is made unselectable too.
    for (const [part, shown] of [
      [this.list, isNarrow],
      [this.table, !isNarrow],
    ] as const) {
      if (part.visible !== shown) part.visible = shown
      if (part.selectable !== shown) part.selectable = shown
    }
  }
}

/** The fitting box of each table Markdown made, so a redraw of the same table keeps its box. */
const boxes = new WeakMap<TextTableRenderable, FitTable>()

/** A block renderer that fits each top-level table, and leaves every other block to `prior` (the host's). */
export function fitRenderer(prior: Option.Option<RenderBlock>): RenderBlock {
  return (block, context) => {
    if (block.kind !== "table") return Option.getOrUndefined(Option.map(prior, (render) => render(block, context)))
    const table = context.defaultRender()
    if (!table || !isTable(table)) return table
    const known = boxes.get(table)
    if (known && !known.isDestroyed) return known
    const box = new FitTable(table)
    boxes.set(table, box)
    return box
  }
}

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
    Reflect.set(inherited, "renderBlock", fitRenderer(Option.fromUndefinedOr(value)), markdown)
  }
  install(host)
  // The same renderer set again keeps the blocks, as Markdown's own setter does.
  const again = (value: MarkdownOptions["renderBlock"]) => {
    if (value !== host) install(value)
  }
  Object.defineProperty(markdown, "renderBlock", { configurable: true, get: () => host, set: again })
}
