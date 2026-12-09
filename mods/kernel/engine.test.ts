// The engine switch, law (a): with the engine unset or "bun", what the model
// reads is byte for byte origin/main's (pinned by digest, measured from
// 287186b1's description.ts), and a stored entry keeps Bun's shape. Then the
// engine tag: an entry one engine wrote is never restored into the other's
// worker, and the new kernel names each of its bindings lost.
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Layer, Schema } from "effect"
import { description, KernelInput, kernelInputOf } from "./description.ts"
import { guardForeign, unrestorable } from "./engine.ts"
import type { SnapshotBinding } from "./frame.ts"
import * as OpenCodeSnapshots from "./opencode/snapshots.ts"
import { Snapshots, Workers } from "./service.ts"
import { KernelSessionId } from "./session.ts"

const TOOLS = [
  { name: "read", description: "Read a file. More words.", input: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } }, required: ["path"] } },
  { name: "shell", description: "Run a command.", input: {} },
  { name: "mcp-search", description: "Search. Then more.", input: { type: "object", properties: { q: { type: "string" } } } },
  { name: "memory_save", description: "Save a note.", input: {} },
]
const LIMITS = { timeoutMs: 30_000, viewChars: 8_000 }
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const schemaText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** origin/main's digests of the same calls (287186b1). */
const MAIN = {
  direct: "5a8f5b85e7485702db10267b54e8df98ca792ffdf2d452ef926afff4d8fe1479",
  runtime: "34e6098ece1cb7590246ed3abfca47ce0ab66f17687cbdc994e35c0ba3e8e48d",
  beside: "06876aa3b65957684f1f34800c87ca9a802582ad5ba75ff753fc937d17c0fe89",
  input: "4242e3283b0bb77902bce5b7a4f3d4e461e528c7ad6a1df190bc10a6c69ad51a",
}

/** The digests of what the model reads on `engine` (unset: the option absent). */
const digestsOf = (engine?: "bun" | "luau") => {
  const words = engine === undefined ? LIMITS : { ...LIMITS, engine }
  return {
    direct: sha(description(words)),
    runtime: sha(description(words, TOOLS)),
    beside: sha(description({ ...words, direct: ["memory_save"] }, TOOLS)),
    input: sha(schemaText(Schema.toJsonSchemaDocument(kernelInputOf(engine)))),
  }
}

describe("law (a): on Bun the model reads what it read before the switch", () => {
  test("engine unset: the description, the runtime catalog and the input schema are origin/main's, byte for byte", () => {
    expect(digestsOf()).toEqual(MAIN)
    expect(kernelInputOf()).toBe(KernelInput)
  })

  test('engine "bun": the same bytes', () => {
    expect(digestsOf("bun")).toEqual(MAIN)
  })

  test('engine "luau" (the mutant of this law): every digest differs', () => {
    const luau = digestsOf("luau")
    for (const key of Object.keys(MAIN) as Array<keyof typeof MAIN>) expect(luau[key]).not.toBe(MAIN[key])
  })
})

const session = KernelSessionId.make("ses_1")

/** The host's storage over `entries`: JSON in, JSON out. */
const storage = (entries: Map<string, unknown>): OpenCodeSnapshots.Store => ({
  get: (key) => Effect.sync(() => entries.get(key)),
  set: (key, value) => Effect.sync(() => void entries.set(key, Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(schemaText(value)))),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
})

const loadAs = (entries: Map<string, unknown>, engine: "bun" | "luau") =>
  Effect.runPromise(Snapshots.use((snapshots) => snapshots.load(session)).pipe(Effect.provide(OpenCodeSnapshots.layer(storage(entries), engine))))
const saveAs = (entries: Map<string, unknown>, engine: "bun" | "luau", bindings: ReadonlyArray<SnapshotBinding>) =>
  Effect.runPromise(Snapshots.use((snapshots) => snapshots.save(session, bindings)).pipe(Effect.provide(OpenCodeSnapshots.layer(storage(entries), engine))))

/** A worker that records what it was asked to restore, and defines all of it. */
const recording = (asked: Array<ReadonlyArray<SnapshotBinding>>) =>
  Layer.succeed(
    Workers,
    Workers.of({
      alive: () => Effect.succeed(true),
      start: () => Effect.void,
      evaluate: () => Effect.die("unused"),
      snapshot: () => Effect.succeed({ bindings: [], omitted: [] }),
      restore: (_session, bindings) =>
        Effect.sync(() => {
          asked.push(bindings)
          return bindings.map((binding) => binding.name)
        }),
      stop: () => Effect.void,
    }),
  )

const restoreThrough = (layer: Layer.Layer<Workers>, bindings: ReadonlyArray<SnapshotBinding>) =>
  Effect.runPromise(Workers.use((workers) => workers.restore(session, bindings)).pipe(Effect.provide(layer)))

describe("the engine tag on stored bindings", () => {
  test("Bun writes its entry untagged, as before; another engine tags its own", async () => {
    const entries = new Map<string, unknown>()
    await saveAs(entries, "bun", [{ name: "n", value: 1 }])
    expect(entries.get("kernel:ses_1")).toEqual({ bindings: [{ name: "n", value: 1 }] })
    await saveAs(entries, "luau", [{ name: "n", value: unrestorable("luau") }])
    expect(entries.get("kernel:ses_1")).toEqual({ engine: "luau", bindings: [{ name: "n", value: unrestorable("luau") }] })
  })

  test("an entry loads with its values on the engine that wrote it, by name alone on the other", async () => {
    const bun = new Map<string, unknown>([["kernel:ses_1", { bindings: [{ name: "n", value: 1 }] }]])
    expect(await loadAs(bun, "bun")).toEqual([{ name: "n", value: 1 }])
    expect(await loadAs(bun, "luau")).toEqual([{ name: "n", value: unrestorable("bun") }])
    const luau = new Map<string, unknown>([["kernel:ses_1", { engine: "luau", bindings: [{ name: "g", value: unrestorable("luau") }] }]])
    expect(await loadAs(luau, "bun")).toEqual([{ name: "g", value: unrestorable("luau") }])
  })

  test("the guard never hands a worker an unrestorable binding: the restore defines none of them, so each is lost", async () => {
    const asked: Array<ReadonlyArray<SnapshotBinding>> = []
    const guarded = guardForeign(recording(asked))
    expect(await restoreThrough(guarded, [{ name: "n", value: unrestorable("bun") }])).toEqual([])
    expect(await restoreThrough(guarded, [{ name: "a", value: 1 }, { name: "n", value: unrestorable("luau") }])).toEqual(["a"])
    expect(asked).toEqual([[{ name: "a", value: 1 }]])
    // Its own bindings pass through as they came.
    expect(await restoreThrough(guarded, [{ name: "a", value: 1 }])).toEqual(["a"])
  })

  test("without the guard (the mutant), the worker is handed another engine's binding", async () => {
    const asked: Array<ReadonlyArray<SnapshotBinding>> = []
    expect(await restoreThrough(recording(asked), [{ name: "n", value: unrestorable("bun") }])).toEqual(["n"])
    expect(asked.length).toBe(1)
  })
})
