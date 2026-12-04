// The links of a reply, with no renderer and no files: which stretches are
// candidates, what a press on each opens once the server has said what it is,
// and the cutting law: for any text in any runs, tokens never overlap, never
// sit over an excluded range (a fence never reaches the hook; Markdown's own
// links and session links are excluded), each piece draws exactly as wide as
// its source, and joining the pieces' sources gives the text back.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Candidate, cut, fileKind, fileLink, MARK, Resolution, scan, spareAfter, targetOf, type Found, type Token } from "./links.ts"

const raws = (text: string) => scan(text).map((found) => `${found.candidate._tag}:${found.candidate.raw}`)

describe("scan", () => {
  test("paths, commits, pull requests; any other URL and plain words are left", () => {
    const text =
      "See docs/plan.md:12, ~/notes/a.pdf and ./b.excalidraw. Commit 4f3c2a1b landed; deadbeef and 1234567 are not asked. " +
      "PR https://github.com/cevr/dotfiles/pull/12, issue cevr/dotfiles#7, page https://example.com/x/y.md and compiler/eval."
    expect(raws(text)).toEqual([
      "Path:docs/plan.md:12",
      "Path:~/notes/a.pdf",
      "Path:./b.excalidraw",
      "Hash:4f3c2a1b",
      "Pull:https://github.com/cevr/dotfiles/pull/12",
      "Pull:cevr/dotfiles#7",
      "Path:compiler/eval",
    ])
  })
  test("a candidate's path drops its line and column", () => {
    const found = scan("open src/a.ts:10:4 now")[0]
    expect(Option.map(Option.fromNullishOr(found), (value) => value.candidate)).toEqual(Option.some(Candidate.cases.Path.make({ raw: "src/a.ts:10:4", path: "src/a.ts" })))
  })
  test("inline code keeps its text: the path between the backticks is the candidate", () => {
    expect(raws("run `mods/prime/links.ts` here")).toEqual(["Path:mods/prime/links.ts"])
  })
  test("an excluded range (a Markdown link, a session link) holds no candidate", () => {
    const text = "a docs/x.md b docs/y.md"
    expect(scan(text, [[2, 11]]).map((found) => found.candidate.raw)).toEqual(["docs/y.md"])
  })
})

describe("targets", () => {
  const dir = "/work/repo"
  const path = (raw: string) => Candidate.cases.Path.make({ raw, path: raw })
  const hash = Candidate.cases.Hash.make({ raw: "4f3c2a1" })
  const file = (abs: string) => Resolution.cases.File.make({ path: abs })
  const commit = (landed: boolean, base: string, parent = true) =>
    Resolution.cases.Commit.make({ sha: "4f3c2a1b".padEnd(40, "0"), checkout: "/work/lane", parent, base, landed })
  const argv = (target: Option.Option<{ readonly argv: ReadonlyArray<string>; readonly cwd: string; readonly kind: string }>) =>
    Option.map(target, (found) => [found.kind, found.cwd, ...found.argv])
  const sha = "4f3c2a1b".padEnd(40, "0")

  test("a document opens, a board draws, a source file and a directory open nothing", () => {
    expect(argv(targetOf(path("a.md"), file("/work/repo/a.md"), dir))).toEqual(Option.some(["document", dir, "open", "/work/repo/a.md"]))
    expect(argv(targetOf(path("b.excalidraw"), file("/work/repo/b.excalidraw"), dir))).toEqual(Option.some(["board", dir, "board", "/work/repo/b.excalidraw"]))
    expect(targetOf(path("c.ts"), file("/work/repo/c.ts"), dir)).toEqual(Option.none())
    expect(targetOf(path("src"), Resolution.cases.Directory.make({}), dir)).toEqual(Option.none())
    expect(targetOf(path("gone.md"), Resolution.cases.Missing.make({}), dir)).toEqual(Option.none())
  })
  test("a landed commit is its own diff, a lane's is against the default branch's merge base, in the checkout that has it", () => {
    expect(argv(targetOf(hash, commit(true, "origin/main"), dir))).toEqual(Option.some(["landed", "/work/lane", "diff", "--range", `${sha}^..${sha}`]))
    expect(argv(targetOf(hash, commit(false, "origin/trunk"), dir))).toEqual(Option.some(["lane", "/work/lane", "diff", "--range", `origin/trunk...${sha}`]))
    expect(argv(targetOf(hash, commit(true, "origin/main", false), dir))).toEqual(Option.some(["landed", "/work/lane", "diff", sha]))
    expect(argv(targetOf(hash, commit(false, ""), dir))).toEqual(Option.some(["landed", "/work/lane", "diff", "--range", `${sha}^..${sha}`]))
  })
  test("a pull request opens as typed", () => {
    const pull = Candidate.cases.Pull.make({ raw: "cevr/dotfiles#7" })
    expect(argv(targetOf(pull, Resolution.cases.Missing.make({}), dir))).toEqual(Option.some(["pull", dir, "pr", "cevr/dotfiles#7"]))
  })
  test("kinds and links", () => {
    expect(fileKind("x.PDF")).toEqual(Option.some("document"))
    expect(fileKind("x.ts")).toEqual(Option.none())
    expect(fileLink("box", file("/a b/c.md"))).toEqual(Option.some("file://box/a%20b/c.md"))
    expect(fileLink("box", Resolution.cases.Missing.make({}))).toEqual(Option.none())
  })
})

/** A random source from a seed (mulberry32). */
const drawFrom = (seed: number) => {
  const state = { value: seed >>> 0 }
  return (n: number) => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const t = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const u = t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))
    return Math.floor((((u ^ (u >>> 14)) >>> 0) / 4294967296) * n)
  }
}

const WORDS = ["docs/a.md", "~/x.pdf", "4f3c2a1", "deadbeef", "o/r#12", "https://github.com/o/r/pull/3", "https://e.com/a", "src/", " ", "  ", "`", "`b.png`", ".", ",", "word", "a/b/c.ts:3", "\n", "x"]

/** Splits `text` into runs at random cuts. */
const runsOf = (text: string, draw: (n: number) => number) => {
  const cuts = Array.from({ length: draw(5) }, () => draw(text.length + 1)).toSorted((a, b) => a - b)
  const ends = [...cuts, text.length]
  return ends.map((end, index) => text.slice([0, ...ends][index] ?? 0, end))
}

test("law: for any text, tokens never overlap or meet an excluded range, each piece is as wide as its source, and the pieces give the text back", () => {
  Array.from({ length: 400 }, (_, seed) => {
    const draw = drawFrom(seed)
    const text = Array.from({ length: draw(14) }, () => WORDS[draw(WORDS.length)]).join("")
    const excluded: ReadonlyArray<readonly [number, number]> = Array.from({ length: draw(2) }, () => [draw(text.length + 1), text.length] as const)
    const found: ReadonlyArray<Found> = scan(text, excluded)
    found.forEach((one, index) => {
      expect(one.start).toBeLessThan(one.end)
      expect(text.slice(one.start, one.end)).toBe(one.candidate.raw)
      excluded.forEach(([from, to]) => expect(one.end <= from || one.start >= to).toBe(true))
      if (index > 0) expect(found[index - 1]?.end ?? 0).toBeLessThanOrEqual(one.start)
    })
    const tokens: ReadonlyArray<Token> = found.flatMap((one) => Array.from({ length: Math.min(1, draw(3)) }, () => one)).map((one, index) => ({ start: one.start, end: one.end, index, mark: spareAfter(text, one.end) }))
    const runs = runsOf(text, draw)
    const pieces = cut(runs, tokens)
    expect(pieces.map((run) => run.map((piece) => piece.source).join(""))).toEqual(runs)
    pieces.flat().forEach((piece) => {
      expect(Bun.stringWidth(piece.text)).toBe(Bun.stringWidth(piece.source))
      if (piece.mark) expect(piece.text).toBe(MARK)
    })
    tokens.forEach((token) => {
      const drawn = pieces.flat().filter((piece) => piece.token === token.index).map((piece) => piece.source).join("")
      expect(drawn).toBe(text.slice(token.start, token.end))
    })
  })
})
