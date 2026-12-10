// A call's tools, both bridges: the Toolbox laws over the registry's tools,
// each run by its own `execute`, and over the runtime, which runs them with
// the registry's hooks; then what only the registry's bridge does.
import { describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { toolboxLaws, type LawTool } from "../laws.ts"
import { Toolbox } from "../service.ts"
import { CallFailed, notATool, WITHHELD } from "../tools.ts"
import * as OpenCodeToolbox from "./toolbox.ts"
import { TURN_ENDS_KEY, turnMark } from "../second-look.ts"
import { silent } from "../operations.ts"

const registryTool = (tool: LawTool): OpenCodeToolbox.RegistryTool => ({
  id: tool.id,
  description: tool.description,
  input: Schema.Json,
  execute: (input) =>
    Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
      Effect.flatMap(tool.answer),
      Effect.mapError((message) => new Error(typeof message === "string" ? message : message.message)),
      Effect.map((output) => ({ output })),
    ),
})

toolboxLaws("the registry's tools", (tools) =>
  OpenCodeToolbox.layer({ _tag: "Registry", list: Effect.succeed(tools.map(registryTool)) }),
)

toolboxLaws("the runtime's tools", (tools) =>
  OpenCodeToolbox.layer({
    _tag: "Runtime",
    runtime: {
      tools: tools.map((tool) => ({ name: tool.id, description: tool.description, input: {} })),
      call: (name, input) => {
        const tool = tools.find((item) => item.id === name)
        return tool === undefined
          ? Effect.fail(new Error(`no tool ${name}`))
          : Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
              Effect.flatMap(tool.answer),
              Effect.mapError((message) => new Error(typeof message === "string" ? message : message.message)),
              Effect.map((output) => ({ output })),
            )
      },
    },
    list: Effect.succeed(tools),
  }),
)

describe("the runtime's bridge and a second look", () => {
  const handle = { id: "sh_1", state: "running", output: "" }
  const ends = "still running; this turn ends here and its end wakes you"
  const results = new Map<string, OpenCodeToolbox.ToolResult>([
    ["shell", { output: handle, content: [{ type: "text", text: ends }], metadata: { [TURN_ENDS_KEY]: true } }],
    // Only `true` ends the turn, as the host reads it: any other value is no mark.
    ["other", { output: handle, metadata: { [TURN_ENDS_KEY]: ends } }],
  ])
  const mark = turnMark()
  const runtime = OpenCodeToolbox.layer(
    OpenCodeToolbox.Source.Runtime({
      runtime: {
        tools: [...results.keys()].map((name) => ({ name, description: name, input: {} })),
        call: (name) => Option.match(Option.fromUndefinedOr(results.get(name)), { onNone: () => Effect.die(`no tool ${name}`), onSome: Effect.succeed }),
      },
      list: Effect.succeed([]),
    }),
    silent,
    () => Effect.succeedNone,
    mark,
  )
  it.effect("a call whose result is marked turnEnds: true throws its answer; any other answers its value", () =>
    Effect.gen(function* () {
      const reached = yield* Toolbox.use((toolbox) => toolbox.reach([]))
      const ended = yield* Effect.flip(reached.call("shell", { action: "check", id: "sh_1" }))
      expect(ended).toBeInstanceOf(CallFailed)
      expect(ended.message).toBe(ends)
      // The kernel call that made it is marked, so its own result ends the turn (cmd/kernel/server.ts `resultOf`).
      expect(mark.ended).toBe(true)
      expect(yield* reached.call("other", { action: "check", id: "sh_1" })).toEqual(handle)
    }).pipe(Effect.provide(runtime)),
  )
})

describe("the registry's bridge", () => {
  test("decodes a call's input against the tool's schema, and leaves out the tools the rules deny", async () => {
    const strict: OpenCodeToolbox.RegistryTool = {
      id: "count",
      description: "counts",
      input: Schema.Struct({ n: Schema.Number }),
      execute: (input) => Effect.succeed({ content: `got ${JSON.stringify(input)}` }),
    }
    const reached = await Effect.runPromise(
      Toolbox.use((toolbox) => toolbox.reach([{ action: "glob", resource: "*", effect: "deny" }])).pipe(
        Effect.provide(
          OpenCodeToolbox.layer({
            _tag: "Registry",
            list: Effect.succeed([strict, { ...strict, id: "glob", description: "finds" }]),
          }),
        ),
      ),
    )
    expect(reached.listing.map((tool) => tool.id)).toEqual(["count"])
    expect(await Effect.runPromise(reached.call("count", { n: 1 }))).toBe('got {"n":1}')
    const invalid = await Effect.runPromise(Effect.flip(reached.call("count", { n: "one" })))
    expect(invalid).toBeInstanceOf(CallFailed)
    expect(invalid.message).toStartWith("Invalid input for count: ")
  })
})

describe("a tool the agent's rules withhold", () => {
  const reason = "Only a root session may. Hand it to your orchestrator."
  const secret = { id: "secret", description: `Keeps it.\n\n${WITHHELD}${reason}`, input: {}, execute: () => Effect.die("not called") }
  const count = { id: "count", description: "counts", input: {}, execute: () => Effect.succeed({ content: "1" }) }
  const rules = [{ action: "secret", resource: "*", effect: "deny" }]
  const told = notATool("secret", ["count"], Option.some(reason))
  const withholds = (source: OpenCodeToolbox.Source) =>
    Effect.gen(function* () {
      const reached = yield* Toolbox.use((toolbox) => toolbox.reach(rules))
      expect(reached.listing.map((tool) => tool.id)).toEqual(["count"])
      expect(reached.withheld).toEqual([{ id: "secret", reason }])
      expect((yield* Effect.flip(reached.call("secret", {}))).message).toBe(told)
    }).pipe(Effect.provide(OpenCodeToolbox.layer(source)))

  it.effect("is withheld with its reason by the registry's bridge, and a call by id answers it", () =>
    withholds(OpenCodeToolbox.Source.Registry({ list: Effect.succeed([count, secret]) })),
  )

  it.effect("is withheld with its reason by the runtime's bridge, which never offered it", () =>
    withholds(
      OpenCodeToolbox.Source.Runtime({
        runtime: { tools: [{ name: "count", description: "counts", input: {} }], call: () => Effect.die("not called") },
        list: Effect.succeed([count, secret]),
      }),
    ),
  )
})

describe("the listing", () => {
  const reach = (source: OpenCodeToolbox.Source) => Effect.runPromise(Toolbox.use((toolbox) => toolbox.reach([])).pipe(Effect.provide(OpenCodeToolbox.layer(source))))

  test("carries each tool's full words in a cell and its input as JSON Schema, for tools.docs", async () => {
    const input = { type: "object", properties: { command: { type: "string" } } }
    const runtime = await reach({
      _tag: "Runtime",
      runtime: { tools: [{ name: "shell", description: "Run a command.", input }], call: () => Effect.die("not called") },
      list: Effect.succeed([{ id: "shell", description: "Run a command." }]),
    })
    expect(runtime.listing[0]?.input).toEqual(input)
    expect(runtime.listing[0]?.description).toStartWith("Run a command.\n\nIn a cell, `tools.shell({ command,")
    const registry = await reach({
      _tag: "Registry",
      list: Effect.succeed([{ id: "count", description: "counts", input: Schema.Struct({ n: Schema.String }), execute: () => Effect.die("not called") }]),
    })
    expect(registry.listing[0]).toMatchObject({ id: "count", description: "counts", input: { type: "object", properties: { n: { type: "string" } } } })
  })

  test("leaves the input out when the schema cannot be written as JSON Schema", () => {
    expect(OpenCodeToolbox.inputSchemaOf({ "~standard": { validate: () => ({}) } })).toBeUndefined()
    expect(OpenCodeToolbox.inputSchemaOf("not a schema")).toBeUndefined()
  })
})
