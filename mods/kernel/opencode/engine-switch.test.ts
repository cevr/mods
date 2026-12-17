// The engine switch, law (a): with the engine unset or "bun", what the model
// reads is byte for byte origin/main's (engine-switch.fixture.json, written by
// 287186b1's description.ts), and a stored entry keeps Bun's shape. Then the
// engine tag: an entry one engine wrote is never restored into the other's
// worker, and the new kernel names each of its bindings lost.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import MAIN from "./engine-switch.fixture.json"
import { description, KernelInput } from "../description.ts"
import { guardForeign, unrestorable } from "../engine.ts"
import type { SnapshotBinding } from "../frame.ts"
import * as OpenCodeSnapshots from "./snapshots.ts"
import { Snapshots, Workers } from "../service.ts"
import { KernelSessionId } from "../session.ts"

const TOOLS = [
  { name: "read", description: "Read a file. More words.", input: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } }, required: ["path"] } },
  { name: "shell", description: "Run a command.", input: {} },
  { name: "mcp-search", description: "Search. Then more.", input: { type: "object", properties: { q: { type: "string" } } } },
  { name: "memory_save", description: "Save a note.", input: {} },
]
const LIMITS = { timeoutMs: 30_000, viewChars: 8_000 }
const schemaText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** What the model reads with `words` (the engine option among them, or left out) and the kernel's input schema, one for every engine. */
const textsOf = (words: typeof LIMITS & { readonly engine?: "bun" | "psychoscript" }) => ({
  direct: description(words),
  runtime: description(words, TOOLS),
  beside: description({ ...words, direct: ["memory_save"] }, TOOLS),
  input: schemaText(Schema.toJsonSchemaDocument(KernelInput)),
})

describe("law (a): on Bun the model reads what it read before the switch", () => {
  it.effect("engine unset: the description, the runtime catalog and the input schema are origin/main's, byte for byte", () =>
    Effect.sync(() => {
      expect(textsOf(LIMITS)).toEqual(MAIN)
    }),
  )

  it.effect('engine "bun": the same bytes', () => Effect.sync(() => expect(textsOf({ ...LIMITS, engine: "bun" })).toEqual(MAIN)))

  it.effect('engine "psychoscript" (the mutant of this law): every description differs', () =>
    Effect.sync(() => {
      const psycho = textsOf({ ...LIMITS, engine: "psychoscript" })
      expect([psycho.direct !== MAIN.direct, psycho.runtime !== MAIN.runtime, psycho.beside !== MAIN.beside]).toEqual([true, true, true])
    }),
  )
})

const session = KernelSessionId.make("ses_1")

const Entry = Schema.Struct({
  format: Schema.Literal(1),
  rev: Schema.Number,
  engine: Schema.optionalKey(Schema.String),
  bindings: Schema.Array(Schema.Struct({ name: Schema.String, hash: Schema.String, chunks: Schema.Number })),
})
const decodeEntry = Schema.decodeUnknownOption(Entry)

/** The host's storage over `entries`: JSON in, JSON out. */
const storage = (entries: Map<string, unknown>): OpenCodeSnapshots.Store => ({
  get: (key) => Effect.sync(() => entries.get(key)),
  set: (key, value) => Effect.sync(() => void entries.set(key, Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(schemaText(value)))),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
})

const loadAs = (entries: Map<string, unknown>, engine: "bun" | "psychoscript") => Snapshots.use((snapshots) => snapshots.load(session)).pipe(Effect.provide(OpenCodeSnapshots.layer(storage(entries), engine)))
const saveAs = (entries: Map<string, unknown>, engine: "bun" | "psychoscript", bindings: ReadonlyArray<SnapshotBinding>) =>
  Snapshots.use((snapshots) => snapshots.save(session, bindings)).pipe(Effect.provide(OpenCodeSnapshots.layer(storage(entries), engine)))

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
      reopen: () => Effect.succeedNone,
      stop: () => Effect.void,
    }),
  )

const restoreThrough = (layer: Layer.Layer<Workers>, bindings: ReadonlyArray<SnapshotBinding>) =>
  Effect.scoped(Effect.flatMap(Layer.build(layer), (context) => Context.get(context, Workers).restore(session, bindings)))

describe("the engine tag on stored bindings", () => {
  it.effect("Bun writes its manifest untagged, as before; another engine tags its own", () =>
    Effect.gen(function* () {
      const entries = new Map<string, unknown>()
      yield* saveAs(entries, "bun", [{ name: "n", value: 1 }])
      const bun = decodeEntry(entries.get("kernel:ses_1:manifest"))
      expect(entries.has("kernel:ses_1")).toBe(false)
      expect(Option.isSome(bun)).toBe(true)
      if (Option.isSome(bun)) {
        expect(bun.value.format).toBe(1)
        expect(bun.value.rev).toBe(1)
        expect(Option.fromUndefinedOr(bun.value.engine)).toEqual(Option.none())
        expect(bun.value.bindings.map(({ name, chunks }) => ({ name, chunks }))).toEqual([{ name: "n", chunks: 1 }])
      }
      yield* saveAs(entries, "psychoscript", [{ name: "n", value: 2 }])
      const psycho = decodeEntry(entries.get("kernel:ses_1:manifest"))
      expect(Option.isSome(psycho)).toBe(true)
      if (Option.isSome(psycho)) {
        expect(psycho.value.format).toBe(1)
        expect(psycho.value.rev).toBe(2)
        expect(Option.fromUndefinedOr(psycho.value.engine)).toEqual(Option.some("psychoscript"))
        expect(psycho.value.bindings.map(({ name, chunks }) => ({ name, chunks }))).toEqual([{ name: "n", chunks: 1 }])
      }
    }),
  )

  it.effect("an entry loads with its values on the engine that wrote it, by name alone on the other", () =>
    Effect.gen(function* () {
      const bun = new Map<string, unknown>([["kernel:ses_1", { bindings: [{ name: "n", value: 1 }] }]])
      expect(yield* loadAs(bun, "bun")).toEqual([{ name: "n", value: 1 }])
      expect(yield* loadAs(bun, "psychoscript")).toEqual([{ name: "n", value: unrestorable("bun") }])
      // An entry Luau wrote, the retired engine, loads by name alone on either.
      const luau = new Map<string, unknown>([["kernel:ses_1", { engine: "luau", bindings: [{ name: "g", value: unrestorable("luau") }] }]])
      expect(yield* loadAs(luau, "bun")).toEqual([{ name: "g", value: unrestorable("luau") }])
      expect(yield* loadAs(luau, "psychoscript")).toEqual([{ name: "g", value: unrestorable("luau") }])
    }),
  )

  it.effect("the guard never hands a worker an unrestorable binding: the restore defines none of them, so each is lost", () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<SnapshotBinding>> = []
      const guarded = guardForeign(recording(asked))
      expect(yield* restoreThrough(guarded, [{ name: "n", value: unrestorable("bun") }])).toEqual([])
      expect(yield* restoreThrough(guarded, [{ name: "a", value: 1 }, { name: "n", value: unrestorable("luau") }])).toEqual(["a"])
      expect(asked).toEqual([[{ name: "a", value: 1 }]])
      // Its own bindings pass through as they came.
      expect(yield* restoreThrough(guarded, [{ name: "a", value: 1 }])).toEqual(["a"])
    }),
  )

  it.effect("without the guard (the mutant), the worker is handed another engine's binding", () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<SnapshotBinding>> = []
      expect(yield* restoreThrough(recording(asked), [{ name: "n", value: unrestorable("bun") }])).toEqual(["n"])
      expect(asked.length).toBe(1)
    }),
  )
})
