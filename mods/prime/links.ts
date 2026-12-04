// Links in an assistant reply: the paths, commits and pull requests a reply
// names that Leaf can open, found in its drawn text and drawn by the TUI
// (tui/links.tsx) as tokens exactly as wide as their source, so nothing
// reflows. Plain TypeScript, no renderer and no files: what a candidate is
// (a file, a directory, a commit, nothing) is asked of the server half
// (opencode/link-resolver.ts) through the RPC `LINKS`, and the answers come
// back here to say what a press opens.
//
//   docs/plan.md      → leaf open /abs/docs/plan.md
//   board.excalidraw  → leaf board /abs/board.excalidraw
//   4f3c2a1 (landed)  → leaf diff --range <sha>^..<sha>          (in its checkout)
//   9e8d7c6 (lane)    → leaf diff --range origin/main...<sha>    (in the lane that has it)
//   owner/repo#12, https://github.com/o/r/pull/12 → leaf pr <as typed>
//
// Any other URL is the terminal's to open; a directory and a missing path
// draw as typed; another existing file (source code) carries only its
// hyperlink, since Leaf opens documents, not source.
import { Array as Arr, Option, Schema } from "effect"

/** What a stretch of text may name, before the server says whether it is real. */
export const Candidate = Schema.Union([
  Schema.TaggedStruct("Path", { raw: Schema.String, path: Schema.String }),
  Schema.TaggedStruct("Hash", { raw: Schema.String }),
  Schema.TaggedStruct("Pull", { raw: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type Candidate = typeof Candidate.Type

/** What the server found a candidate to be. `base` is the default branch's ref (`origin/main`), empty when the repository names none. */
export const Resolution = Schema.Union([
  Schema.TaggedStruct("Missing", {}),
  Schema.TaggedStruct("Directory", {}),
  Schema.TaggedStruct("File", { path: Schema.String }),
  Schema.TaggedStruct("Commit", { sha: Schema.String, checkout: Schema.String, parent: Schema.Boolean, base: Schema.String, landed: Schema.Boolean }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type Resolution = typeof Resolution.Type

/** The RPC the server half answers: each candidate's resolution, in order, from the session's directory. */
export const LINKS = {
  id: "dotfiles-opencode.prime.links",
  methods: {
    resolve: {
      input: {
        type: "object",
        properties: { directory: { type: "string" }, candidates: { type: "array" } },
        required: ["directory", "candidates"],
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const

export const ResolveInput = Schema.Struct({ directory: Schema.String, candidates: Schema.Array(Candidate) })
export type ResolveInput = typeof ResolveInput.Type
/** The answer: each candidate's resolution, and the name of the host they are on, for a file's `file://` hyperlink. */
export const ResolveOutput = Schema.Struct({ resolutions: Schema.Array(Resolution), host: Schema.String })
export type ResolveOutput = typeof ResolveOutput.Type

/** A candidate where it sits in the text: `[start, end)`. */
export interface Found {
  readonly start: number
  readonly end: number
  readonly candidate: Candidate
}

/** What a press on a token opens: Leaf's arguments after `leaf`, the folder it runs in, and what the token is. */
export interface Target {
  readonly kind: "document" | "board" | "landed" | "lane" | "pull"
  readonly raw: string
  readonly argv: ReadonlyArray<string>
  readonly cwd: string
  /** The session's folder the candidate was resolved from, where a press asks about it again. */
  readonly from: string
  /** The candidate a press asks about again, so a target gone since it was drawn opens nothing. */
  readonly candidate: Candidate
  /** One line for the open-link list. */
  readonly label: string
}

/** Leaf's document kinds (`leaf open`), by extension: PDF, EPUB, Markdown, HTML, office files and pictures. */
export const DOCUMENTS: ReadonlyArray<string> = [
  "pdf", "epub", "md", "markdown", "html", "htm",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "key", "pages", "numbers",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "svg",
]

const URL_RE = /https?:\/\/[^\s<>()`'"]+/g
const PULL_URL = /^https?:\/\/[^/]+\/[\w.-]+\/[\w.-]+\/(?:pull|issues|-\/merge_requests|-\/issues)\/\d+(?:[/?#][^\s]*)?$/
const SHORT_PULL = /(?<![\w./#@:-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?![\w#])/g
const PATH_RE = /(?<![\w./~:@#$%=+-])(?:~\/|\/|\.\.?\/)?[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*(?::\d+(?::\d+)?)?/g
const HASH_RE = /(?<![\w./#:@-])[0-9a-f]{7,40}(?![\w.@/-])/g

/** Trailing punctuation a sentence puts after a link, not part of it. */
const trimEnd = (text: string) => text.replace(/[.,;:!?)\]'"]+$/, "")

/** Where `[start, end)` meets any of `taken`. */
const meets = (start: number, end: number, taken: ReadonlyArray<readonly [number, number]>) => taken.some(([from, to]) => from < end && start < to)

const matches = (text: string, re: RegExp) => Array.from(text.matchAll(re), (match) => ({ start: match.index, text: match[0] }))

/** A path as typed, its `:line` or `:line:col` dropped: none when it names no file-like thing (a slash or an extension). */
export function pathOf(raw: string): Option.Option<string> {
  const path = raw.replace(/(?::\d+){1,2}$/, "")
  const named = path.includes("/") || /\.[A-Za-z][A-Za-z0-9]*$/.test(path)
  return Option.liftPredicate(path, (value) => named && !/^[\d.]+$/.test(value) && value !== "/" && !value.includes("//"))
}

/**
 * Every candidate in `text`, in order, none overlapping and none over `excluded` (code fences never reach here;
 * links Markdown already made and session links are excluded by the caller): URLs first (a pull request's is a
 * candidate, any other is left to the terminal), then `owner/repo#N`, paths, and commit hashes (7 to 40 lowercase
 * hex with a digit and a letter, so neither a word nor a number is asked about).
 */
export function scan(text: string, excluded: ReadonlyArray<readonly [number, number]> = []): ReadonlyArray<Found> {
  const taken: Array<readonly [number, number]> = [...excluded]
  const found: Array<Found> = []
  const take = (start: number, raw: string, candidate: Option.Option<Candidate>) => {
    const end = start + raw.length
    if (raw === "" || meets(start, end, taken)) return
    taken.push([start, end])
    Option.map(candidate, (value) => found.push({ start, end, candidate: value }))
  }
  matches(text, URL_RE).forEach(({ start, text: url }) => {
    const raw = trimEnd(url)
    take(start, raw, Option.liftPredicate(Candidate.cases.Pull.make({ raw }), () => PULL_URL.test(raw)))
  })
  matches(text, SHORT_PULL).forEach(({ start, text: raw }) => take(start, raw, Option.some(Candidate.cases.Pull.make({ raw }))))
  matches(text, PATH_RE).forEach(({ start, text: typed }) => {
    const raw = trimEnd(typed).replace(/\.+$/, "")
    Option.map(pathOf(raw), (path) => take(start, raw, Option.some(Candidate.cases.Path.make({ raw, path }))))
  })
  matches(text, HASH_RE).forEach(({ start, text: raw }) => {
    if (/\d/.test(raw) && /[a-f]/.test(raw)) take(start, raw, Option.some(Candidate.cases.Hash.make({ raw })))
  })
  return found.toSorted((a, b) => a.start - b.start)
}

/** A candidate's cache key: its tag and text. */
export const keyOf = (candidate: Candidate) => `${candidate._tag}:${candidate.raw}`

const extensionOf = (path: string) => Option.map(Option.fromNullishOr(/\.([A-Za-z0-9]+)$/.exec(path)), (match) => match[1].toLowerCase())

/** The kind of Leaf screen a file opens in: a document, a board, or none (source and other files). */
export function fileKind(path: string): Option.Option<"document" | "board"> {
  return Option.flatMap(extensionOf(path), (extension) => {
    if (extension === "excalidraw") return Option.some("board" as const)
    return Option.liftPredicate("document" as const, () => DOCUMENTS.includes(extension))
  })
}

const short = (sha: string) => sha.slice(0, 12)

/** `yes` when `test` holds, else `no`. */
function choose<A>(test: boolean, yes: A, no: A): A {
  if (test) return yes
  return no
}

/** What a press on a commit opens: its own diff once it is on the default branch (or none is named), else its diff against that branch's merge base. */
function commitTarget(candidate: Candidate, commit: Extract<Resolution, { _tag: "Commit" }>, from: string): Target {
  const own = commit.landed || commit.base === ""
  const argv = choose(own, ownDiff(commit), ["diff", "--range", `${commit.base}...${commit.sha}`])
  const where = choose(commit.base === "", "no default branch", choose(own, `on ${commit.base}`, `not on ${commit.base}: against its merge base`))
  return { kind: choose<Target["kind"]>(own, "landed", "lane"), raw: candidate.raw, argv, cwd: commit.checkout, from, candidate, label: `${short(commit.sha)} · ${where} · ${commit.checkout}` }
}

const ownDiff = (commit: { readonly sha: string; readonly parent: boolean }): ReadonlyArray<string> =>
  choose<ReadonlyArray<string>>(commit.parent, ["diff", "--range", `${commit.sha}^..${commit.sha}`], ["diff", commit.sha])

/** What a press on `candidate` opens, from what the server found it to be; none for a directory, a missing path, a non-document file. */
export function targetOf(candidate: Candidate, resolution: Resolution, directory: string): Option.Option<Target> {
  if (candidate._tag === "Pull") return Option.some({ kind: "pull", raw: candidate.raw, argv: ["pr", candidate.raw], cwd: directory, from: directory, candidate, label: `${candidate.raw} · pull request or issue` })
  if (resolution._tag === "Commit") return Option.some(commitTarget(candidate, resolution, directory))
  if (resolution._tag !== "File") return Option.none()
  return Option.map(fileKind(resolution.path), (kind) => ({
    kind,
    raw: candidate.raw,
    argv: [choose(kind === "board", "board", "open"), resolution.path],
    cwd: directory,
    from: directory,
    candidate,
    label: `${resolution.path} · ${kind}`,
  }))
}

/** The hyperlink (OSC 8) a resolved file carries, so the terminal's own press opens the file the reply meant: `file://<host><absolute path>`. */
export const fileLink = (host: string, resolution: Resolution): Option.Option<string> =>
  Option.map(Option.liftPredicate(resolution, Resolution.guards.File), (file) => `file://${host}${encodeURI(file.path)}`)

/** A token's mark, one cell, no Nerd Font: drawn in a spare cell after the token. */
export const MARK = "❧"

/** Whether the cell after `end` is spare: a closing backtick, or a space with a space or nothing after it, so the mark glues to no word. */
export const spareAfter = (text: string, end: number) => text[end] === "`" || (text[end] === " " && (end + 1 === text.length || text[end + 1] === " "))

/** A token over drawn text: `[start, end)`, its target index, and whether its mark takes the cell at `end`. */
export interface Token {
  readonly start: number
  readonly end: number
  readonly index: number
  readonly mark: boolean
}

/** A piece of a run as drawn: its text, the source it stands for (as wide), and the token it belongs to (-1: none). */
export interface Piece {
  readonly text: string
  readonly source: string
  readonly token: number
  readonly mark: boolean
}

/**
 * The runs (one string each) cut where tokens begin and end: each piece keeps its source's characters, but a mark
 * piece, which draws `MARK` over its one spare source cell. Joining every piece's source gives the runs back.
 */
export function cut(runs: ReadonlyArray<string>, tokens: ReadonlyArray<Token>): ReadonlyArray<ReadonlyArray<Piece>> {
  const bounds = tokens.flatMap((token) => [token.start, token.end, ...Arr.filter([token.end + 1], () => token.mark)])
  const pieceAt = (from: number, source: string): Piece =>
    Option.match(Option.fromNullishOr(tokens.find((token) => token.mark && token.end === from)), {
      onSome: () => ({ text: MARK, source, token: -1, mark: true }),
      onNone: () => ({
        text: source,
        source,
        token: Option.getOrElse(Option.map(Option.fromNullishOr(tokens.find((token) => token.start <= from && from < token.end)), (token) => token.index), () => -1),
        mark: false,
      }),
    })
  return Arr.map(runs, (run, index) => {
    const start = runs.slice(0, index).join("").length
    const end = start + run.length
    const cuts = Arr.dedupe([start, ...bounds.filter((at) => at > start && at < end), end].toSorted((a, b) => a - b))
    return Arr.zip(cuts.slice(0, -1), cuts.slice(1)).flatMap(([from, to]) => Arr.filter([pieceAt(from, run.slice(from - start, to - start))], (piece) => piece.source !== ""))
  })
}

/** The TUI option `links`: on unless set to `false`, which draws every reply's paths and hashes as typed. */
export const linksOn = (options: { readonly links?: boolean | string | number }) => options.links !== false

/** The open-link command's id and key: the leader then `o`, free among the host's leader keys. */
export const OPEN_COMMAND = "prime.link.open"
export const OPEN_KEY = "<leader>o"

/** A span's target as the TUI writes it on a token: a prefix the host's session links never use, then the target. */
export const TARGET_PREFIX = "prime-leaf:"
