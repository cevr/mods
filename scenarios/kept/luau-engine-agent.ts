// The kernel's engine chosen per session by its agent, end to end on the scratch server (Knobs.kernel `luau-agent`):
// the kernel option `engines` maps the agent `luau` to Luau, the contract's line-JSON fake as its worker, and leaves
// every other agent on Bun. On one server, a session of the `luau` agent runs a cell in Luau (the fake's JSON steps)
// and its model reads the Luau description, while a session of the everyday agent beside it runs TypeScript on Bun and
// its model reads the kernel tool, description and input, byte for byte as a server without the map offers it.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import { context, kernelCall, prompt, session, SIM, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, LUAU_AGENT, type Server } from "../runner/server.ts"

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A kernel call of the context that ended: completed, its content; or an error, its message. */
const Ended = Schema.Union([
  Schema.Struct({ name: Schema.Literal("kernel"), state: Schema.Struct({ status: Schema.Literal("completed"), content: Schema.Array(Schema.Unknown) }) }),
  Schema.Struct({ name: Schema.Literal("kernel"), state: Schema.Struct({ status: Schema.Literal("error"), error: Schema.Struct({ message: Schema.String }) }) }),
])
const decodeEnded = Schema.decodeUnknownOption(Ended)
const isText = Schema.is(Schema.Struct({ text: Schema.String }))
const decodeParts = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const decodeContext = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ content: Schema.optional(Schema.Unknown) })) })))

/** Every kernel call of the context that ended, oldest first: its text, or the error's message. */
const endedCalls = (text: string) =>
  Option.match(decodeContext(text), { onNone: () => [], onSome: (each) => each.data })
    .flatMap((message) => Option.getOrElse(decodeParts(message.content), () => []))
    .flatMap((part) => Option.toArray(decodeEnded(part)))
    .map((part) =>
      Match.value(part.state).pipe(
        Match.when({ status: "completed" }, (state) => ({ ok: true, text: state.content.filter(isText).map((each) => each.text).join("") })),
        Match.when({ status: "error" }, (state) => ({ ok: false, text: state.error.message })),
        Match.exhaustive,
      ),
    )

/** Runs one kernel call of `code` in session `id` and answers how it ended, once the turn is over. */
const run = (server: Server, id: string, code: string) =>
  Effect.gen(function* () {
    const before = endedCalls(yield* context(server, id)).length
    yield* prompt(server, id, `${kernelCall(code)}\nverify: say done`)
    const seen = yield* until(context(server, id), (text) => endedCalls(text).length > before, 60_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(id), 60_000)
    return Option.getOrElse(Arr.get(endedCalls(seen.value), before), () => ({ ok: false, text: "(no answer)" }))
  })

/** The kernel tool of a model request body, as the scripted model's OpenAI-compatible API receives it: name, description and input. */
const Body = Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.Struct({ function: Schema.Struct({ name: Schema.String, description: Schema.String, parameters: Schema.Unknown }) })) }))
const decodeBody = Schema.decodeUnknownOption(Body)
const kernelTools = (bodies: ReadonlyArray<string>, marker: string) =>
  bodies
    .filter((body) => body.includes(marker))
    .flatMap((body) => Option.toArray(decodeBody(body)))
    .flatMap((body) => body.tools.filter((tool) => tool.function.name === "kernel").map((tool) => encode(tool.function)))

const LUAU_CELL = encode([{ print: "hello from luau" }, { show: 42 }])
/** The Bun cells; each session's requests are told apart by the code its prompt carries. */
const BUN_BEFORE = "const before = 40; before + 2"
const BUN_CELL = "const x = 40; x + 2"

export const luauEngineAgent: Scenario = {
  name: "luau-engine-agent",
  covers: ["mods/kernel/", "cmd/kernel/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    return yield* Effect.gen(function* () {
      // Without the map: the everyday agent's kernel tool, as the model reads it.
      yield* server.restart(DEFAULT_KNOBS)
      const plain = yield* session(server)
      const before = yield* run(server, plain, BUN_BEFORE)
      const unmapped = kernelTools(yield* server.requests, "const before = 40")
      // With the map: one server, two sessions, one per engine.
      yield* server.restart({ ...DEFAULT_KNOBS, kernel: "luau-agent" })
      const luau = yield* session(server, SIM, LUAU_AGENT)
      const everyday = yield* session(server)
      const printed = yield* run(server, luau, LUAU_CELL)
      const added = yield* run(server, everyday, BUN_CELL)
      const requests = yield* server.requests
      const luauTools = kernelTools(requests, "hello from luau")
      const bunTools = kernelTools(requests, "const x = 40")
      return outcomeOf([
        [before.ok && before.text === "42", `without the map a Bun cell runs (${encode(before)})`],
        [printed.ok && printed.text === "hello from luau\n42", `the luau agent's session runs a Luau cell (${encode(printed)})`],
        [added.ok && added.text === "42", `the everyday agent's session beside it runs TypeScript on Bun (${encode(added)})`],
        [luauTools.length > 0 && luauTools.every((tool) => tool.includes("Run Luau in a persistent kernel") && tool.includes("Luau to run at the kernel's top level")), `the luau session's model reads the Luau description and input (${luauTools.length} requests)`],
        [bunTools.length > 0 && bunTools.every((tool) => !tool.includes("Run Luau")), `the everyday session's model reads no Luau words (${bunTools.length} requests)`],
        [unmapped.length > 0 && bunTools.every((tool) => tool === unmapped[0]), `the everyday session's kernel tool is byte for byte the one a server without the map offers (${unmapped.length} before, ${bunTools.length} after)`],
      ])
    }).pipe(Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
  }),
}
