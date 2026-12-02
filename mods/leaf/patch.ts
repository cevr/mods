// A patch Leaf can show: git's unified diff, as `git diff` or `git format-patch`
// writes it. Parsed, not guessed from a file's extension: an optional preamble
// (a mail header and message) only before the first file; each file a header
// (`diff --git a/… b/…` and its extended lines, or a bare `--- `/`+++ ` pair),
// then hunks whose counts match their lines exactly; an optional `-- ` mail
// signature only at the end. A combined diff (`diff --cc`), a binary patch body,
// a hunk that runs short or long, text between files, or no file at all is
// refused: the review would show something other than what was submitted.
import { Match, Option, Result, Schema } from "effect"

/** What a supported patch holds, or why it is not one. */
export const Parsed = Schema.TaggedUnion({
  Patch: { files: Schema.Int, hunks: Schema.Int },
  NotPatch: { reason: Schema.String },
})
export type Parsed = typeof Parsed.Type

const GIT_HEADER = /^diff --git \S.*$/
const COMBINED = /^diff --(?:cc|combined) /
const EXTENDED = [
  /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/,
  /^(?:old|new) mode [0-7]{6}$/,
  /^(?:deleted|new) file mode [0-7]{6}$/,
  /^(?:similarity|dissimilarity) index \d{1,3}%$/,
  /^(?:rename|copy) (?:from|to) .+$/,
  /^Binary files .+ and .+ differ$/,
]
const OLD = /^--- \S.*$/
const NEW = /^\+\+\+ \S.*$/
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/
const NO_NEWLINE = "\\ No newline at end of file"
const SIGNATURE = "-- "

/** A step's end: the index of the next line to read, or why the text is no patch. */
type Step = Result.Result<number, string>

const fail = (reason: string, at: number): Step => Result.fail(`line ${at + 1}: ${reason}`)

/** One line, `""` past the end. */
const lineAt = (lines: ReadonlyArray<string>, at: number) => Option.getOrElse(Option.fromUndefinedOr(lines[at]), () => "")

const countOf = (raw: Option.Option<string>) => Number(Option.getOrElse(raw, () => "1"))

/** How one body line counts against a hunk's old and new lengths; none for a line no hunk holds. */
const weightOf = (body: string): Option.Option<readonly [number, number]> =>
  Match.value(body.charAt(0)).pipe(
    Match.when(" ", () => Option.some([1, 1] as const)),
    Match.when("", () => Option.some([1, 1] as const)),
    Match.when("-", () => Option.some([1, 0] as const)),
    Match.when("+", () => Option.some([0, 1] as const)),
    Match.orElse(() => Option.liftPredicate([0, 0] as const, () => body === NO_NEWLINE)),
  )

/** One hunk at `at`: its header, then exactly as many old and new lines as it says. */
const hunk = (lines: ReadonlyArray<string>, at: number): Step => {
  const found = HUNK.exec(lineAt(lines, at))
  if (Option.isNone(Option.fromNullishOr(found))) return fail("a malformed hunk header", at)
  let old = countOf(Option.fromUndefinedOr(found?.[1]))
  let added = countOf(Option.fromUndefinedOr(found?.[2]))
  let next = at + 1
  while (old > 0 || added > 0) {
    if (next >= lines.length) return fail("the hunk runs short", next)
    const weight = weightOf(lineAt(lines, next))
    if (Option.isNone(weight)) return fail("a line that is no part of the hunk", next)
    old -= weight.value[0]
    added -= weight.value[1]
    if (old < 0 || added < 0) return fail("the hunk runs long", next)
    next += 1
  }
  return Result.succeed(next + Number(lineAt(lines, next) === NO_NEWLINE))
}

/** A `---`/`+++` pair at `at` and its hunks, at least one. */
const body = (lines: ReadonlyArray<string>, at: number): Result.Result<{ readonly next: number; readonly hunks: number }, string> => {
  if (!NEW.test(lineAt(lines, at + 1))) return Result.fail(`line ${at + 2}: --- without its +++`)
  let next = at + 2
  let hunks = 0
  while (next < lines.length && lineAt(lines, next).startsWith("@@")) {
    const after = hunk(lines, next)
    if (Result.isFailure(after)) return Result.fail(after.failure)
    next = after.success
    hunks += 1
  }
  return Match.value(hunks).pipe(
    Match.when(0, () => Result.fail(`line ${next + 1}: a file with no hunk`)),
    Match.orElse(() => Result.succeed({ next, hunks })),
  )
}

/** One file at `at`: its git header and extended lines (a mode change or a binary note may end there), or a bare pair. */
const file = (lines: ReadonlyArray<string>, at: number): Result.Result<{ readonly next: number; readonly hunks: number }, string> => {
  const git = GIT_HEADER.test(lineAt(lines, at))
  let next = at + Number(git)
  while (git && next < lines.length && EXTENDED.some((pattern) => pattern.test(lineAt(lines, next)))) next += 1
  if (lineAt(lines, next) === "GIT binary patch") return Result.fail(`line ${next + 1}: a binary patch body is not supported`)
  if (OLD.test(lineAt(lines, next))) return body(lines, next)
  return Match.value(git).pipe(
    Match.when(true, () => Result.succeed({ next, hunks: 0 })),
    Match.orElse(() => Result.fail(`line ${next + 1}: text between files`)),
  )
}

const startsFile = (lines: ReadonlyArray<string>, at: number) =>
  GIT_HEADER.test(lineAt(lines, at)) || COMBINED.test(lineAt(lines, at)) || (OLD.test(lineAt(lines, at)) && NEW.test(lineAt(lines, at + 1)))

/** Reads `text` as a unified diff. */
export const parsePatch = (text: string): Parsed => {
  const lines = text.split("\n")
  // A final newline leaves one empty element: it ends the last line, it is no line of its own.
  if (lines.at(-1) === "") lines.pop()
  let at = lines.findIndex((_, index) => startsFile(lines, index))
  if (at < 0) return Parsed.cases.NotPatch.make({ reason: "no file header (diff --git, or ---/+++)" })
  let files = 0
  let hunks = 0
  while (at < lines.length && lineAt(lines, at) !== SIGNATURE) {
    if (COMBINED.test(lineAt(lines, at))) return Parsed.cases.NotPatch.make({ reason: `line ${at + 1}: a combined diff is not supported` })
    if (!startsFile(lines, at)) return Parsed.cases.NotPatch.make({ reason: `line ${at + 1}: text between files` })
    const read = file(lines, at)
    if (Result.isFailure(read)) return Parsed.cases.NotPatch.make({ reason: read.failure })
    at = read.success.next
    hunks += read.success.hunks
    files += 1
  }
  return Parsed.cases.Patch.make({ files, hunks })
}
