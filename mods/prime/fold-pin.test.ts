import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { foldLine, pinnedFold, type OpenFold } from "./fold-pin.ts"

const fold = (id: string, header: number, last: number): OpenFold => ({ id, header, last, words: `${id} words`, narrow: id, toggle: () => {} })
const chosen = (folds: Option.Option<ReadonlyArray<OpenFold>>, covered: number) => Option.getOrUndefined(Option.map(pinnedFold(folds, covered), (each) => each.id))
const listed = (folds: ReadonlyArray<OpenFold>, covered: number) => chosen(Option.some(folds), covered)

describe("pinnedFold", () => {
  test("a host without the folds field pins nothing", () => {
    expect(chosen(Option.none(), 0)).toBeUndefined()
    expect(chosen(Option.none(), 1)).toBeUndefined()
    expect(listed([], 1)).toBeUndefined()
  })
  test("a header above the viewport with rows in view is pinned; one in view is not", () => {
    expect(listed([fold("a", -3, 10)], 0)).toBe("a")
    expect(listed([fold("a", 0, 10)], 0)).toBeUndefined()
    expect(listed([fold("a", 4, 10)], 0)).toBeUndefined()
  })
  test("under a pinned prompt, a header the prompt covers counts as out of sight; the row under it does not", () => {
    expect(listed([fold("a", 0, 10)], 1)).toBe("a")
    expect(listed([fold("a", 1, 10)], 1)).toBeUndefined()
    expect(listed([fold("a", -1, 1)], 2)).toBeUndefined()
  })
  test("nested open folds pin the innermost whose header is out of sight", () => {
    expect(listed([fold("outer", -9, 20), fold("inner", -2, 6)], 0)).toBe("inner")
    expect(listed([fold("outer", -9, 20), fold("inner", 3, 6)], 0)).toBe("outer")
  })
})

describe("foldLine", () => {
  test("the words while they fit, the narrow form when they do not", () => {
    expect(foldLine(fold("a", -1, 2), 40)).toBe("− a words")
    expect(foldLine(fold("a", -1, 2), 6)).toBe("− a")
  })
})
