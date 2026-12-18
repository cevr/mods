// The file tools of a boxed subagent, on its box's file system over Boxes.tool: read and write move exact bytes (a
// read comes back as base64, a write goes in on stdin), edit reads, replaces and writes, glob lists with find and
// matches here, grep runs in the box. Paths map through place.ts; a home path is refused by name.
import { Effect, Option } from "effect"
import { boxPath, homePath, type Place, rootOf } from "./place.ts"
import { type Answer, BoxToolRefused, type InBox } from "./route.ts"

/** The lines and bytes one read shows at most, as the home read tool. */
export const MAX_READ_LINES = 2000
export const MAX_READ_BYTES = 50 * 1024
/** The entries or matches glob and grep show at most by default, as the home tools. */
export const DEFAULT_SEARCH_LIMIT = 100

const MEDIA: ReadonlyArray<readonly [string, string]> = [
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".pdf", "application/pdf"],
]

const boxed = (place: Place, path: string): Effect.Effect<string, BoxToolRefused> =>
  Option.match(boxPath(place, path), {
    onNone: () => Effect.fail(new BoxToolRefused({ message: `box: ${path} is a home path; a boxed subagent's tools reach only ${place.directory}${Option.match(Option.fromUndefinedOr(place.unit), { onNone: () => "", onSome: (unit) => ` and ${unit}` })}` })),
    onSome: Effect.succeed,
  })

/** A sh script run in the box with its arguments after it ($1 ...). */
const script = (text: string, ...args: ReadonlyArray<string>) => ({ tool: "shell" as const, argv: ["sh", "-c", text, "sh", ...args] })

const KIND = 'if [ -d "$1" ]; then echo directory; elif [ -f "$1" ]; then echo file; else echo missing; fi'

export interface ReadInput {
  readonly path: string
  readonly offset?: number
  readonly limit?: number
}

const pageOf = <A>(items: ReadonlyArray<A>, input: ReadInput) => {
  const offset = Math.max(1, Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 1))
  const limit = Math.min(MAX_READ_LINES, Option.getOrElse(Option.fromUndefinedOr(input.limit), () => MAX_READ_LINES))
  const shown = items.slice(offset - 1, offset - 1 + limit)
  const next = Option.liftPredicate(offset + shown.length, (line) => line <= items.length)
  return { offset, shown, next }
}

const linesOf = (text: string): ReadonlyArray<string> => {
  const lines = text.split("\n")
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  return lines
}

/** The lines of a page that fit in MAX_READ_BYTES. */
const fitted = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  let bytes = 0
  const kept: Array<string> = []
  for (const line of lines) {
    bytes += line.length + 1
    if (bytes > MAX_READ_BYTES && kept.length > 0) break
    kept.push(line)
  }
  return kept
}

const mediaOf = (path: string) => Option.fromUndefinedOr(MEDIA.find(([extension]) => path.toLowerCase().endsWith(extension)))

/** read: a file's page with its line numbers, a directory's entries, or an image or PDF, from the box. */
export const read = (run: InBox, place: Place, input: ReadInput): Effect.Effect<Answer, BoxToolRefused> =>
  Effect.gen(function* () {
    const path = yield* boxed(place, input.path)
    const kind = (yield* run(script(KIND, path))).stdout.trim()
    if (kind === "missing") return yield* new BoxToolRefused({ message: `File not found: ${input.path} (in the box)` })
    if (kind === "directory") {
      const listed = yield* run(script('ls -1Ap "$1"', path))
      const page = pageOf(linesOf(listed.stdout), input)
      const output = { type: "directory" as const, entries: page.shown, ...Option.match(page.next, { onNone: () => ({}), onSome: (next) => ({ next }) }) }
      return { output, content: page.shown.join("\n") }
    }
    const file = yield* run({ tool: "read", path })
    if (file.exitCode !== 0) return yield* new BoxToolRefused({ message: `could not read ${input.path} in the box: ${file.stderr.trim()}` })
    const media = mediaOf(path)
    if (Option.isSome(media)) {
      const [, mime] = media.value
      const uri = `data:${mime};base64,${Buffer.from(file.bytes).toString("base64")}`
      return { output: { type: "media" as const, mime, uri, name: input.path }, content: [{ type: "text" as const, text: `Read ${input.path}` }, { type: "file" as const, uri, mime, name: input.path }] }
    }
    if (file.bytes.includes(0)) return yield* new BoxToolRefused({ message: `Cannot read binary file: ${input.path}` })
    const lines = linesOf(file.stdout)
    const page = pageOf(lines, input)
    const kept = fitted(page.shown)
    const nextLine = page.offset + kept.length
    const numbered = kept.map((line, index) => `${page.offset + index}: ${line}`).join("\n")
    const next = Option.liftPredicate(nextLine, (line) => line <= lines.length)
    const output = { type: "text" as const, offset: page.offset, content: numbered, ...Option.match(next, { onNone: () => ({}), onSome: (line) => ({ next: line }) }) }
    return { output, content: numbered }
  })

export interface WriteInput {
  readonly path: string
  readonly content: string
}

/** write: the content, byte for byte, at the path in the box (its folders made). */
export const write = (run: InBox, place: Place, input: WriteInput): Effect.Effect<Answer, BoxToolRefused> =>
  Effect.gen(function* () {
    const path = yield* boxed(place, input.path)
    const wrote = yield* run({ tool: "write", path, content: input.content })
    if (wrote.exitCode !== 0) return yield* new BoxToolRefused({ message: `could not write ${input.path} in the box: ${wrote.stderr.trim()}` })
    const said = `Wrote file successfully: ${homePath(place, path)} (in the box)`
    return { output: said, content: said }
  })

export interface EditInput {
  readonly path: string
  readonly oldString: string
  readonly newString: string
  readonly replaceAll?: boolean
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

/** edit: replace exact text in the box's file, once (it must be unique) or everywhere with replaceAll. */
export const edit = (run: InBox, place: Place, input: EditInput): Effect.Effect<Answer, BoxToolRefused> =>
  Effect.gen(function* () {
    if (input.oldString === input.newString) return yield* new BoxToolRefused({ message: "oldString and newString must differ" })
    const path = yield* boxed(place, input.path)
    const file = yield* run({ tool: "read", path })
    if (file.exitCode !== 0) return yield* new BoxToolRefused({ message: `File not found: ${input.path} (in the box)` })
    const text = new TextDecoder().decode(file.bytes)
    const found = occurrences(text, input.oldString)
    if (found === 0) return yield* new BoxToolRefused({ message: `oldString not found in ${input.path}` })
    const all = input.replaceAll === true
    if (found > 1 && !all) return yield* new BoxToolRefused({ message: `Found ${found} matches of oldString in ${input.path}; give more context to make it unique, or set replaceAll` })
    // Every occurrence, or the one: split and join replaces all, and a single one is all there is without replaceAll.
    const changed = text.split(input.oldString).join(input.newString)
    const wrote = yield* run({ tool: "write", path, content: changed })
    if (wrote.exitCode !== 0) return yield* new BoxToolRefused({ message: `could not write ${input.path} in the box: ${wrote.stderr.trim()}` })
    return { output: "Edit applied successfully.", content: "Edit applied successfully." }
  })

/** A glob as a regular expression over a slash path: "**" crosses folders, "*" and "?" do not, braces are choices. */
export const globRegex = (pattern: string): RegExp => {
  let source = ""
  let depth = 0
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index)
    if (char === "*" && pattern.charAt(index + 1) === "*") {
      if (pattern.charAt(index + 2) === "/") {
        source += "(?:.*/)?"
        index += 2
      } else {
        source += ".*"
        index += 1
      }
    } else if (char === "*") source += "[^/]*"
    else if (char === "?") source += "[^/]"
    else if (char === "{") {
      depth += 1
      source += "(?:"
    } else if (char === "}" && depth > 0) {
      depth -= 1
      source += ")"
    } else if (char === "," && depth > 0) source += "|"
    else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${source}$`)
}

const LIST_FILES = 'cd "$1" && find . -name .git -prune -o -type f -print'

export interface GlobInput {
  readonly pattern: string
  readonly path?: string
  readonly hidden?: boolean
  readonly limit?: number
}

const searchRoot = (place: Place, path: Option.Option<string>) => Option.match(path, { onNone: () => Effect.succeed(rootOf(place)), onSome: (given) => boxed(place, given) })

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1)

const isHidden = (path: string) => path.split("/").some((segment) => segment.startsWith("."))

/** glob: the box's files under the path whose path (or, for a pattern with no slash, name) matches. */
export const glob = (run: InBox, place: Place, input: GlobInput): Effect.Effect<Answer, BoxToolRefused> =>
  Effect.gen(function* () {
    const root = yield* searchRoot(place, Option.fromUndefinedOr(input.path))
    const listed = yield* run(script(LIST_FILES, root))
    if (listed.exitCode !== 0) return yield* new BoxToolRefused({ message: `could not list ${root} in the box: ${listed.stderr.trim()}` })
    const matcher = globRegex(input.pattern)
    const byName = !input.pattern.includes("/")
    const limit = Option.getOrElse(Option.fromUndefinedOr(input.limit), () => DEFAULT_SEARCH_LIMIT)
    const matched = linesOf(listed.stdout)
      .flatMap((line) => {
        const path = line.replace(/^\.\//, "")
        const shown = path !== "" && (input.hidden === true || !isHidden(path))
        if (!shown || !matcher.test(Option.getOrElse(Option.liftPredicate(nameOf(path), () => byName), () => path))) return []
        return [path]
      })
      .toSorted()
    const shown = matched.slice(0, limit)
    const entries = shown.map((path) => ({ path, type: "file" as const }))
    const lines = Option.getOrElse(Option.liftPredicate([...shown], (paths) => paths.length > 0), () => ["No files found"])
    if (matched.length > shown.length) lines.push("", `(Results are truncated: showing first ${shown.length} results. Consider using a more specific path or pattern.)`)
    return { output: entries, content: lines.join("\n") }
  })

export interface GrepInput {
  readonly pattern: string
  readonly path?: string
  readonly include?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  readonly limit?: number
}

/** "*.{ts,tsx}" as the globs grep's --include takes one at a time. */
export const expandBraces = (pattern: string): ReadonlyArray<string> => {
  const open = pattern.indexOf("{")
  const close = pattern.indexOf("}", open)
  if (open < 0 || close < 0) return [pattern]
  const head = pattern.slice(0, open)
  const tail = pattern.slice(close + 1)
  return pattern.slice(open + 1, close).split(",").flatMap((choice) => expandBraces(`${head}${choice}${tail}`))
}

const GREP = 'root=$1; shift; cd "$root" && grep -rnI --exclude-dir=.git "$@" .'
const MATCH_LINE = /^\.\/(.*?):(\d+):(.*)$/

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const sourceOf = (input: GrepInput) => {
  if (input.literal === true) return escaped(input.pattern)
  return input.pattern
}
const flagsOf = (input: GrepInput) => {
  if (input.caseSensitive === false) return "gi"
  return "g"
}
const grepFlags = (input: GrepInput): ReadonlyArray<string> => {
  const flags = ["-E"]
  if (input.literal === true) flags[0] = "-F"
  if (input.caseSensitive === false) flags.push("-i")
  for (const include of Option.toArray(Option.fromUndefinedOr(input.include))) flags.push(...expandBraces(include).map((each) => `--include=${each}`))
  return [...flags, "-e", input.pattern]
}

const submatchesOf = (text: string, input: GrepInput) =>
  Option.match(
    Option.liftThrowable(() => new RegExp(sourceOf(input), flagsOf(input)))(),
    {
      onNone: () => [],
      onSome: (regex) => [...text.matchAll(regex)].flatMap((match) => Option.toArray(Option.map(Option.liftPredicate(match[0], (found) => found !== ""), (found) => ({ text: found, start: match.index, end: match.index + found.length })))),
    },
  )

/** grep: matching lines in the box's files, as the home tool lists them. */
export const grep = (run: InBox, place: Place, input: GrepInput): Effect.Effect<Answer, BoxToolRefused> =>
  Effect.gen(function* () {
    const root = yield* searchRoot(place, Option.fromUndefinedOr(input.path))
    const ran = yield* run(script(GREP, root, ...grepFlags(input)))
    if (ran.exitCode > 1) return yield* new BoxToolRefused({ message: `grep failed in the box: ${ran.stderr.trim()}` })
    const limit = Option.getOrElse(Option.fromUndefinedOr(input.limit), () => DEFAULT_SEARCH_LIMIT)
    const all = linesOf(ran.stdout).flatMap((line) => Option.toArray(Option.fromNullishOr(MATCH_LINE.exec(line))))
    const matches = all.slice(0, limit).map(([, path = "", line = "1", text = ""]) => ({
      entry: { path, type: "file" as const },
      line: Number(line),
      offset: 0,
      text,
      submatches: submatchesOf(text, input),
    }))
    const lines = [`Found ${matches.length} matches`]
    if (matches.length === 0) lines[0] = "No matches found"
    let last = ""
    for (const match of matches) {
      if (match.entry.path !== last) lines.push("", `${match.entry.path}:`)
      last = match.entry.path
      lines.push(`  Line ${match.line}: ${match.text}`)
    }
    if (all.length > matches.length) lines.push("", `(Results are truncated: showing first ${matches.length} results. Consider using a more specific path or pattern.)`)
    return { output: matches, content: lines.join("\n") }
  })
