// Cells over the kernel: an agy worker's tool call runs the `kernel` tool in
// the worker's own child session, so its bindings persist per worker and its
// tools act there. The host offers no way to run a tool for a session outside
// a model's turn with its hooks applied, so the cell is given a runtime of our
// own (`Tool.Context.runtime`): each tool the cell calls is decoded against
// its input schema and refused during the Sabbath; then the tool runs.
import { Agent, type Plugin, Tool } from "@opencode/plugin/effect"
import { Clock, Effect, Layer, Match, Option, Predicate, Ref, Schema } from "effect"
import { boxedRefusal } from "../../box/route.ts"
import { PLACED_KEY } from "../../kernel/worker/place.ts"
import { currentPlace, rest, type Place } from "@dotfiles/decider/sabbath"
import { Cells } from "../service.ts"

/** The kernel tool's name. */
export const KERNEL = "kernel"
/** The tool a worker's cell does not reach: the kernel itself. */
const UNREACHED: ReadonlySet<string> = new Set([KERNEL])
/** The agent a worker's tool calls run as: orchestrate's lean worker. */
const WORKER = Agent.ID.make("worker")
/** What a cell call answers during the Sabbath. */
export const SABBATH_WORDS = "It is the Sabbath; no agent works until it ends. Stop now and end your turn."

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const MessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))
const encodeOutput = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** A tool as the host lists it. */
export type Listed = Effect.Success<ReturnType<Plugin.Context["tool"]["list"]>>[number]

/** What a cell needs of the host: its tools, and whether a worker's session is placed in a box. */
export interface Host {
  readonly tools: Effect.Effect<ReadonlyArray<Listed>>
  readonly placed: (sessionID: string) => Effect.Effect<boolean>
}

/** A tool's input schema as the host decodes it: an Effect schema needing no services (the host's tools take none). */
const isCodec = (input: Listed["input"]): input is Schema.Codec<unknown, unknown> => Schema.isSchema(input)

/** A tool's input as JSON Schema, for the cell's listing; an empty object when it has none to give. */
const jsonInput = (input: Listed["input"]) =>
  Option.liftPredicate(input, Schema.isSchema).pipe(
    Option.flatMap((schema) => Option.liftThrowable(() => Schema.toJsonSchemaDocument(schema).schema)()),
    Option.getOrElse(() => ({})),
  )

/** A result's text: its content's text parts, else its output as JSON. */
export const textOf = (result: Tool.Result): string =>
  Match.value(result.content).pipe(
    Match.when(Match.string, (text) => text),
    Match.when(Match.undefined, () => Option.getOrElse(encodeOutput(result.output), () => "")),
    Match.orElse((parts) =>
      parts
        .flatMap((part) =>
          Match.value(part).pipe(
            Match.when({ type: "text" }, (said) => [said.text]),
            Match.orElse(() => []),
          ),
        )
        .join("\n"),
    ),
  )

/** The host's tools, and whether a session is placed (its metadata's PLACED_KEY, set by cmd/box before it runs). */
export const hostOf = (ctx: Plugin.Context): Host => ({
  tools: ctx.tool.list(),
  placed: (sessionID) =>
    Effect.suspend(() => ctx.session.get({ sessionID: SessionID.make(sessionID) })).pipe(
      Effect.map((found) => Predicate.hasProperty(Option.getOrElse(Option.fromUndefinedOr(found.metadata), () => ({})), PLACED_KEY)),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
})

export const layer = (ctx: Plugin.Context, place?: Place) => layerOver(hostOf(ctx), place)

/** Cells over `host`. */
export const layerOver = (host: Host, place?: Place) =>
  Layer.succeed(
    Cells,
    Cells.of({
      run: Effect.fn("AcpCells.run")(function* (sessionID: string, code: string) {
        const tools = yield* host.tools
        const byName = new Map(tools.map((tool): readonly [string, Listed] => [tool.id, tool]))
        const kernel = Option.fromUndefinedOr(byName.get(KERNEL))
        if (Option.isNone(kernel)) return { ok: false, text: "The kernel is not loaded on this server, so the cell cannot run." }
        const calls = yield* Ref.make(0)
        const callID = Ref.updateAndGet(calls, (n) => n + 1).pipe(Effect.map((n) => Tool.CallID.make(`call_acp_${sessionID}_${n}`)))
        const base = {
          sessionID: SessionID.make(sessionID),
          agent: WORKER,
          messageID: MessageID.make(`msg_acp_${sessionID}`),
          progress: () => Effect.void,
        }
        const sabbath = Effect.gen(function* () {
          if (rest(yield* Clock.currentTimeMillis, place ?? currentPlace()).on) return yield* new Tool.Error({ message: SABBATH_WORDS })
        })
        const decodeFor = (tool: Listed, name: string, input: Parameters<Tool.Runtime["call"]>[1]) =>
          Option.match(Option.liftPredicate(tool.input, isCodec), {
            onNone: () => Effect.succeed(input),
            onSome: (schema) =>
              Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError((error) => new Tool.Error({ message: `Invalid input for ${name}: ${error.message}` }))),
          })
        // A boxed worker (its session placed in a box, cmd/box): its cell runs in its box (the kernel's place), and the
        // tools it calls here are held to the box's law, as the host's execute.before holds a boxed child's own calls.
        const boxed = yield* host.placed(sessionID)
        const call: Tool.Runtime["call"] = (name, input) =>
          Effect.gen(function* () {
            const tool = Option.filter(Option.fromUndefinedOr(byName.get(name)), () => !UNREACHED.has(name))
            if (Option.isNone(tool)) return yield* new Tool.Error({ message: `No tool named "${name}" is available to this cell.` })
            const refused = Option.flatMap(Option.liftPredicate(name, () => boxed), (named) => boxedRefusal(named, Option.some(tool.value.execute)))
            if (Option.isSome(refused)) return yield* new Tool.Error({ message: refused.value })
            const decoded = yield* decodeFor(tool.value, name, input)
            yield* sabbath
            return yield* tool.value.execute(decoded, { ...base, id: yield* callID, tool: { call } })
          }).pipe(
            // The tool's own words say little ("Unable to write"); the error under it says why (a permission it lacks).
            Effect.mapError((failed) => new Tool.Error({ message: Option.match(Option.fromUndefinedOr(failed.error), { onNone: () => failed.message, onSome: (under) => `${failed.message}: ${String(under)}` }) })),
          )
        const runtime: Tool.Runtime = {
          tools: tools.filter((tool) => !UNREACHED.has(tool.id)).map((tool) => ({ name: tool.id, description: tool.description, input: jsonInput(tool.input) })),
          call,
        }
        return yield* kernel.value.execute({ code }, { ...base, id: yield* callID, tool: { call }, runtime }).pipe(
          // The kernel's metadata (its calls, its cut) goes with the answer: the cell's call in the transcript shows it.
          Effect.map((result) => ({ ok: true, text: textOf(result), ...Option.match(Option.fromUndefinedOr(result.metadata), { onNone: () => ({}), onSome: (metadata) => ({ metadata }) }) })),
          Effect.catch((error) => Effect.succeed({ ok: false, text: error.message })),
        )
      }),
    }),
  )