// The core law's reader has teeth: it finds a provider's name however an
// identifier or prose spells it, leaves English alone, and holds exactly the
// core's source files. The count it must reach is zero; core-law.ts prints it.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Exit, FileSystem, Option, Path } from "effect"
import { it } from "effect-bun-test"
import { CATALOG, capScope, capsIn, capsProgram, UNRATED_READER, unratedReadsIn, fenced, fenceFlaws, HOSTS, importFlaws, importsOf, inScope, namesIn, OUTSIDE, OWED, owedIn, owedProgram, program, RETIRED, retiredIn, retiredProgram, ROOT_IMPORTS, ruled, violationsOf } from "./core-law.ts"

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

  test("the number an account admits before a start's worth is known is told from a cap by who reads it: widthOf's file alone; data that declares it and a comment that names it read nothing", () => {
    const read = "const room = PROVIDER.admission.unrated - running"
    expect(unratedReadsIn("mods/acp-agent/admission.ts", read).map((each) => each.line)).toEqual([1])
    expect(unratedReadsIn("mods/pool/antigravity/gate.ts", `// its data says admission.unrated\n * \`Admission.unrated\`\n${read}`).map((each) => each.line)).toEqual([3])
    expect(unratedReadsIn("mods/pool/antigravity/data.ts", 'admission: { placement: "client", gated: true, unrated: 4 },\nconst unrated = families.filter(none)')).toEqual([])
    expect([UNRATED_READER, unratedReadsIn(UNRATED_READER, read)]).toEqual(["mods/pool/provider/worth.ts", []])
    expect(retiredIn("mods/pool/antigravity/logins.ts", "const width = widthOf(kept, line, startOf(rates, start))\nconst width = widthOf(kept, line, startOf(rates, start), Option.some(PROVIDER))").map((each) => [each.line, each.row])).toEqual([[1, "WC"]])
    expect(OWED.filter((each) => each.row === "WC").map((each) => [each.file, each.needle])).toEqual([["mods/pool/antigravity/logins.test.ts", "owner's word (base sixteen): while a start's worth is unknown a login under its line admits sixteen starts, between reads too, and none on any other hold"]])
  })

  it.effect("--caps fails on a tree where a file other than widthOf's reads that number, and passes when it asks widthOf", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      yield* write(UNRATED_READER, "export const widthOf = (data: Data) => data.admission.unrated\n")
      yield* write("mods/acp-agent/admission.ts", "export const admitted = (data: Data, running: number) => running < data.admission.unrated\n")
      const red = yield* Effect.exit(capsProgram(root, ["--caps"]))
      yield* write("mods/acp-agent/admission.ts", "export const admitted = (width: number, running: number) => running < width\n")
      const green = yield* Effect.exit(capsProgram(root, ["--caps"]))
      expect([red, green].map(Exit.isSuccess)).toEqual([false, true])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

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

describe("the import fence", () => {
  test("holds every file at the pool's root, tests too, and the packages it names outside the pool: no folder of the pool, no other package", () => {
    expect(["mods/pool/pace.ts", "mods/pool/pace.test.ts", "mods/pool/laws.ts", "mods/anthropic-auth/quota.ts", "mods/anthropic-auth/fetch/exchange.ts", "mods/acp-agent/opencode/pool.ts"].map(fenced)).toEqual([true, true, true, true, true, true])
    expect(["mods/pool/provider/domain.ts", "mods/pool/opencode/quota.ts", "mods/pool/anthropic/limit.ts", "cmd/pool/server.ts", "mods/queue/model.ts", "mods/anthropic-auth/node_modules/effect/index.ts"].filter(fenced)).toEqual([])
  })

  test("a root file reaches into the pool's folders by the catalog, the domain and the Providers contract, and by nothing else, however the import is spelled", () => {
    expect(ROOT_IMPORTS).toEqual(["./provider/catalog.ts", "./provider/domain.ts", "./provider/service.ts"])
    const kept = 'import { PROVIDERS } from "./provider/catalog.ts"\nimport type { ResetKey } from "./provider/domain.ts"\nimport { Providers } from "./provider/service.ts"\nimport { pace } from "./pace.ts"\nimport { Effect } from "effect"\nimport { clock } from "@dotfiles/decider/clock"'
    expect(fenceFlaws("mods/pool/model.ts", kept)).toEqual([])
    expect(fenceFlaws("mods/pool/model.ts", `${kept}\nimport { refusalScope } from "./anthropic/limit.ts"\nimport { registry } from "./provider/registry.ts"\nimport { layer } from "./opencode/quota.ts"\nimport type { Source } from "@dotfiles/opencode-pool/provider/source"\nimport { quota } from "./memory/quota.ts"`).map((flaw) => flaw.line)).toEqual([7, 8, 9, 10, 11])
    expect(fenceFlaws("mods/pool/opencode/quota.ts", 'import { refusalScope } from "../anthropic/limit.ts"')).toEqual([])
  })

  test("a package outside the pool imports of a provider's folder only what is listed for it: the auth plugin one provider's limit and grant rule", () => {
    expect(OUTSIDE.map((each) => [each.folder, each.may])).toEqual([["mods/anthropic-auth", ["anthropic/limit", "anthropic/grant"]], ["mods/acp-agent", ["antigravity/wiring"]]])
    const kept = 'import { grantKind } from "@dotfiles/opencode-pool/anthropic/grant"\nimport { refusalScope } from "@dotfiles/opencode-pool/anthropic/limit"\nimport type { QuotaReading } from "@dotfiles/opencode-pool/quota"'
    expect(fenceFlaws("mods/anthropic-auth/quota.ts", kept)).toEqual([])
    expect(fenceFlaws("mods/anthropic-auth/quota.ts", `${kept}\nimport { PROVIDER } from "@dotfiles/opencode-pool/anthropic/data"\nimport { usage } from "@dotfiles/opencode-pool/chatgpt/usage"`)).toEqual([
      { line: 4, name: "import @dotfiles/opencode-pool/anthropic/data (across the fence)" }, { line: 5, name: "import @dotfiles/opencode-pool/chatgpt/usage (across the fence)" },
    ])
    expect(fenceFlaws("mods/acp-agent/opencode/pool.ts", 'import type { RpcRequest } from "@dotfiles/opencode-pool/antigravity/wiring"\nimport { gate } from "@dotfiles/opencode-pool/antigravity/gate"').map((flaw) => flaw.line)).toEqual([2])
  })

  it.scoped("the core law is red on a root file that reaches into a provider's folder, and on an outside package that reads more of one than its list", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      yield* write("cmd/pool/server.ts", "export const served = 1\n")
      yield* write("mods/pool/pace.ts", 'import { Providers } from "./provider/service.ts"\n')
      yield* write("mods/pool/pace.test.ts", 'import { pace } from "./pace.ts"\n')
      yield* write("mods/anthropic-auth/quota.ts", 'import { refusalScope } from "@dotfiles/opencode-pool/anthropic/limit"\n')
      const clean = yield* Effect.exit(program(root, []))
      yield* write("mods/pool/pace.test.ts", 'import { quota } from "./memory/quota.ts"\n')
      const rootReach = yield* Effect.exit(program(root, []))
      yield* write("mods/pool/pace.test.ts", 'import { pace } from "./pace.ts"\n')
      yield* write("mods/anthropic-auth/quota.ts", 'import { store } from "@dotfiles/opencode-pool/anthropic/store/files"\n')
      const outside = yield* Effect.exit(program(root, []))
      expect([clean, rootReach, outside].map(Exit.isSuccess)).toEqual([true, false, false])
    }).pipe(Effect.provide(BunServices.layer)))
})

describe("what the core still holds of the time before the seam", () => {
  test("each is found where it stands, with the row that removes it; the same word elsewhere is none", () => {
    expect(RETIRED.map((each) => each.row)).toEqual(["7b", "WB", "W4", "WC", "8a", "8a", "8a", "9a", "9a", "9a", "9a", "9b", "9b"])
    expect(retiredIn("mods/pool/service.ts", "    readonly sources: (pool: PoolId) => Effect\n    readonly refreshes: (pool: PoolId) => Effect\n    readonly markSignIn: (id: string) => Effect").map((each) => [each.line, each.row])).toEqual([[3, "7b"]])
    expect(retiredIn("mods/pool/provider/service.ts", "  readonly sources: Effect.Effect<ReadonlyArray<SourceStatus>>\n  readonly refreshes: Effect.Effect<ReadonlyArray<StoreRefreshes>>")).toEqual([])
    expect(retiredIn("mods/pool/lease.ts", "  provider: ResetProvider,\n  key: ResetKey,").map((each) => each.line)).toEqual([1])
    expect(retiredIn("cmd/pool/host.ts", "  readonly start?: (start: Start<Root>) => Effect\n  readonly meter?: Meter\n  readonly stores?: Stores<Store, Reach>\n  readonly refusalScope?: (status: number) => RefusalScope\n  readonly flags?: Flags\n  readonly options?: Schema.Codec<unknown, unknown>\n  readonly signIn?: SignIn").map((each) => each.line)).toEqual([5, 6])
    expect(retiredIn("cmd/pool/server.ts", "  readonly meter?: Meter")).toEqual([])
  })

  it.scoped("is red while one is left and green when the last is gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      yield* write("mods/pool/lease.ts", "export const lease = (provider: ResetProvider) => provider\n")
      yield* write("cmd/pool/host.ts", "export interface Side {\n  readonly start?: Start\n}\n")
      const red = yield* Effect.exit(retiredProgram(root))
      yield* write("mods/pool/lease.ts", "export const lease = (key: ResetKey) => key\n")
      const green = yield* Effect.exit(retiredProgram(root))
      expect([red, green].map(Exit.isSuccess)).toEqual([false, true])
    }).pipe(Effect.provide(BunServices.layer)))
})

describe("the laws a row owes", () => {
  test("a law is owed until the file named runs it: a file that is not there, or does not call the suite, owes it", () => {
    const first = OWED[0]
    expect(owedIn(() => Option.none()).length).toBe(OWED.length)
    expect(owedIn((file) => Option.some(OWED.filter((each) => each.file === file).map((each) => each.needle).join("\n")))).toEqual([])
    expect(owedIn((file) => Option.liftPredicate("signInCarryLaws(name, probe)", () => file === first?.file)).length).toBe(OWED.length - 1)
    expect(owedIn((file) => Option.liftPredicate("// signInCarry is owed", () => file === first?.file)).length).toBe(OWED.length)
  })

  it.scoped("is red while one is owed and green when each file runs its law", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text))
      const red = yield* Effect.exit(owedProgram(root))
      yield* Effect.forEach(OWED, (each) => write(each.file, OWED.filter((other) => other.file === each.file).map((other) => other.needle).join("\n")), { discard: true })
      const green = yield* Effect.exit(owedProgram(root))
      expect([red, green].map(Exit.isSuccess)).toEqual([false, true])
    }).pipe(Effect.provide(BunServices.layer)))
})

describe("one way for a response's usage", () => {
  test("a Layer merging a queue of its own into the pool's readings is held until row 9a; the root telling its meter is the one way in and is not held", () => {
    expect(retiredIn("cmd/pool/server.ts", "  source.observe(connection.id, reading)\n  provider.observe(answer)")).toEqual([])
    expect(retiredIn("mods/pool/chatgpt/provider.ts", "observed: Stream.merge(inner.observed, Stream.fromQueue(carried))\nobserved: Stream.fromQueue(carried)").map((each) => [each.line, each.row])).toEqual([[1, "9a"]])
    expect(retiredIn("mods/pool/chatgpt/provider.ts", "source.observe(id, reading)")).toEqual([])
  })
})

describe("a reading is never rebuilt from a usage", () => {
  test("provider/quota.ts turning a usage back into a reading is held until row 9a; the view the other way is not", () => {
    expect(retiredIn("mods/pool/provider/quota.ts", "Result.succeed(toReading(answer))\nconst usage = toUsage(reading)").map((each) => [each.line, each.row])).toEqual([[1, "9a"]])
    expect(retiredIn("mods/pool/provider/adapt.ts", "export const toReading = (usage: Usage)\nexport const toUsage = (reading: QuotaReading)").map((each) => [each.line, each.row])).toEqual([[1, "9a"]])
  })
})

describe("what stays the host's seam", () => {
  test("the root's meter, stores and scope reader, and the host Logins' store status, are held by nothing: they stay", () => {
    expect(retiredIn("cmd/pool/host.ts", "  readonly meter?: Meter\n  readonly stores?: Stores<Store, Reach>\n  readonly refusalScope?: (status: number) => RefusalScope")).toEqual([])
    expect(retiredIn("mods/pool/service.ts", "    readonly sources: (pool: PoolId) => Effect\n    readonly refreshes: (pool: PoolId) => Effect")).toEqual([])
  })

  test("a second form of what the host keeps is held until row 9b: the model reading a Layer's stores, the Claude Layer's stores view", () => {
    expect(retiredIn("mods/pool/model.ts", "Option.fromUndefinedOr(service.stores)\nlogins.sources(pool)").map((each) => [each.line, each.row])).toEqual([[1, "9b"]])
    expect(retiredIn("mods/pool/anthropic/provider.ts", "          stores: {\n// its logins' outside stores").map((each) => [each.line, each.row])).toEqual([[1, "9b"]])
  })
})

describe("a rule no row may undo", () => {
  test("the failed-read rule (q339) is owed for good: a tree whose pace test no longer holds it owes it", () => {
    const rule = OWED.filter((each) => each.row === "rule")
    expect(rule.map((each) => [each.file, each.needle])).toEqual([["mods/pool/worth-pace.test.ts", "a login whose last usage read failed sends on its last reported limits as it did, however old its reading"]])
    expect(OWED.filter((each) => each.row === "W9").map((each) => each.file)).toEqual(["mods/pool/memory/worth-forecast.test.ts"])
    expect(owedIn((file) => Option.some(OWED.filter((each) => each.file === file && each.row !== "rule").map((each) => each.needle).join("\n"))).map((each) => each.row)).toEqual(["rule"])
  })
})

describe("which spends a window counts is said once", () => {
  test("a file that compares a spend's family with a window's model itself is held until row WB; one that asks countedBy is not", () => {
    expect(retiredIn("cmd/pool/worth-backfill.ts", "onSome: (model) => spends.filter((spend) => spend.family === model),\nconst counts = countedBy(provider, window)").map((each) => [each.line, each.row])).toEqual([[1, "WB"]])
    expect(retiredIn("mods/pool/antigravity/logins.ts", "const kept = spends.filter((spend) => spend.family === GEMINI_FAMILY)").map((each) => each.row)).toEqual(["W4"])
  })
})
