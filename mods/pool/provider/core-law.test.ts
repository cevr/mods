// The core law's reader has teeth: it finds a provider's name however an
// identifier or prose spells it, leaves English alone, and holds exactly the
// core's source files. The count it must reach is zero; core-law.ts prints it.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Exit, FileSystem, Path } from "effect"
import { it } from "effect-bun-test"
import { CATALOG, capScope, capsIn, capsProgram, HOSTS, importFlaws, importsOf, inScope, namesIn, program, ruled, violationsOf } from "./core-law.ts"

describe("the core law's reader", () => {
  test("finds a provider, a product or a model family in any case or joint", () => {
    expect(namesIn('const renew = signIn === "Claude" ? claudeOpus : OPENAI_KEY')).toEqual(["claude", "claude", "opus", "openai"])
    expect(namesIn("resets[pool] = \"codex\" // ChatGPT's Codex credits; OpenCode Go has none")).toEqual(["codex", "gpt", "codex", "open code go"])
    expect(namesIn('import { GEMINI } from "./antigravity/quota.ts" // agy panes on gpt-6.2-sol, 7d:Fable')).toEqual(["gemini", "antigravity", "agy", "gpt", "fable"])
    expect(namesIn("open_ai, OpenAI, opencode-go, anthropic-auth, google")).toEqual(["open ai", "open ai", "opencode go", "anthropic", "google"])
  })

  test("finds the provider whose folder is an English word by its identifier, string and import forms only", () => {
    expect(namesIn('import { make } from "./go/usage.ts"; const kind: "go" = GO_INTEGRATION; goMeters(GoAdmission, "go-meters")')).toEqual(["/go/", '"go"', "GO_", "go", "Go", "go"])
    expect(namesIn("launches go as before; Go on, then go.")).toEqual([])
  })

  test("leaves words that only hold a name alone", () => {
    expect(namesIn("the corpus of opuses, a fabled egypt, magpie, category, cargo, ago, openable aid")).toEqual([])
  })

  test("counts by line", () => {
    expect(violationsOf("a\nclaude and codex\n\nb gemini")).toEqual([{ line: 2, name: "claude" }, { line: 2, name: "codex" }, { line: 4, name: "gemini" }])
  })

  test("holds the core's source files: no test, no fixture, no provider folder, not the registry", () => {
    expect(["mods/pool/pace.ts", "cmd/pool/server.ts", "mods/pool/opencode/quota.ts", "mods/pool/memory/quota.ts", "mods/pool/provider/domain.ts", "mods/pool/go-meters.ts", "cmd/pool/antigravity-read.ts"].map(inScope)).toEqual([true, true, true, true, true, true, true])
    expect([
      "mods/pool/pace.test.ts", "cmd/pool/pool-go.sim.test.ts", "cmd/pool/pool-reset-backed-pace.fixture.ts", "cmd/pool/fixtures/usage.ts", "mods/pool/laws.ts", "mods/pool/store/files-laws.ts",
      "mods/pool/go/usage.ts", "mods/pool/antigravity/gate.ts", "mods/pool/chatgpt/usage.ts", "mods/pool/anthropic/provider.ts", "cmd/pool/anthropic/signin.ts",
      "mods/pool/provider/registry.ts", "mods/pool/provider/core-law.ts", "mods/pool/node_modules/effect/index.ts", "mods/queue/model.ts", "mods/pool/launch-admission.md",
    ].filter(inScope)).toEqual([])
  })
})

describe("the one import of provider data", () => {
  test("is the catalog: out of the names' scope, and held by the import rule with every provider's data", () => {
    expect([CATALOG, "mods/pool/anthropic/data.ts", "mods/pool/go/data.ts"].map((file) => [inScope(file), ruled(file)])).toEqual([[false, true], [false, true], [false, true]])
    expect(["mods/pool/provider/registry.ts", "mods/pool/limits.ts", "mods/pool/anthropic/provider.ts", "cmd/pool/anthropic/data.ts"].map(ruled)).toEqual([false, false, false, false])
  })

  test("reads a file's imports however they are written", () => {
    expect(importsOf('import { a } from "./a.ts"\nimport type { B } from "effect"\nexport { c } from "../c/data.ts"\nconst d = await import("./d.ts")\nimport "./e.ts"').map((each) => each.module)).toEqual(["./a.ts", "effect", "../c/data.ts", "./d.ts", "./e.ts"])
  })

  test("the catalog imports only the domain and each provider's data, and a provider's data only the domain", () => {
    const catalog = 'import * as A from "../anthropic/data.ts"\nimport * as G from "../go/data.ts"\nimport type { Provider } from "./domain.ts"\nimport { Option } from "effect"'
    expect(importFlaws(CATALOG, catalog)).toEqual([])
    expect(importFlaws(CATALOG, `${catalog}\nimport * as Layer from "../anthropic/provider.ts"\nimport { TRACKED } from "../quota.ts"`)).toEqual([{ line: 5, name: "import ../anthropic/provider.ts" }, { line: 6, name: "import ../quota.ts" }])
    expect(importFlaws("mods/pool/chatgpt/data.ts", 'import { keyOf } from "../provider/domain.ts"\nimport { Option } from "effect"')).toEqual([])
    expect(importFlaws("mods/pool/chatgpt/data.ts", 'import { usage } from "./usage.ts"\nimport { PRICE } from "../limits.ts"')).toEqual([{ line: 1, name: "import ./usage.ts" }, { line: 2, name: "import ../limits.ts" }])
    expect(importFlaws("mods/pool/limits.ts", 'import { usage } from "./anything.ts"')).toEqual([])
  })

  test("the root's list of host sides is out of the names' scope and imports only each provider's host side beside the pool's contracts", () => {
    expect([inScope(HOSTS), ruled(HOSTS), inScope("cmd/pool/host.ts"), ruled("cmd/pool/host.ts")]).toEqual([false, true, true, false])
    expect(importFlaws(HOSTS, 'import * as A from "./anthropic/host.ts"\nimport * as G from "./go/host.ts"\nimport type { Host } from "@dotfiles/opencode-pool/provider/service"\nimport type { Ctx } from "./host.ts"')).toEqual([])
    expect(importFlaws(HOSTS, 'import { signIn } from "./anthropic/signin.ts"\nimport { model } from "@dotfiles/opencode-pool/model"')).toEqual([{ line: 1, name: "import ./anthropic/signin.ts" }, { line: 2, name: "import @dotfiles/opencode-pool/model" }])
  })

  it.scoped("a module the domain imports may not import the catalog, and any other core file may", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      yield* write("cmd/pool/server.ts", "export const served = 1\n")
      yield* write("mods/pool/provider/domain.ts", 'import { A } from "../readings.ts"\n')
      yield* write("mods/pool/readings.ts", 'import { B } from "./deeper.ts"\n')
      yield* write("mods/pool/deeper.ts", "export const B = 1\n")
      yield* write("mods/pool/weights.ts", 'import { PROVIDERS } from "./provider/catalog.ts"\n')
      yield* write(CATALOG, 'import type { Provider } from "./domain.ts"\n')
      const clean = yield* Effect.exit(program(root, []))
      yield* write("mods/pool/deeper.ts", 'import { PROVIDERS } from "./provider/catalog.ts"\n')
      const cycle = yield* Effect.exit(program(root, []))
      yield* write("mods/pool/deeper.ts", "export const B = 1\n")
      yield* write(CATALOG, 'import { layer } from "../weights.ts"\n')
      const leak = yield* Effect.exit(program(root, []))
      expect([clean, cycle, leak].map(Exit.isSuccess)).toEqual([true, false, false])
    }).pipe(Effect.provide(BunServices.layer)))
})

describe("nothing writes how many may run", () => {
  test("a constant named a cap, or a most of workers, is a count: a time, a schema, a local or a word that only holds the name is none", () => {
    expect(capsIn("export const CAP = 4\nconst DEFAULT_MODEL_CAP: Shape = { perAgent: 4, fleet: 8 }\n  const MAX_WORKERS = 12\nexport const FLEET_CAPS = [4, 8]")).toEqual([
      { line: 1, name: "CAP" }, { line: 2, name: "DEFAULT_MODEL_CAP" }, { line: 3, name: "MAX_WORKERS" }, { line: 4, name: "FLEET_CAPS" },
    ])
    expect(capsIn("export const CAP_RECHECK_MS = 120_000\nexport const BACKOFF_CAP_MS = 60\nexport const ModelCap = Schema.Struct({})\nconst cap = options.cap\nconst CAPACITY = 1\nconst ESCAPE = 2\n// const CAP = 4 was here")).toEqual([])
  })

  test("holds the pool, its root and the agent that starts workers, a provider's folder too: no test, no fixture", () => {
    expect(["mods/pool/pace.ts", "mods/pool/antigravity/gate.ts", "cmd/pool/server.ts", "mods/acp-agent/admission.ts", "mods/acp-agent/process/cli.ts"].map(capScope)).toEqual([true, true, true, true, true])
    expect(["mods/acp-agent/admission.test.ts", "mods/pool/provider/core-law.ts", "mods/queue/model.ts", "cmd/pool/fixtures/usage.ts", "mods/pool/provider/laws.ts"].filter(capScope)).toEqual([])
  })

  it.scoped("is red on a file that declares one and green when the count is gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      yield* write("mods/pool/pace.ts", "export const paced = 1\n")
      yield* write("mods/acp-agent/admission.ts", "export const CAP = 4\n")
      const red = yield* Effect.exit(capsProgram(root, ["--caps"]))
      yield* write("mods/acp-agent/admission.ts", "export const admitted = (width: number, running: number) => running < width\n")
      const green = yield* Effect.exit(capsProgram(root, ["--caps"]))
      expect([red, green].map(Exit.isSuccess)).toEqual([false, true])
    }).pipe(Effect.provide(BunServices.layer)))
})
