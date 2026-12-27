// The kernel tool's description, as the model reads it.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { description, KernelInput } from "./description.ts"
import { Engine } from "./engine.ts"
import { IMAGE_NOTE } from "./tools.ts"

describe("the input", () => {
  const decode = Schema.decodeUnknownSync(KernelInput)

  test("takes a short description of what the cell does", () => {
    expect(decode({ code: "1", description: "Merge the skill-dollar worker" })).toEqual({
      code: "1",
      description: "Merge the skill-dollar worker",
    })
  })

  test("decodes a call made before the description existed", () => {
    expect(decode({ code: "await tools.shell({ command: 'ls' })", reset: true })).toEqual({
      code: "await tools.shell({ command: 'ls' })",
      reset: true,
    })
  })

  test("says, to the model, what the description is for and gives an example", () => {
    const field = Schema.toJsonSchemaDocument(KernelInput).schema
    expect(JSON.stringify(field)).toContain("Merge the skill-dollar worker")
    expect(description({ timeoutMs: 30_000, viewChars: 8_000 })).toContain("the user sees it as the call's header")
  })
})

describe("the description", () => {
  test("as the runtime, says the kernel is the only tool and lists the others; as a direct tool, lists none", () => {
    const limits = { timeoutMs: 30_000, viewChars: 8_000 }
    const runtime = description(limits, [{ name: "read", description: "Read a file", input: {} }])
    expect(runtime).toContain("the kernel is your only tool")
    expect(runtime).toContain("## Tools\n\n- tools.read(input: unknown): Read a file")
    const direct = description(limits)
    expect(direct).not.toContain("the kernel is your only tool")
    expect(direct).toContain("tools.list()")
  })

  test("as the runtime beside direct tools, says so and leaves them off the list", () => {
    const words = { timeoutMs: 30_000, viewChars: 8_000, direct: ["memory_save"] }
    const text = description(words, [
      { name: "read", description: "Read a file", input: {} },
      { name: "memory_save", description: "Save a note", input: {} },
    ])
    expect(text).not.toContain("the kernel is your only tool")
    expect(text).toContain("the kernel is your main tool. The few tools offered beside it you call directly; a cell reaches them on `tools` too")
    expect(text).toContain("## Tools\n\n- tools.read(input: unknown): Read a file")
    expect(text).not.toContain("tools.memory_save")
    // Without the runtime the option changes nothing.
    expect(description(words)).toBe(description({ timeoutMs: 30_000, viewChars: 8_000 }))
  })

  test("in either mode, says to read a tool's docs before its first call, and how", () => {
    const limits = { timeoutMs: 30_000, viewChars: 8_000 }
    for (const text of [description(limits), description(limits, [])]) {
      expect(text).toContain("Read a tool's docs before its first call: `tools.docs(name)`")
      expect(text).toContain("`tools.docs.search(query)`")
    }
  })

  test("in every form, says once how a web page is read, and that fetch answers raw HTML", () => {
    const limits = { timeoutMs: 30_000, viewChars: 8_000 }
    const texts = [description(limits), description(limits, []), description({ ...limits, direct: ["read"] }, []), description({ ...limits, audience: "role" }, [])]
    for (const text of texts) expect(text.split("A web page is read with `fetch(url)` in a cell (raw HTML) or, where offered, the browse tools.")).toHaveLength(2)
  })

  test("in either mode, says to start independent calls together, with an example, and that kernel calls run one at a time", () => {
    const limits = { timeoutMs: 30_000, viewChars: 8_000 }
    for (const text of [description(limits), description(limits, [])]) {
      expect(text).toContain("start every call that doesn't need another's result, then await them together")
      expect(text).toContain("`tools.all([...])`")
      expect(text).toContain("`tools.map(items, fn, { concurrency? })` settle each as `{ ok, value | error }`")
      expect(text).toContain("Past 32 in flight a call waits its turn. Example, one cell:\nconst [status, log] = await Promise.all([")
      expect(text).toContain("Kernel calls in one session run one at a time")
      expect(text).not.toContain("chain")
    }
    expect(description(limits)).toContain("to run several tool calls in one step, in parallel where they don't depend on each other")
  })

  test("in either mode, says attach shows images and what a tool's image is to the code", () => {
    const limits = { timeoutMs: 30_000, viewChars: 8_000 }
    for (const text of [description(limits), description(limits, [])]) {
      expect(text).toContain("`attach(...paths: string[])` shows image files (PNG, JPEG, GIF, WebP;")
      expect(text).toContain(`{"type":"image","mime":"image/png","name":"<path>","note":"${IMAGE_NOTE}"}`)
    }
  })
})
// Luau is retired (engine.ts `RETIRED`): no engine's words name it, with or without a tool list, beside tools or not.
describe("no engine's words name Luau", () => {
  const read = [{ name: "read", description: "Read a file.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }]
  for (const engine of Engine.literals)
    test(`${engine}: the description, the runtime catalog and the input`, () => {
      const limits = { timeoutMs: 30_000, viewChars: 8_000, engine }
      const texts = [description(limits), description(limits, read), description({ ...limits, direct: ["read"] }, read), Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(Schema.toJsonSchemaDocument(KernelInput))]
      expect(texts.filter((text) => /luau/i.test(text))).toEqual([])
    })
})

// Every role reads its engine's words (cmd/kernel/server.test.ts "psychoscript for all"): a psychoscript session is
// never told its cells run in a Bun process, and is told a cut keeps its bindings, as a direct tool, as the runtime, or as
// the runtime beside direct tools.
describe("a psychoscript session's words say what its cells are, in every mode", () => {
  const read = [{ name: "read", description: "Read a file.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }]
  const limits = { timeoutMs: 30_000, viewChars: 8_000, engine: "psychoscript" as const }
  const texts = [description(limits), description(limits, read), description({ ...limits, direct: ["read"] }, read)]
  test("each opens on psychoscript and names no Bun process, and says a cut keeps the bindings", () => {
    for (const text of texts) {
      expect(text).toStartWith("Run JavaScript in a persistent kernel: one psychoscript worker process for this session;")
      expect(text).not.toMatch(/\bBun\b/)
      expect(text).toContain("past it the cell is cut and its bindings are kept, and the kernel restarts")
      expect(text).toContain("Imports: node:fs, node:fs/promises and node:path only")
    }
  })
  test("Bun's words, for the bun agent and a session kept on Bun, still say Bun", () => {
    for (const text of [description({ ...limits, engine: "bun" }), description({ ...limits, engine: "bun" }, read)]) expect(text).toStartWith("Run TypeScript in a persistent kernel: one Bun process for this session.")
  })
})
