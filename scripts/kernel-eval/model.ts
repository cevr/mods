// The model an episode talks to: Opus through the pool as memory-eval sends it (scripts/memory-eval/api.ts `create`,
// effort medium), or the scripted fake of the dry mode, which plays each task's cells from fake/<task>.<engine>.txt in
// order and reads none of the answers.
import { Data, Effect, FileSystem, Match, Option, Path } from "effect"
import { type Block, CapReached, create, emptyUsage, type Ledger, type Message, type Usage } from "../memory-eval/api.ts"
import { PoolLimit } from "../memory-eval/pool.ts"

/** A request: the system text, the tools offered, the conversation, and the pool session it is pinned to. */
export interface Request {
  readonly system: string
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description: string; readonly input_schema: unknown }>
  readonly messages: ReadonlyArray<Message>
  readonly session: string
}

export interface Reply {
  readonly content: ReadonlyArray<Block>
  readonly usage: Usage
}

/** A request that did not get a reply; `halt` when the whole run must stop (the cap is spent, the pool says wait). */
export class ModelFailed extends Data.TaggedError("ModelFailed")<{ readonly message: string; readonly halt: boolean }> {}

export interface Model {
  readonly name: string
  readonly next: (request: Request) => Effect.Effect<Reply, ModelFailed>
}

/** The most output one reply may have, thinking included. */
const MAX_TOKENS = 16_000

/** Opus (or whatever MODEL names) through the run's transport, every request charged to `ledger`. */
export const realModel = (name: string, ledger: Ledger): Model => ({
  name,
  next: (request) =>
    Effect.tryPromise({
      try: () =>
        create(ledger, {
          system: [{ type: "text", text: request.system }],
          tools: request.tools,
          messages: request.messages,
          maxTokens: MAX_TOKENS,
          session: request.session,
          effort: "medium",
        }),
      catch: (cause) =>
        new ModelFailed({
          message: Match.value(cause).pipe(
            Match.when(Match.instanceOf(Error), (error) => error.message),
            Match.orElse(() => String(cause)),
          ),
          halt: cause instanceof CapReached || cause instanceof PoolLimit,
        }),
    }).pipe(Effect.map((response) => ({ content: response.content, usage: response.usage }))),
})

/** One owner turn of a fake script: the cells it runs in order, then what it says. */
export interface ScriptTurn {
  readonly cells: ReadonlyArray<string>
  readonly say: string
}

/**
 * A script's text: `=== turn` opens a turn, `--- cell` a cell, `--- say` the turn's last words; the lines under a
 * marker are its text.
 */
export const parseScript = (text: string): ReadonlyArray<ScriptTurn> =>
  text
    .split(/^=== turn\n/m)
    .filter((part) => part.trim() !== "")
    .map((part) => {
      const pieces = part.split(/^--- (cell|say)\n/m).slice(1)
      const pairs = Array.from({ length: pieces.length / 2 }, (_, index) => ({ kind: pieces[index * 2], body: (pieces[index * 2 + 1] ?? "").replace(/\n+$/, "") }))
      return {
        cells: pairs.flatMap((pair) => Match.value(pair.kind).pipe(Match.when("cell", () => [pair.body]), Match.orElse(() => []))),
        say: pairs.flatMap((pair) => Match.value(pair.kind).pipe(Match.when("say", () => [pair.body]), Match.orElse(() => []))).join("\n"),
      }
    })

const isOwnerTurn = (message: Message): boolean => message.role === "user" && Array.isArray(message.content) && message.content.some((block) => block.type === "text")

/** Where the conversation stands: the owner's turn (from 0) and how many replies that turn has had. */
export interface Position {
  readonly turn: number
  readonly step: number
}

export const positionOf = (messages: ReadonlyArray<Message>): Position => {
  const turn = messages.filter(isOwnerTurn).length - 1
  const last = messages.findLastIndex(isOwnerTurn)
  return { turn, step: messages.slice(last + 1).filter((message) => message.role === "assistant").length }
}

/** The fake: the script's next cell as a kernel call, or the turn's words once its cells are spent. */
export const scriptedModel = (script: ReadonlyArray<ScriptTurn>): Model => ({
  name: "fake (scripted)",
  next: (request) =>
    Effect.sync(() => {
      const { turn, step } = positionOf(request.messages)
      const current = Option.fromUndefinedOr(script[turn])
      const cell = Option.flatMap(current, (each) => Option.fromUndefinedOr(each.cells[step]))
      const content: ReadonlyArray<Block> = Option.match(cell, {
        onSome: (code) => [{ type: "tool_use", id: `toolu_${turn}_${step}`, name: "kernel", input: { code, description: "Run a scripted cell" } }],
        onNone: () => [{ type: "text", text: Option.getOrElse(Option.map(current, (each) => each.say), () => "Done.") }],
      })
      return { content, usage: emptyUsage() }
    }),
})

/** The fake for `task` on `engine`, its script read from fake/. */
export const loadScript = Effect.fn("kernelEval.loadScript")(function* (task: string, engine: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(yield* path.fromFileUrl(new URL("./fake", import.meta.url)), `${task}.${engine}.txt`)
  return scriptedModel(parseScript(yield* fs.readFileString(file)))
})
