// The prelude (psycho-prelude.psycho.txt) is guest code: psychoscript's own subset, run inside each session before any
// cell. It is never host JavaScript: no host module imports it, as a module or a dynamic import or a require (the
// first law, over every source file git has or would have), and psycho.ts only reads it as text. It is checked as what
// it is: the pinned engine (psycho-pin.test.ts) loads it without a parse or load error and it binds the names the host
// calls (the second law); the contract suite runs every psychoscript cell through it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { parseSync, Visitor } from "oxc-parser"
import { Runtime } from "psychoscript/effect"
import { readPrelude } from "./psycho.ts"

/** The prelude's file name, as a module specifier would end. */
const PRELUDE = "psycho-prelude.psycho.txt"

/** The names the host calls or reads in a session (psycho.ts): each one the prelude must bind. */
const CALLED = ["__kernelSync", "__kernelResume", "__kernelRestored", "__kernelShow", "__kernelDead", "tools", "console", "setTimeout", "setInterval", "clearTimeout", "queueMicrotask"]

/** The module specifiers `code` reaches: static and dynamic imports, re-exports, and `require` of a string. */
const specifiersOf = (file: string, code: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  const literal = (node: { readonly type: string }) => {
    if (node.type === "Literal" && "value" in node && Schema.is(Schema.String)(node.value)) found.push(node.value)
  }
  new Visitor({
    ImportDeclaration: (node) => found.push(node.source.value),
    ExportAllDeclaration: (node) => found.push(node.source.value),
    ExportNamedDeclaration: (node) => {
      for (const source of Option.toArray(Option.fromNullishOr(node.source))) found.push(source.value)
    },
    ImportExpression: (node) => literal(node.source),
    CallExpression: (node) => {
      if (node.callee.type === "Identifier" && node.callee.name === "require") for (const argument of node.arguments) literal(argument)
    },
  }).visit(parseSync(file, code, { sourceType: "unambiguous" }).program)
  return found
}

const SOURCE = /\.(?:[cm]?[jt]sx?)$/u

describe("the prelude is guest code", () => {
  it.live("no host module imports it: every source file git has or would have, by its imports", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), "../../..")
      const listed = yield* spawner.string(ChildProcess.make("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, stdin: "ignore", forceKillAfter: "5 seconds" }))
      const sources = listed.split("\n").filter((file) => SOURCE.test(file))
      expect(sources.length).toBeGreaterThan(100)
      const importers = yield* Effect.forEach(
        sources,
        (file) =>
          Effect.map(Effect.orElseSucceed(fs.readFileString(path.join(root, file)), () => ""), (code) =>
            Option.toArray(Option.liftPredicate(file, () => specifiersOf(file, code).some((specifier) => specifier.endsWith(PRELUDE)))),
          ),
        { concurrency: 16 },
      )
      expect(importers.flat()).toEqual([])
    }).pipe(Effect.provide(BunServices.layer)),
  60_000)

  it.live("the pinned engine loads it without an error, and it binds every name the host calls", () =>
    Effect.gen(function* () {
      const session = Runtime.make({ globalObject: { name: "globalThis", undeclaredAssignment: "create" } }).experimental.session()
      const loaded = yield* session.eval(yield* readPrelude)
      expect(loaded).toMatchObject({ ok: true })
      const bound = new Set(session.bindings().map((binding) => binding.name))
      expect(CALLED.filter((name) => !bound.has(name))).toEqual([])
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
