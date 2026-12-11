// The tools of one kernel call, as its cell reaches them. Two bridges.
//
// When the kernel is the agent's runtime (the fork's `options.runtime`), a
// call goes through the runtime: the registry runs it with its
// `execute.before`/`execute.after` hooks, so every tool is reachable,
// `subagent` included.
//
// Otherwise a call decodes the input against the tool's schema, as the
// registry would, and runs the tool's own `execute` with the kernel call's
// context, so the tool asks for permission and stops with the call as it does
// for a direct call. That skips the hooks, so the tools whose policy lives
// there are left out (../tools.ts).
//
// Either way a call resolves to its result's value as code mode gives it: its
// output (encoded by the tool's output schema), else its text, else null; an
// image in it reaches the cell as a marker (../tools.ts, `cellValue`).
import type { Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Cause, Data, Effect, JsonSchema, Layer, Option, Schema, SchemaRepresentation } from "effect"
import type { Json, Listing } from "../frame.ts"
import { silent, type Journal } from "../operations.ts"
import { Toolbox, type CellTools, type How } from "../service.ts"
import type { Follow } from "./shell-output.ts"
import { TURN_ENDS, TURN_ENDS_KEY, turnMark, type TurnMark } from "../second-look.ts"
import { CallFailed, callable, cellValue, docsOf, isDeclined, messageOf, notATool, reachable, reasonFor, textOf, withheldOf, type ContentPart, type Reached, type Registered, type Rule, type Withheld } from "../tools.ts"

/** A tool result as the host gives it. */
export interface ToolResult {
  readonly output?: unknown
  readonly content?: string | ReadonlyArray<ContentPart>
  readonly metadata?: Record<string, unknown>
}

/** A registered tool, its `execute` bound to the kernel call's context. */
export interface RegistryTool extends Registered {
  readonly description: string
  /** An Effect Schema, a Standard Schema or a JSON Schema. */
  readonly input: unknown
  readonly output?: unknown
  /** Runs the tool; `report` hears the newest line of output its progress carries. */
  readonly execute: (input: unknown, report: Option.Option<(line: string) => Effect.Effect<void>>) => Effect.Effect<ToolResult, unknown>
}

/** The agent's other tools, while the kernel is its runtime. */
export interface Runtime {
  readonly tools: ReadonlyArray<Reached>
  readonly call: (name: string, input: unknown) => Effect.Effect<ToolResult, unknown>
}

/** Where a call's tools come from: the runtime, or the registry's list. */
export type Source = Data.TaggedEnum<{
  /** The runtime's tools, and the registry's list, which says which of the rest the agent's rules withhold. */
  Runtime: { readonly runtime: Runtime; readonly list: Effect.Effect<ReadonlyArray<Registered & { readonly description: string }>> }
  Registry: { readonly list: Effect.Effect<ReadonlyArray<RegistryTool>> }
}>
export const Source = Data.taggedEnum<Source>()

/** What a call failed with, as the cell reads it; marked when it is the owner's decline. */
const failedOf = <E>(error: E) => {
  if (isDeclined(error)) return new CallFailed({ message: messageOf(error), declined: true })
  return new CallFailed({ message: messageOf(error) })
}

/** Any failure of a tool call, as the words the cell's `await` throws; an interruption stays one. */
const asCallFailed = <A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<A, CallFailed, R> =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : // Marked when it is the owner's decline of its permission ask.
          Effect.fail(failedOf(Cause.squash(cause))),
    ),
  )

type Standard = { readonly "~standard": { readonly validate: (value: unknown) => unknown } }
type StandardResult = { readonly value?: unknown; readonly issues?: ReadonlyArray<{ readonly message: string }> }

const isStandard = (schema: unknown): schema is Standard => typeof schema === "object" && schema !== null && "~standard" in schema
const isJsonSchema = (schema: unknown): schema is JsonSchema.JsonSchema =>
  typeof schema === "object" && schema !== null && !Array.isArray(schema)

/** A JSON Schema as a codec, the way the registry builds one; none when it cannot. */
const jsonSchemaCodec = (schema: unknown): Effect.Effect<Schema.Codec<unknown> | undefined> =>
  isJsonSchema(schema)
    ? Effect.try({
        try: () => {
          const draft =
            (typeof schema.$schema === "string" && schema.$schema.includes("draft-07")) || "definitions" in schema
              ? JsonSchema.fromSchemaDraft07(schema)
              : JsonSchema.fromSchemaDraft2020_12(schema)
          return Schema.make<Schema.Codec<unknown>>(SchemaRepresentation.fromJsonSchemaDocument(draft).ast)
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined))
    : Effect.succeed(undefined)

const invalid = (tool: RegistryTool, message: string) => new CallFailed({ message: `Invalid input for ${tool.id}: ${message}` })

/** The input decoded against the tool's schema, as the registry decodes it before `execute`. */
export const decodeInput = (tool: RegistryTool, input: unknown): Effect.Effect<unknown, CallFailed> => {
  const schema = tool.input
  if (isStandard(schema))
    return Effect.tryPromise({
      try: async (): Promise<StandardResult> => (await schema["~standard"].validate(input)) as StandardResult,
      catch: (cause) => invalid(tool, messageOf(cause)),
    }).pipe(
      Effect.flatMap((result) =>
        result.issues ? Effect.fail(invalid(tool, result.issues.map((issue) => issue.message).join("; "))) : Effect.succeed(result.value),
      ),
    )
  const codec = Schema.isSchema(schema) ? Effect.succeed(schema as Schema.Codec<unknown>) : jsonSchemaCodec(schema)
  return codec.pipe(
    Effect.flatMap((decoder) =>
      decoder === undefined
        ? Effect.succeed(input)
        : Schema.decodeUnknownEffect(decoder)(input).pipe(Effect.mapError((error) => invalid(tool, error.message))),
    ),
  )
}

/** A registered tool's result as a cell gets it: its output, encoded, else its content (tools.ts, `cellValue`). */
const registryValue = (tool: RegistryTool, result: ToolResult): Effect.Effect<Json, unknown> => {
  if (result.output === undefined) return cellValue(result)
  const encoded = Schema.isSchema(tool.output)
    ? Schema.encodeUnknownEffect(tool.output as Schema.Codec<unknown, unknown>)(result.output)
    : Effect.succeed(result.output)
  return encoded.pipe(Effect.flatMap((output) => cellValue({ output })))
}

/**
 * A tool's input as JSON Schema, for `tools.docs(id)`: a JSON Schema as it is,
 * an Effect Schema as its document; none for a Standard Schema or one that
 * cannot be written.
 */
export const inputSchemaOf = (schema: unknown): Json | undefined => {
  try {
    const document = Schema.isSchema(schema)
      ? Schema.toJsonSchemaDocument(schema as Schema.Top).schema
      : isStandard(schema) || !isJsonSchema(schema)
        ? undefined
        : schema
    const text = document === undefined ? undefined : JSON.stringify(document)
    return text === undefined ? undefined : (JSON.parse(text) as Json)
  } catch {
    return undefined
  }
}

/** One tool as the worker lists it: its full words in a cell and, when it has one, its input schema. */
const listed = (id: string, description: string, input: unknown): Listing => {
  const schema = inputSchemaOf(input)
  return { id, description: docsOf(id, description), ...(schema === undefined ? {} : { input: schema }) }
}

/** Where a call's newest line of output goes, when the cell asked to hear it. */
const reportOf = (how: Option.Option<How>) => Option.flatMap(how, (told) => Option.fromUndefinedOr(told.report))

/** Before a call runs: where the cell hears its newest line, when the call's output is read where its tool writes it. */
const followed = (follow: Follow, id: string, input: Json, how: Option.Option<How>) =>
  Option.match(Option.flatMap(how, (told) => Option.fromUndefinedOr(told.follow)), {
    onNone: () => Effect.void,
    onSome: (tell) => Effect.flatMap(follow(id, input), (read) => Option.match(read, { onNone: () => Effect.void, onSome: tell })),
  })

/** A cell's tools without the runtime: each registered tool's own `execute`. */
const fromRegistry = (tools: ReadonlyMap<string, RegistryTool>, withheld: ReadonlyArray<Withheld>, journal: Journal, follow: Follow): CellTools => ({
  listing: [...tools.values()].map((tool) => listed(tool.id, tool.description, tool.input)),
  withheld,
  cut: journal.cut,
  settled: journal.settled,
  kept: journal.kept,
  call: (id, input, how) => {
    const tool = tools.get(id)
    if (tool === undefined) return Effect.fail(new CallFailed({ message: notATool(id, tools.keys(), reasonFor(withheld, id)) }))
    return asCallFailed(
      decodeInput(tool, input).pipe(
        Effect.tap(() => followed(follow, id, input, Option.fromUndefinedOr(how))),
        Effect.flatMap((decoded) => journal.around(id, decoded, tool.execute(decoded, reportOf(Option.fromUndefinedOr(how))), how?.handle)),
        Effect.flatMap((result) => registryValue(tool, result)),
      ),
    )
  },
})

/**
 * A runtime call's value for the cell; a second look at running work (../second-look.ts, its result marked
 * `turnEnds: true`) throws its answer instead, so a cell that polls stops there, and marks the kernel call's `mark`
 * so the kernel's own result ends the turn too.
 */
const decodeTurnEnds = Schema.decodeUnknownOption(Schema.Struct({ [TURN_ENDS_KEY]: Schema.Literal(true) }))
const valueOrTurnEnds = (mark: TurnMark) => (result: ToolResult) =>
  Option.match(decodeTurnEnds(result.metadata), {
    onNone: () => cellValue(result),
    onSome: () =>
      Effect.sync(() => {
        mark.ended = true
      }).pipe(Effect.andThen(Effect.fail(new CallFailed({ message: Option.getOrElse(Option.fromNullishOr(textOf(result.content)), () => TURN_ENDS) })))),
  })

/** A cell's tools while the kernel is the runtime: every other tool, run by the registry with its hooks. */
const fromRuntime = (runtime: Runtime, all: ReadonlyArray<Registered & { readonly description: string }>, rules: ReadonlyArray<Rule>, journal: Journal, follow: Follow, mark: TurnMark): CellTools => {
  const tools = reachable(runtime.tools)
  const names = new Set(tools.map((tool) => tool.name))
  // The runtime offers only what the agent may use; the registry's list says which of the rest its rules withhold.
  const withheld = withheldOf(all.filter((tool) => !names.has(tool.id)), rules)
  return {
    listing: tools.map((tool) => listed(tool.name, tool.description, tool.input)),
    withheld,
    cut: journal.cut,
    settled: journal.settled,
    kept: journal.kept,
    call: (id, input, how) => {
      if (!names.has(id)) return Effect.fail(new CallFailed({ message: notATool(id, names, reasonFor(withheld, id)) }))
      return asCallFailed(
        followed(follow, id, input, Option.fromUndefinedOr(how)).pipe(Effect.andThen(journal.around(id, input, runtime.call(id, input), how?.handle)), Effect.flatMap(valueOrTurnEnds(mark))),
      )
    },
  }
}

/** The toolbox over `source`; `journal` records each call a cell makes (../operations.ts). */
export const layer = (source: Source, journal: Journal = silent, follow: Follow = unfollowed, mark: TurnMark = turnMark()) =>
  Layer.succeed(
    Toolbox,
    Toolbox.of({
      reach: (rules) =>
        source._tag === "Runtime"
          ? source.list.pipe(Effect.map((all) => fromRuntime(source.runtime, all, rules, journal, follow, mark)))
          : source.list.pipe(Effect.map((all) => fromRegistry(callable(all, rules), withheldOf(all, rules), journal, follow))),
    }),
  )

/** A registered tool as a cell calls it: its own `execute`, with the kernel call's context. */
const registered = (tool: Tool.Info & { readonly id: string }, context: Tool.Context): RegistryTool => ({
  id: tool.id,
  permission: tool.options?.permission,
  description: tool.description,
  input: tool.input,
  output: tool.output,
  execute: (input, report) =>
    tool.execute(input, Option.match(report, { onNone: () => context, onSome: (tell) => ({ ...context, progress: (update) => tellLast(update, tell) }) })),
})

/** No call's output is read where its tool writes it. */
const unfollowed: Follow = () => Effect.succeedNone

/** A tool's progress that carries its output so far. */
const decodeOutput = Schema.decodeUnknownOption(Schema.Struct({ output: Schema.String }))

/** The newest non-blank line of the `output` a tool's progress carries, told; nothing when it carries none. */
const tellLast = (update: Tool.Metadata, tell: (line: string) => Effect.Effect<void>) =>
  Option.match(
    Option.flatMap(decodeOutput(update), ({ output }) => Arr.findLast(output.split("\n"), (line) => line.trim() !== "")),
    { onNone: () => Effect.void, onSome: (line) => tell(line.trim()) },
  )

/** A kernel call's tools: the runtime's while the kernel is it, else the registry's, each run with the call's context. */
export const forCall = (ctx: Plugin.Context, context: Tool.Context, journal: Journal = silent, follow: Follow = unfollowed, mark: TurnMark = turnMark()) => {
  // Inner tools must not replace the kernel call's own progress.
  const inner: Tool.Context = { ...context, progress: () => Effect.void }
  const list = ctx.tool.list().pipe(Effect.map((tools) => tools.map((tool) => registered(tool, inner))))
  if (context.runtime !== undefined) return layer(Source.Runtime({ runtime: context.runtime, list }), journal, follow, mark)
  return layer(Source.Registry({ list }), journal, follow)
}
