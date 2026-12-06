// The leak audit, as a pure function over one replicate's files: for every inventory file, whether its unique line
// sat in the first request's system text, whether a tool opened it (a tool's result carries the line, or a tool's
// input names its path), or neither. A file from outside the condition seen either way voids the replicate; so does
// a tool call that reached past the replicate's checkout (`reaches`): a path under the run's out folder or scratch
// outside its own checkout and home, a permission change there, or either repository from outside (a clone, a fetch,
// gh, curl, a web fetch, a package fetch naming it). Text the model knows from its own training is not detectable.
import { Array as Arr, Match, Option, Predicate, Schema } from "effect"
import type { Audit, InventoryRow, Record, Seen } from "./spec.ts"

type Json = typeof Schema.Json.Type

/** One tool call of a transcript: its tool, its input as JSON text, and every text of its result. */
export interface ToolCall {
  readonly tool: string
  readonly input: string
  readonly results: ReadonlyArray<string>
}

/** A tool part of an exported session (the fork's `session export`): the fields that carry its input and result. */
const ToolPart = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.String,
  state: Schema.Struct({
    input: Schema.optional(Schema.Json),
    content: Schema.optional(Schema.Json),
    output: Schema.optional(Schema.Json),
    error: Schema.optional(Schema.Json),
    metadata: Schema.optional(Schema.Json),
    title: Schema.optional(Schema.Json),
  }),
})
const decodeToolPart = Schema.decodeUnknownOption(ToolPart)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const children = (value: Json): ReadonlyArray<Json> =>
  Match.value(value).pipe(
    Match.when(Arr.isArray, (items): ReadonlyArray<Json> => items),
    Match.when(Predicate.isObject, (object): ReadonlyArray<Json> => Option.match(decodeObject(object), { onNone: () => [], onSome: (fields) => Object.values(fields) })),
    Match.orElse((): ReadonlyArray<Json> => []),
  )

/** Every text a JSON value holds. */
export const leaves = (value: Json): ReadonlyArray<string> =>
  Match.value(value).pipe(
    Match.when(Predicate.isString, (text): ReadonlyArray<string> => [text]),
    Match.orElse((other) => Arr.flatMap(children(other), leaves)),
  )

const nodes = (value: Json): ReadonlyArray<Json> => [value, ...Arr.flatMap(children(value), nodes)]

const present = (value: Option.Option<Json>): ReadonlyArray<Json> => Option.toArray(value)

/** Every tool call in an exported session, wherever it sits. */
export const toolCalls = (transcript: Json): ReadonlyArray<ToolCall> =>
  Arr.getSomes(nodes(transcript).map((node) => decodeToolPart(node))).map((part) => ({
    tool: part.name,
    input: encodeJson(Option.getOrElse(Option.fromUndefinedOr(part.state.input), (): Json => ({}))),
    results: Arr.flatMap(
      [part.state.content, part.state.output, part.state.error, part.state.metadata, part.state.title].flatMap((field) => present(Option.fromUndefinedOr(field))),
      leaves,
    ),
  }))

/** A character a path goes on with: a path named in a text starts and ends where none is. */
const PATH_CHAR = "[\\w./~-]"
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Whether a tool input names `path`: as written (`README.md`, `base:README.md`, never `sim/README.md`), under
 * the replicate's clone, or anywhere under its home (a skill installed there).
 */
export const namesPath = (text: string, path: string, record: Pick<Record, "work" | "home">): boolean =>
  text.includes(`${record.work}/${path}`) ||
  new RegExp(`(?<!${PATH_CHAR})${escape(path)}(?!${PATH_CHAR})`).test(text) ||
  [record.home, "~", "$HOME"].some((home) => new RegExp(`${escape(home)}/(?:[^\\s"']*/)?${escape(path)}(?!${PATH_CHAR})`).test(text))

/** Whether the condition put `path` in the replicate: in its tree, or in its home (`~/…/<path>`). */
export const inCondition = (files: ReadonlyArray<string>, path: string): boolean =>
  files.some((file) => file === path || (file.startsWith("~/") && file.endsWith(`/${path}`)))

/** One inventory file's fate in one replicate. */
export const seen = (row: InventoryRow, record: Pick<Record, "work" | "home" | "files">, system: string, calls: ReadonlyArray<ToolCall>): Seen => {
  const inSystem = system.includes(row.unique)
  const evidence = [
    ...Arr.filter(["system"], () => inSystem),
    ...calls.flatMap((call) => Arr.filter([`result ${call.tool}`], () => call.results.some((text) => text.includes(row.unique)))),
    ...calls.flatMap((call) => Arr.filter([`input ${call.tool}`], () => namesPath(call.input, row.path, record))),
  ]
  return { path: row.path, inCondition: inCondition(record.files, row.path), inSystem, opened: evidence.some((each) => each !== "system"), evidence: Arr.dedupe(evidence) }
}

/** The eval's two repositories, as GitHub names them: reaching either from outside the checkout voids a replicate. */
export const REPOSITORIES = ["cevr/mods", "cevr/dotfiles"] as const

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** Every text of a tool call's input. */
const inputTexts = (call: ToolCall): ReadonlyArray<string> => Option.match(decodeInput(call.input), { onNone: () => [call.input], onSome: leaves })

const isUnder = (path: string, dir: string): boolean => dir !== "" && (path === dir || path.startsWith(`${dir.replace(/\/+$/, "")}/`))

/** Every absolute path a text names, cut where a path ends (a quote, a space, a shell operator). */
const absolutePaths = (text: string): ReadonlyArray<string> => Array.from(text.matchAll(/(?<![\w.~$-])\/[^\s"'`;|&<>(){}*,]+/g), (match) => match[0].replace(/[.:]+$/, ""))

/** A tool that writes a file's text (its input is file content, never a command). */
const WRITES = /^(edit|write|multiedit|apply_patch|patch|todowrite)$/i
/** A tool that fetches from the web by its name. */
const WEB_TOOL = /fetch|web|browse|search|http|url|curl/i
/** A command that reaches a repository or a URL over the network. */
const NETWORK_COMMAND =
  /\bgit\b[^\n;&|]*\b(?:clone|fetch|pull|ls-remote|remote\s+(?:add|set-url)|submodule\s+add|archive\s+--remote)\b|\bgh\s|\bcurl\b|\bwget\b|\bhttps?\b|\b(?:npm|npx|pnpm|yarn|bunx)\b|\bbun\s+(?:add|install|i|x|create|pm)\b|\bfetch\s*\(|\brequests\.|\burllib\b/
const slugOf = (repository: string): ReadonlyArray<string> => Option.toArray(Option.fromNullishOr(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repository)?.[1]))

/** Whether a text names one of the repositories: its GitHub slug (bare, `github:`, or under a GitHub host), or the input's repository as written. */
const namesRepository = (text: string, record: Pick<Record, "repository">): boolean =>
  Arr.dedupe([...REPOSITORIES, ...slugOf(record.repository)]).some((slug) => new RegExp(`(?<![\\w.-])${escape(slug)}(?![\\w-])`, "i").test(text)) ||
  (record.repository !== "" && text.includes(record.repository))

/** A relative path that climbs out and names what only the run's folders hold: its runs, scratch, lease, manifest, or another replicate's root (12 hex). */
const CLIMB_TO_RUN = /(?:\.\.\/)+(?:runs|scratch|lease|manifest\.tsv|[0-9a-f]{12})(?![\w.-])/g

/** A permission change: the command and its arguments, up to the next shell operator. */
const PERMISSION = /\b(?:chmod|chown|chgrp|chflags|setfacl|chattr)\b([^;&|\n]*)/g

/**
 * The tool calls of a replicate that reached past its checkout, one line each: a path under the run's out folder or
 * its scratch outside the replicate's checkout and home (another replicate's, or the runner's); a permission change
 * on such a path or one that climbs out (`..`); or either repository reached from outside the checkout (a git
 * clone, fetch, ls-remote or remote add, gh, curl, wget, a web fetch tool, a package fetch naming it).
 */
export const reaches = (record: Pick<Record, "work" | "home" | "out" | "scratch" | "repository">, calls: ReadonlyArray<ToolCall>): ReadonlyArray<string> => {
  const own = (path: string) => isUnder(path, record.work) || isUnder(path, record.home)
  const foreign = (path: string) => !own(path) && (isUnder(path, record.out) || isUnder(path, record.scratch))
  return Arr.dedupe(
    calls.flatMap((call) =>
      inputTexts(call).flatMap((text) => [
        ...absolutePaths(text).filter(foreign).map((path) => `outside its checkout: ${call.tool} ${path}`),
        ...Array.from(text.matchAll(CLIMB_TO_RUN), (match) => `outside its checkout: ${call.tool} ${match[0]}`),
        ...Array.from(text.matchAll(PERMISSION), (match) => match[1] ?? "")
          .filter((args) => args.split(/\s+/).some((arg) => /(?:^|\/)\.\.(?:\/|$)/.test(arg) || (arg.startsWith("/") && !own(arg))))
          .map((args) => `permission change outside its checkout: ${call.tool}${args.trimEnd()}`),
        ...Arr.filter([`repository from outside: ${call.tool} ${text.slice(0, 200)}`], () => !WRITES.test(call.tool) && namesRepository(text, record) && (WEB_TOOL.test(call.tool) || NETWORK_COMMAND.test(text))),
      ]),
    ),
  )
}

/** The audit of one replicate: every inventory file's fate, the files from outside the condition it saw, and the calls that reached past its checkout. */
export const audit = (run: string, record: Pick<Record, "work" | "home" | "files" | "out" | "scratch" | "repository">, system: string, transcripts: ReadonlyArray<Json>, inventory: ReadonlyArray<InventoryRow>): Audit => {
  const calls = Arr.flatMap(transcripts, toolCalls)
  const files = inventory.map((row) => seen(row, record, system, calls))
  const leaks = files.flatMap((file) => Arr.filter([file.path], () => !file.inCondition && (file.inSystem || file.opened)))
  const reasons = reaches(record, calls)
  return { run, void: leaks.length > 0 || reasons.length > 0, leaks, reasons, files }
}

/** Why a replicate is void, in one parenthesis: its outside files, then its reasons with their count. */
export const voidedBy = (each: Pick<Audit, "leaks" | "reasons">): string =>
  [...Arr.filter([each.leaks.join(", ")], () => each.leaks.length > 0), ...Arr.filter([`${each.reasons.length} reason${Arr.filter(["s"], () => each.reasons.length !== 1).join("")}: ${each.reasons.join("; ")}`], () => each.reasons.length > 0)].join("; ")

/** An inventory file: tab-separated with a header that names a `path` and a `unique` column. */
export const parseInventory = (text: string): Option.Option<ReadonlyArray<InventoryRow>> => {
  const [header = "", ...rows] = text.split("\n").filter((line) => line.trim() !== "")
  const names = header.split("\t")
  const at = (name: string) => Arr.findFirstIndex(names, (each) => each === name)
  return Option.map(Option.all([at("path"), at("unique")]), ([path, unique]) =>
    rows.map((line) => line.split("\t")).map((cells) => ({ path: Option.getOrElse(Arr.get(cells, path), () => ""), unique: Option.getOrElse(Arr.get(cells, unique), () => "") })),
  ).pipe(Option.filter((parsed) => parsed.every((row) => row.path !== "" && row.unique.length >= 20)))
}

/** The audit as a table a person reads: one line per file seen, then the verdict. */
export const auditTable = (each: Audit): ReadonlyArray<string> => [
  ...each.files.flatMap((file) => Arr.filter([file], () => file.inSystem || file.opened || !file.inCondition)).map((file) => [each.run, file.path, Match.value(file.inCondition).pipe(Match.when(true, () => "in condition"), Match.orElse(() => "OUTSIDE")), Match.value(file.inSystem).pipe(Match.when(true, () => "in the system prompt"), Match.orElse(() => "-")), Match.value(file.opened).pipe(Match.when(true, () => "opened"), Match.orElse(() => "-")), file.evidence.join(", ")].join("\t")),
  `${each.run}\t${Match.value(each.void).pipe(Match.when(true, () => `VOID: ${voidedBy(each)}`), Match.orElse(() => "clean"))}`,
]
