// Cells over the kernel: an agy worker's tool call runs the `kernel` tool in
// the worker's own child session, so its bindings persist per worker and its
// tools act there. The host offers no way to run a tool for a session outside
// a model's turn with its hooks applied, so the cell is given a runtime of our
// own (`Tool.Context.runtime`): each tool the cell calls is decoded against
// its input schema, refused during the Sabbath, and judged by the guard (its
// `judge` RPC, @dotfiles/opencode-guard/judge) as the guard's own hook judges
// a model's call; then the tool runs.
import { Agent, type Plugin, Tool } from "@opencode/plugin/effect"
import { Clock, Effect, Layer, Match, Option, Ref, Schema } from "effect"
import { rest, type Place } from "@dotfiles/decider/sabbath"
import { GUARD, type Judge, Judged } from "@dotfiles/opencode-guard/judge"
import { Cells } from "../service.ts"

/** The kernel tool's name. */
export const KERNEL = "kernel"
/** Tools a worker's cell does not reach: the kernel itself, and starting more agy workers. */
const UNREACHED: ReadonlySet<string> = new Set([KERNEL, "acp_agent"])
/** The agent a worker's tool calls run as: orchestrate's lean worker. */
const WORKER = Agent.ID.make("worker")
/** What a cell call answers during the Sabbath. */
export const SABBATH_WORDS = "It is the Sabbath; no agent works until it ends. Stop now and end your turn."

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const MessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))
const decodeJudged = Schema.decodeUnknownOption(Judged)
const encodeOutput = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

type Listed = Effect.Success<ReturnType<Plugin.Context["tool"]["list"]>>[number]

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

export const layer = (ctx: Plugin.Context, place: Place) =>
  Layer.succeed(
    Cells,
    Cells.of({
      run: Effect.fn("AcpCells.run")(function* (sessionID: string, code: string) {
        const tools = yield* ctx.tool.list()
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
        const judge = (asked: Judge) =>
          Effect.gen(function* () {
            if (rest(yield* Clock.currentTimeMillis, place).on) return yield* new Tool.Error({ message: SABBATH_WORDS })
            // A guard that is not loaded answers nothing within the bound, and the call runs as it would without the guard.
            const said = yield* Effect.suspend(() => ctx.rpc(GUARD).judge(asked)).pipe(
              Effect.timeoutOption("5 seconds"),
              Effect.map(Option.getOrElse(() => ({}))),
              Effect.catchCause(() => Effect.succeed({})),
            )
            const refused = Option.flatMap(decodeJudged(said), (judged) => Option.fromUndefinedOr(judged.refused))
            if (Option.isSome(refused)) return yield* new Tool.Error({ message: refused.value })
          })
        const decodeFor = (tool: Listed, name: string, input: Judge["input"]) =>
          Option.match(Option.liftPredicate(tool.input, isCodec), {
            onNone: () => Effect.succeed(input),
            onSome: (schema) =>
              Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError((error) => new Tool.Error({ message: `Invalid input for ${name}: ${error.message}` }))),
          })
        const call: Tool.Runtime["call"] = (name, input) =>
          Effect.gen(function* () {
            const tool = Option.filter(Option.fromUndefinedOr(byName.get(name)), () => !UNREACHED.has(name))
            if (Option.isNone(tool)) return yield* new Tool.Error({ message: `No tool named "${name}" is available to this cell.` })
            const decoded = yield* decodeFor(tool.value, name, input)
            yield* judge({ sessionID, tool: name, input: decoded })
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
