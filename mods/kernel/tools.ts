// The tools a cell reaches, as plain values: which ones its permission rules
// leave it, how the model reads them, the words for a tool it does not have,
// and the value a tool's result is to the cell, with each image it returned
// as a marker.
//
// A cell sees the session's tools less the code tools (`kernel` itself and
// code mode's `execute`). Without the runtime it also skips the tools whose
// policy lives in `execute.before` hooks (HOOKED_TOOLS), since a direct
// `execute` skips those hooks.
import { Array as Arr, Boolean as Bool, Effect, Option, Order, Predicate, Schema } from "effect"
import type { Json, Withheld } from "./frame.ts"
import { firstSentence } from "./summary.ts"

/** A cell's tool call failed; the cell's `await` throws an Error with `message`. */
/** A tool call that failed: its words, and whether the owner declined its permission ask (spec H10). */
export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", { message: Schema.String, declined: Schema.optionalKey(Schema.Boolean) }) {}

/** Whether a call failed because the owner declined its permission ask: the host's `Permission.DeclinedError`. */
export const isDeclined = (cause: unknown) => Predicate.hasProperty(cause, "_tag") && cause._tag === "Permission.DeclinedError"

/** The words of whatever a call failed with: its message when it has one. */
export const messageOf = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") return cause.message
  return String(cause)
}

/** One permission rule, as agents and sessions carry them. */
export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: string
}

/** Tools a cell never reaches: the kernel itself, and code mode's interpreter. */
export const CODE_TOOLS: ReadonlySet<string> = new Set(["kernel", "execute"])

/**
 * Tools a cell never reaches because their policy lives in `execute.before`
 * hooks a cell's call skips: `subagent` passes orchestrate's role guard, the
 * pace hold and the Sabbath stop there; `shell` (`bash` before the rename)
 * passes the host's own shell hooks; `orchestrate` has its land decided by
 * the batch machine there. Start agents, run commands and land with the
 * direct tools.
 */
export const HOOKED_TOOLS: ReadonlySet<string> = new Set(["subagent", "shell", "bash", "orchestrate"])

/** OpenCode's permission wildcard: `*` is any text, `?` one character, a trailing ` *` optional. */
export const wildcard = (input: string, pattern: string): boolean => {
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`
  return new RegExp(`^${escaped}$`, "s").test(input.replaceAll("\\", "/"))
}

/** A resource pattern that matches every resource (`*`, `**`, `* *`), as the fork's PermissionPolicy.isUniversalPattern reads it. */
const universal = (pattern: string): boolean => /^\*+(?: \*)?$/.test(pattern)

/**
 * As the registry decides (the fork's packages/core/src/permission/policy.ts `isActionDenied`): every resource of
 * `action` is denied. The rules fold in order from "ask": a blanket rule replaces what any resource could get, a
 * narrow one adds its effect, so a later narrow deny keeps a blanket deny and a later narrow allow or ask reopens it.
 */
export const actionDenied = (action: string, rules: ReadonlyArray<Rule>): boolean => {
  const reachable = new Set<string>(["ask"])
  for (const rule of rules) {
    if (!wildcard(action, rule.action)) continue
    if (universal(rule.resource)) reachable.clear()
    reachable.add(rule.effect)
  }
  return reachable.size === 1 && reachable.has("deny")
}

/** A tool the registry lists: its id, and the permission that gates it when it is not the id. */
export interface Registered {
  readonly id: string
  readonly permission?: string | undefined
}

/** The registry's tools a cell may call under `rules`, keyed by id. */
export const callable = <T extends Registered>(tools: ReadonlyArray<T>, rules: ReadonlyArray<Rule>): ReadonlyMap<string, T> =>
  new Map(
    tools
      .filter(
        (tool) => !CODE_TOOLS.has(tool.id) && !HOOKED_TOOLS.has(tool.id) && !actionDenied(tool.permission ?? tool.id, rules),
      )
      .map((tool) => [tool.id, tool] as const),
  )

/**
 * How a tool states why an agent may not be offered it, and what to do instead: a line of its description that
 * starts with these words. A cell whose agent's rules withhold the tool is told that reason when it names the tool.
 */
export const WITHHELD = "Withheld: "

export type { Withheld }

/** The reason a description states for withholding its tool, when it states one. */
const reasonOf = (description: string): Option.Option<string> =>
  Arr.findFirst(description.split("\n"), (line) => line.startsWith(WITHHELD)).pipe(
    Option.map((line) => line.slice(WITHHELD.length).trim()),
    Option.filter((reason) => reason !== ""),
  )

/** The registry's tools that `rules` deny and that state why: what a cell is told when it names one. */
export const withheldOf = (tools: ReadonlyArray<Registered & { readonly description: string }>, rules: ReadonlyArray<Rule>): ReadonlyArray<Withheld> =>
  tools.flatMap((tool) =>
    reasonOf(tool.description).pipe(
      Option.filter(() => !CODE_TOOLS.has(tool.id) && actionDenied(Option.getOrElse(Option.fromUndefinedOr(tool.permission), () => tool.id), rules)),
      Option.match({ onNone: () => [], onSome: (reason) => [{ id: tool.id, reason }] }),
    ),
  )

/** The reason `id` is withheld, when it is. */
export const reasonFor = (withheld: ReadonlyArray<Withheld>, id: string): Option.Option<string> =>
  Option.map(
    Arr.findFirst(withheld, (tool) => tool.id === id),
    (tool) => tool.reason,
  )

/** Why a cell has no tool `id`: the reason it is withheld from the cell's agent, when it is, else that it is none. */
export const notHere = (id: string, reason: Option.Option<string>) =>
  Option.match(reason, {
    onNone: () => `${id} is not a tool here`,
    onSome: (words) => `${id} is not offered to this agent: ${words.replace(/\.$/, "")}`,
  })

/** What a cell's call of a tool it does not have answers: the reason it is withheld, when it is. */
export const notATool = (id: string, names: Iterable<string>, reason: Option.Option<string> = Option.none()) =>
  `${notHere(id, reason)}. Tools: ${[...names].sort().join(", ") || "none"}`

/** One tool the runtime reaches, with its input as JSON Schema. */
export interface Reached {
  readonly name: string
  readonly description: string
  readonly input: unknown
}

/** The runtime's tools a cell reaches: all but the code tools. */
export const reachable = <T extends Reached>(tools: ReadonlyArray<T>): ReadonlyArray<T> =>
  tools.filter((tool) => !CODE_TOOLS.has(tool.name))

type Schemaish = { readonly [key: string]: unknown }
const isRecord = (value: unknown): value is Schemaish => typeof value === "object" && value !== null && !Array.isArray(value)

/** A JSON Schema as a short TypeScript-like type, enough to call the tool by. */
export const typeOf = (schema: unknown, depth = 0): string => {
  if (!isRecord(schema)) return "unknown"
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ")
  if ("const" in schema) return JSON.stringify(schema.const)
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined
  if (union) return union.map((item) => typeOf(item, depth)).join(" | ")
  const type = Array.isArray(schema.type) ? schema.type.filter((item) => item !== "null") : [schema.type]
  const named = type.map((item) => {
    if (item === "integer" || item === "number") return "number"
    if (item === "string" || item === "boolean" || item === "null") return String(item)
    if (item === "array") return `${typeOf(schema.items, depth)}[]`
    if (item === "object" || isRecord(schema.properties)) {
      if (!isRecord(schema.properties) || depth > 2) return "object"
      const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
      const fields = Object.entries(schema.properties).map(
        ([key, value]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}${required.has(key) ? "" : "?"}: ${typeOf(value, depth + 1)}`,
      )
      return fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`
    }
    return "unknown"
  })
  return named.join(" | ") || "unknown"
}

/** How a tool differs in a cell: its input there, its line in the catalog, and the note its docs add. */
export interface InACell {
  readonly input: string
  readonly line: string
  readonly note: string
}

/**
 * How a tool differs in a cell from what its own description says: the shell
 * tool only runs commands there, and acts on a shell through its handle's
 * methods (worker/shell-handle.ts); the subagent tool resolves to a handle
 * whose methods read and stop the subagent (worker/subagent-handle.ts).
 */
export const IN_A_CELL: Readonly<Record<string, InACell>> = {
  shell: {
    input: "{ command: string, workdir?: string, timeout?: number, description?: string, background?: boolean, detached?: boolean }",
    line: "Runs a command and resolves to a live handle whose methods (.wait, .kill, .refresh, .read) act on that shell.",
    note: "In a cell, `tools.shell({ command, workdir?, timeout?, description?, background?, detached? })` only runs a command, and resolves to a live handle: `.id`, `.state`, `.exitCode`, `.signal`, `.runtimeMs`, `.output`, `.next`, and methods that act on that shell, update the handle in place and resolve to it: `.refresh()` (its state now), `.read({ offset?, lines? })`, `.wait(ms?)` (up to 10 min by default), `.kill()`. `.output` is the command's output the handle has seen, newest last: a method adds what is new, so after `await h.wait()` it holds the output from the start; `.read` with an offset or lines puts what it asked for there instead. `await tools.shell.handle(id)` builds one for a shell this session started, and `await tools.shell.list()` one for each of them (with `.description` and `.command`). Example, in parallel: `const [dev, test] = await Promise.all([tools.shell({ command: 'bun dev', background: true }), tools.shell({ command: 'bun test' })]); await dev.kill()`. A kernel restart keeps a handle's data but not its methods, so rebuild it with `tools.shell.handle(h.id)`. In a subagent, `detached: true` (with `background: true`) starts a command that neither holds its report back nor is ended with it. The tool's other actions (check, wait, kill, list) are these methods in a cell: an input naming one throws, naming the method.",
  },
  subagent: {
    input: "{ agent: string, description: string, prompt: string, model?: string, sessionID?: string }",
    line: "Starts a subagent in the background and resolves to a live handle whose methods (.stop, .read, .refresh) act on it; its report arrives as your next message when it finishes.",
    note: "In a cell, `tools.subagent({ agent, description, prompt, model?, sessionID? })` starts a child in the background (or gives that session more work). Its handle keeps `.sessionID`, `.description`, `.agent`, legacy `.state` (running, done, stopped, failed), `.observation` (phase and separately observed diagnostics), `.message`, `.note` and, if the start named one, `.model`. Notices alone don't settle a child. `.read()` and `.refresh()` update the handle; `.stop()` stops its descendants, turn, shells and queued prompts; a latched child's `.stop()` withdraws its start. `await tools.subagent.handle(sessionID)` rebuilds a handle after restart; `await tools.subagent.list()` lists handles. There is no wait: keep working or end your turn. Example, in parallel: `await Promise.all(units.map((u) => tools.subagent({ agent: 'worker', description: u, prompt: '…' })))`. The `subagents` tool does the same outside a cell.",
  },
}

/** A tool's full words in a cell, as `tools.docs(name)` gives them: its description, then how it differs in a cell. */
export const docsOf = (name: string, description: string): string => {
  const note = IN_A_CELL[name]?.note
  return note === undefined ? description.trim() : `${description.trim()}\n\n${note}`
}

/** How a cell reaches a tool: `tools.read`, or `tools["mcp-search"]` for a name that is not an identifier. */
export const pathOf = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`)

const byName = <T extends { readonly name: string }>(left: T, right: T) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

/**
 * The namespaces the catalog folds to one line each: the `<namespace>_*` tools of a few MCP servers, many and seldom
 * called (riff 2026-12-12: 151 of 180 catalogued tools had no call in a day). A cell still calls each as
 * `tools.<name>`, and `tools.docs` and `tools.docs.search` still find it; only the description stops listing it.
 */
export const FOLDED: ReadonlyArray<string> = ["browse", "fal", "lab", "leaf_review", "opencode_list_mcp", "opencode_session"]

/**
 * Tools the catalog folds by name, a set to a line that names each and nothing more: none of them had a call in 30,480
 * turns (riff 2026-12-13). As with a namespace, each is still `tools.<name>` and `tools.docs` still finds it.
 */
export const FOLDED_SETS: ReadonlyArray<{ readonly set: string; readonly names: ReadonlyArray<string> }> = [
  { set: "media", names: ["generate_image", "generate_video", "image"] },
  {
    set: "seldom used",
    names: ["classify", "follow_up", "glob", "grep", "memory_forget", "model_next", "pane_agent", "pool_push", "pr", "question", "sessions_retention", "shared", "wake_check", "wake_fire"],
  },
]

/** The fold `name` is in, if any: its namespace's `<namespace>_`, or its set's name. */
const foldedOf = (name: string): Option.Option<string> =>
  Option.orElse(
    Option.map(Option.fromUndefinedOr(FOLDED.find((namespace) => name.startsWith(`${namespace}_`))), (namespace) => `${namespace}_`),
    () => Option.map(Option.fromUndefinedOr(FOLDED_SETS.find((each) => each.names.includes(name))), (each) => each.set),
  )

/** Whether the catalog folds `name` into a namespace's or a set's line. */
export const isFolded = (name: string): boolean => Option.isSome(foldedOf(name))

const toolsWord = (count: number) => Bool.match(count === 1, { onTrue: () => "tool", onFalse: () => "tools" })

/** A folded namespace's one line: its name, its tool count, and how to find one. */
const foldedLine = (namespace: string, count: number): string =>
  `- tools.${namespace}* (${count} ${toolsWord(count)}, not listed one by one): find one with \`tools.docs.search("${namespace.slice(0, -1).replaceAll("_", " ")} <what you want>")\`, read \`tools.docs(name)\`, then call \`tools.<name>(input)\`.`

/** A folded set's one line: the names it holds here, sorted, and how to read one. */
const setLine = (set: string, names: ReadonlyArray<string>): string =>
  `- tools.{${names.join(", ")}} (${set}, ${names.length} ${toolsWord(names.length)}, not listed one by one): read \`tools.docs(name)\`, then call \`tools.<name>(input)\`.`

/**
 * The tools a cell reaches, as the model reads them in the kernel's
 * description: one line each, sorted by name, with its input and the first
 * sentence of its description; a folded namespace's tools (`FOLDED`) are one
 * line for the namespace, where its name sorts. The rest is in `tools.docs(name)`.
 *
 * The text is a function of the set of tools alone, so the same tools give the
 * same bytes. A namespace's count is that of the tools the session's first
 * request saw: the session keeps that text (frozen.ts), and a tool that joins
 * a folded namespace later is told in a notice, never by a new count.
 */
/** One tool's own catalog line, as the catalog writes a tool it does not fold: its path, its input and its first sentence. */
export const toolLine = (tool: Reached): string => {
  const cell = IN_A_CELL[tool.name]
  return `- ${pathOf(tool.name)}(input: ${cell?.input ?? typeOf(tool.input)}): ${cell?.line ?? firstSentence(tool.description)}`
}

const byKey = Order.mapInput(Order.String, (each: { readonly key: string }) => each.key)

export const catalog = (tools: ReadonlyArray<Reached>): string => {
  const folds = new Map<string, Array<string>>()
  const lines: Array<{ readonly key: string; readonly line: string }> = []
  for (const tool of reachable(tools)) {
    const fold = foldedOf(tool.name)
    if (Option.isSome(fold)) {
      folds.set(fold.value, [...(folds.get(fold.value) ?? []), tool.name])
      continue
    }
    lines.push({ key: tool.name, line: toolLine(tool) })
  }
  for (const [fold, names] of folds) {
    const sorted = [...names].sort()
    lines.push(
      Bool.match(fold.endsWith("_"), {
        onTrue: () => ({ key: fold, line: foldedLine(fold, names.length) }),
        onFalse: () => ({ key: Option.getOrElse(Arr.head(sorted), () => fold), line: setLine(fold, sorted) }),
      }),
    )
  }
  return lines
    .sort(byKey)
    .map((each) => each.line)
    .join("\n")
}

/**
 * The tools a cell reaches, as the model reads them on the Luau engine: one line each, sorted by name, with its
 * input table's fields and the first sentence of its own description (no handles there, so no cell notes).
 */
export const luauCatalog = (tools: ReadonlyArray<Reached>): string =>
  [...reachable(tools)]
    .sort(byName)
    .map((tool) => `- ${pathOf(tool.name)}(${typeOf(tool.input)}): ${firstSentence(tool.description)}`)
    .join("\n")

/** One part of a tool result's content: text, or a file (`uri` a data URI or a link). */
export interface ContentPart {
  readonly type: string
  readonly text?: string
  readonly mime?: string
  readonly uri?: string
  readonly name?: string
}

/** A result's text parts joined, else null: what a result without an output is to a cell. */
export const textOf = (content: string | ReadonlyArray<ContentPart> | undefined): string | null => {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : (content ?? [])
  const text = parts.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n")
  return text === "" ? null : text
}

/**
 * A value as a cell gets it: through JSON, so it is plain data and an
 * undefined field is dropped as it would be on the wire. A value JSON cannot
 * write is null; one it refuses (a BigInt, a cycle) fails the call.
 */
export const plain = (value: unknown): Effect.Effect<Json, CallFailed> =>
  Effect.try({
    try: (): Json => {
      const text = JSON.stringify(value)
      return text === undefined ? null : JSON.parse(text)
    },
    catch: (cause) => new CallFailed({ message: messageOf(cause) }),
  })

// ── Images in a tool's result ──

/** What a marker tells the cell to do to see the image. */
export const IMAGE_NOTE = "not shown; call attach(path) to see it"

/**
 * What a cell gets in place of an image a tool returned (the read tool's image
 * output, a file part of a result's content): its type and, when the result
 * named one, its path. The base64 would only be text to the model, and over
 * about 1 MiB it would not fit the reply frame.
 */
export interface ImageMarker {
  readonly type: "image"
  readonly mime: string
  readonly name?: string
  readonly note: typeof IMAGE_NOTE
}

type JsonRecord = { readonly [key: string]: Json }
const isJsonRecord = (value: Json): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value)

/** An image inline in a result: an image type with base64 content (the read tool's output) or a data URI (a file part). */
const isInlineImage = (value: JsonRecord): boolean =>
  typeof value.mime === "string" &&
  value.mime.startsWith("image/") &&
  ((value.encoding === "base64" && typeof value.content === "string") || (typeof value.uri === "string" && value.uri.startsWith("data:")))

/** The path an image came from: its name, else its link as a path (a `file:` URL) or as it is; a data URI names none. */
const imageName = (value: JsonRecord): string | undefined => {
  if (typeof value.name === "string" && value.name !== "") return value.name
  if (typeof value.uri !== "string" || value.uri.startsWith("data:")) return undefined
  if (!value.uri.startsWith("file:")) return value.uri
  try {
    return decodeURIComponent(new URL(value.uri).pathname)
  } catch {
    return value.uri
  }
}

/** `value` with every image inline in it, at any depth, replaced by its marker. */
export const withoutImages = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withoutImages)
  if (!isJsonRecord(value)) return value
  if (isInlineImage(value)) {
    const name = imageName(value)
    const marker: ImageMarker = { type: "image", mime: String(value.mime), ...(name === undefined ? {} : { name }), note: IMAGE_NOTE }
    return { ...marker }
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutImages(item)]))
}

/**
 * A result without an output as a cell gets it: its text, as `textOf`, unless
 * its content holds an image; then the content as a list, text parts as
 * `{ type: "text", text }`, each image as its marker, any other file as its
 * type and name without its data.
 */
export const contentValue = (content: string | ReadonlyArray<ContentPart> | undefined): unknown => {
  const parts = typeof content === "string" || content === undefined ? [] : content
  const image = (part: ContentPart) => part.type === "file" && part.mime?.startsWith("image/") === true
  if (!parts.some(image)) return textOf(content)
  return parts.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text ?? "" }
    if (image(part)) return part
    return { type: part.type, ...(part.mime === undefined ? {} : { mime: part.mime }), ...(part.name === undefined ? {} : { name: part.name }) }
  })
}

/** A tool's result as a cell gets it: its output, else its content, as plain data with each image a marker. */
export const cellValue = (result: { readonly output?: unknown; readonly content?: string | ReadonlyArray<ContentPart> }): Effect.Effect<Json, CallFailed> =>
  plain(result.output === undefined ? contentValue(result.content) : result.output).pipe(Effect.map(withoutImages))
