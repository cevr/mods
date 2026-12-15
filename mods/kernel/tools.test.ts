// The tools a cell reaches, as values: which ones its rules leave it, how the
// model reads them, and what a tool's result is to the cell.
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option, Order } from "effect"
import type { Json } from "./frame.ts"
import { orchestratorTools, workerTools } from "./orchestrator-catalog.fixture.ts"
import { firstSentence } from "./summary.ts"
import { callable, catalog, cellValue, docsOf, IN_A_CELL, pathOf, type Reached, contentValue, IMAGE_NOTE, notATool, plain, WITHHELD, withheldOf, reachable, textOf, typeOf, actionDenied, withoutImages } from "./tools.ts"

describe("actionDenied", () => {
  test("a blanket rule decides; a later allow or ask for some resources reopens the action", () => {
    expect(actionDenied("execute", [{ action: "execute", resource: "*", effect: "deny" }])).toBe(true)
    expect(actionDenied("execute", [{ action: "*", resource: "*", effect: "deny" }, { action: "execute", resource: "*", effect: "allow" }])).toBe(false)
    expect(actionDenied("shell", [{ action: "shell", resource: "rm *", effect: "deny" }])).toBe(false)
    expect(actionDenied("edit", [{ action: "*", resource: "*", effect: "deny" }, { action: "edit", resource: "src/*", effect: "allow" }])).toBe(false)
    expect(actionDenied("edit", [])).toBe(false)
  })

  test("a later narrow deny keeps a blanket deny, as the fork's PermissionPolicy.isActionDenied does", () => {
    expect(actionDenied("shell", [{ action: "*", resource: "*", effect: "deny" }, { action: "shell", resource: "rm *", effect: "deny" }])).toBe(true)
  })

  test("`**` and `* *` are blanket resources too", () => {
    expect(actionDenied("read", [{ action: "read", resource: "**", effect: "deny" }])).toBe(true)
    expect(actionDenied("read", [{ action: "read", resource: "* *", effect: "deny" }])).toBe(true)
  })
})

describe("callable", () => {
  test("leaves out the code tools, the hooked tools and those the rules deny, by their permission", () => {
    const tools = [{ id: "read" }, { id: "kernel" }, { id: "execute" }, { id: "subagent" }, { id: "shell" }, { id: "bash" }, { id: "edit" }, { id: "write", permission: "edit" }]
    expect([...callable(tools, []).keys()]).toEqual(["read", "edit", "write"])
    expect([...callable(tools, [{ action: "edit", resource: "*", effect: "deny" }]).keys()]).toEqual(["read"])
  })
})

describe("reachable", () => {
  test("is every runtime tool but the code tools, subagent included", () => {
    const tools = ["read", "subagent", "kernel", "execute"].map((name) => ({ name, description: name, input: {} }))
    expect(reachable(tools).map((tool) => tool.name)).toEqual(["read", "subagent"])
  })
})

describe("notATool", () => {
  test("names the tools there are, sorted, or none", () => {
    expect(notATool("kernel", ["tools.read", "tools.edit"])).toBe("kernel is not a tool here. Tools: tools.edit, tools.read")
    expect(notATool("kernel", [])).toBe("kernel is not a tool here. Tools: none")
  })

  test("gives a withheld tool's stated reason", () => {
    expect(notATool("secret", ["read"], Option.some("Only a root session may."))).toBe("secret is not offered to this agent: Only a root session may. Tools: read")
  })
})

describe("withheldOf", () => {
  const tools = [
    { id: "secret", description: `Keeps it.\n\n${WITHHELD}Only a root session may. Hand it to your orchestrator.` },
    { id: "plain", description: "Says nothing of who may call it." },
    { id: "open", description: `Anyone.\n\n${WITHHELD}Never mind.` },
  ]
  test("is each tool the rules deny that states why, with that reason", () => {
    const rules = [{ action: "*", resource: "*", effect: "deny" }, { action: "open", resource: "*", effect: "allow" }]
    expect(withheldOf(tools, rules)).toEqual([{ id: "secret", reason: "Only a root session may. Hand it to your orchestrator." }])
    expect(withheldOf(tools, [])).toEqual([])
  })
})

describe("the catalog", () => {
  test("lists each tool the kernel reaches on one line, sorted, with its input and first sentence, quoting a name that is not an identifier", () => {
    const text = catalog([
      { name: "read", description: "Read a file. Details the docs give.\n\nMore.", input: { type: "object", properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
      { name: "mcp-search", description: "Search", input: { type: "object", properties: { mode: { enum: ["a", "b"] } } } },
      { name: "kernel", description: "itself", input: {} },
    ])
    expect(text).toBe('- tools["mcp-search"](input: { mode?: "a" | "b" }): Search\n- tools.read(input: { path: string, limit?: number }): Read a file.')
  })

  test("gives the shell tool its input and line in a cell; its docs carry the handle's note", () => {
    const text = catalog([{ name: "shell", description: "Execute a shell command and return its handle.", input: { type: "object", properties: { action: { enum: ["run", "kill"] } } } }])
    expect(text).toBe(
      "- tools.shell(input: { command: string, workdir?: string, timeout?: number, description?: string, background?: boolean, detached?: boolean }): Runs a command and resolves to a live handle whose methods (.wait, .kill, .refresh, .read) act on that shell.",
    )
    const docs = docsOf("shell", "Execute a shell command and return its handle.")
    expect(docs).toContain("Execute a shell command and return its handle.\n\nIn a cell, `tools.shell({ command,")
    expect(docs).toContain("`await tools.shell.handle(id)`")
    expect(docs).toContain("The tool's other actions (check, wait, kill, list) are these methods in a cell")
    expect(docs).toContain("In a subagent, `detached: true` (with `background: true`) starts a command that neither holds its report back nor is ended with it.")
    expect(docsOf("read", " Read a file. ")).toBe("Read a file.")
  })

  test("gives the subagent tool its input and a line that names its handle; its docs carry the handle's methods and re-attach", () => {
    const text = catalog([{ name: "subagent", description: "Start a subagent.", input: { type: "object", properties: { background: { type: "boolean" } } } }])
    expect(text).toBe(
      "- tools.subagent(input: { agent: string, description: string, prompt: string, model?: string, sessionID?: string }): Starts a subagent in the background and resolves to a live handle whose methods (.stop, .read, .refresh) act on it; its report arrives as your next message when it finishes.",
    )
    const docs = docsOf("subagent", "Start a subagent.")
    expect(docs).toContain("Start a subagent.\n\nIn a cell, `tools.subagent({ agent,")
    expect(docs).toContain("`.stop()`")
    expect(docs).toContain("`await tools.subagent.handle(sessionID)` rebuilds a handle after restart")
  })

  test("reads unions, arrays, constants and nullable types; deep objects stay `object`", () => {
    expect(typeOf({ anyOf: [{ type: "string" }, { const: 1 }] })).toBe('string | 1')
    expect(typeOf({ type: "array", items: { type: ["number", "null"] } })).toBe("number[]")
    expect(typeOf({ type: "object", properties: {} })).toBe("{}")
    const deep = { type: "object", properties: { a: { type: "object", properties: { b: { type: "object", properties: { c: { type: "object", properties: { d: {} } } } } } } } }
    expect(typeOf(deep)).toBe("{ a?: { b?: { c?: object } } }")
    expect(typeOf("not a schema")).toBe("unknown")
  })
})

describe("a tool's result to a cell", () => {
  test("is its text parts joined, else null", () => {
    expect(textOf("done")).toBe("done")
    expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\nb")
    expect(textOf([{ type: "image" }])).toBeNull()
    expect(textOf(undefined)).toBeNull()
  })

  test("is plain data: undefined fields dropped, what JSON cannot write null, and a value it refuses a failed call", () => {
    expect(Effect.runSync(plain({ a: 1, b: undefined, when: new Date(0) }))).toEqual({ a: 1, when: "1970-01-01T00:00:00.000Z" })
    expect(Effect.runSync(plain(undefined))).toBeNull()
    const refused = Effect.runSyncExit(plain(1n))
    expect(Exit.isFailure(refused) && refused.cause.reasons.some((reason) => reason._tag === "Fail" && reason.error._tag === "CallFailed")).toBe(true)
  })
})

describe("an image in a tool's result", () => {
  const marker = (name?: string) => ({ type: "image", mime: "image/png", ...(name === undefined ? {} : { name }), note: IMAGE_NOTE })

  test("is a marker at any depth of an output: base64 content or a data URI, named by its name or file URL", () => {
    expect(
      withoutImages({
        page: { type: "file", mime: "image/png", encoding: "base64", content: "AAAA", uri: "file:///w/a.png" },
        list: [{ type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA", name: "b.png" }],
        inline: { mime: "image/png", uri: "data:image/png;base64,AAAA" },
      }),
    ).toEqual({ page: marker("/w/a.png"), list: [marker("b.png")], inline: marker() })
  })

  test("leaves text, a linked image and a non-image file alone", () => {
    const kept: Json = [
      { type: "file", mime: "text/plain", encoding: "base64", content: "AAAA" },
      { type: "file", mime: "image/png", uri: "https://example.com/a.png" },
      { mime: "image/png", encoding: "utf8", content: "not base64" },
      "image/png",
    ]
    expect(withoutImages(kept)).toEqual(kept)
  })

  test("in a result without an output turns its content into a list; without an image the text stays as it was", () => {
    expect(contentValue([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb")
    expect(contentValue("plain")).toBe("plain")
    expect(contentValue(undefined)).toBeNull()
    expect(
      contentValue([
        { type: "text", text: "Image read successfully" },
        { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA", name: "shot.png" },
        { type: "file", mime: "application/pdf", uri: "data:application/pdf;base64,AAAA", name: "doc.pdf" },
      ]),
    ).toEqual([
      { type: "text", text: "Image read successfully" },
      { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA", name: "shot.png" },
      { type: "file", mime: "application/pdf", name: "doc.pdf" },
    ])
  })

  test("reaches the cell as its marker, from the output or the content", async () => {
    const image = { type: "file", mime: "image/png", uri: "data:image/png;base64,AAAA", name: "shot.png" }
    expect(await Effect.runPromise(cellValue({ output: image }))).toEqual(marker("shot.png"))
    expect(await Effect.runPromise(cellValue({ content: [{ type: "text", text: "read" }, image] }))).toEqual([
      { type: "text", text: "read" },
      marker("shot.png"),
    ])
  })
})

describe("the folded catalog", () => {
  /** The catalog as the base wrote it: one line per tool, sorted by name. */
  const unfolded = (tools: ReadonlyArray<Reached>) =>
    [...reachable(tools)]
      .sort(Order.mapInput(Order.String, (tool: Reached) => tool.name))
      .map((tool) => `- ${pathOf(tool.name)}(input: ${IN_A_CELL[tool.name]?.input ?? typeOf(tool.input)}): ${IN_A_CELL[tool.name]?.line ?? firstSentence(tool.description)}`)
      .join("\n")
  const count = (prefix: string) => orchestratorTools.filter((tool) => tool.name.startsWith(`${prefix}_`)).length

  test("gives each folded namespace one line naming it, its tool count and tools.docs.search, and no line per tool", () => {
    const lines = catalog(orchestratorTools).split("\n")
    for (const namespace of ["browse", "fal", "lab"]) {
      const mine = lines.filter((line) => line.includes(`tools.${namespace}_`))
      expect(mine).toHaveLength(1)
      expect(mine[0]).toContain(`tools.${namespace}_*`)
      expect(mine[0]).toContain(`${count(namespace)} tools`)
      expect(mine[0]).toContain("tools.docs.search")
    }
    expect(count("browse")).toBe(40)
    expect(count("fal")).toBe(46)
    expect(count("lab")).toBe(33)
  })

  test("is the same bytes for the same tools, in any order", () => {
    const text = catalog(orchestratorTools)
    expect(catalog(orchestratorTools)).toBe(text)
    expect(catalog([...orchestratorTools].reverse())).toBe(text)
  })

  test("leaves a worker's catalog, which has no folded namespace, as the base wrote it", () => {
    expect(catalog(workerTools)).toBe(unfolded(workerTools))
    expect(catalog(workerTools).split("\n")).toHaveLength(workerTools.length)
  })

  // The riff of 2026-12-13 counted 25 inline tools with no call in 30,480 turns: opencode_list_mcp_*, opencode_session_*,
  // leaf_review_*, the media tools and a set of seldom-used ones. Each folds into one line; each stays named there.
  const UNUSED = [
    "opencode_list_mcp_resources",
    "opencode_list_mcp_prompts",
    "opencode_session_move",
    "opencode_session_rename",
    "leaf_review_changes",
    "leaf_review_plan",
    "generate_image",
    "generate_video",
    "image",
    "glob",
    "grep",
    "memory_forget",
    "pane_agent",
    "pool_push",
    "classify",
    "follow_up",
    "model_next",
    "pr",
    "question",
    "sessions_retention",
    "shared",
    "wake_check",
    "wake_fire",
    // Never called in 36,731 turns (riff 2026-12-15).
    "opencode_read_mcp_resource",
    "sessions_read",
    "sessions_search",
    "webfetch",
  ]
  const withUnused: ReadonlyArray<Reached> = [
    ...orchestratorTools,
    ...UNUSED.flatMap((name) =>
      [{ name, description: `The ${name} tool. It does one thing.`, input: { type: "object", properties: { target: { type: "string" } } } }].filter(() => !orchestratorTools.some((tool) => tool.name === name)),
    ),
  ]

  test("folds each tool unused in a day of 30,480 turns: no line of its own, still named, the catalog shorter", () => {
    const text = catalog(withUnused)
    const lines = text.split("\n")
    for (const name of UNUSED) {
      expect(lines.filter((line) => line.startsWith(`- tools.${name}(`))).toEqual([])
      const named = (line: string) =>
        (line.startsWith("- tools.{") && line.slice(9, line.indexOf("}")).split(", ").includes(name)) || (/^- tools\.[a-z_]+_\* /.test(line) && name.startsWith(line.slice(8, line.indexOf("*"))))
      expect(lines.filter(named)).toHaveLength(1)
    }
    // Every tool not folded keeps its own line.
    for (const tool of reachable(withUnused).filter((each) => !UNUSED.includes(each.name) && !/^(browse|fal|lab)_/.test(each.name))) expect(lines.some((line) => line.startsWith(`- ${pathOf(tool.name)}(`))).toBe(true)
    const own = unfolded(withUnused.filter((tool) => UNUSED.includes(tool.name))).length
    const folds = lines.filter((line) => line.startsWith("- tools.{") || /^- tools\.(leaf_review|opencode_list_mcp|opencode_session)_\* /.test(line)).join("\n").length
    expect(folds).toBeLessThan(own / 2)
  })

  test("makes the orchestrator's catalog at least 40% shorter than the base's on the same tools", () => {
    const base = unfolded(orchestratorTools).length
    const head = catalog(orchestratorTools).length
    expect(head).toBeLessThanOrEqual(base * 0.6)
  })
})
