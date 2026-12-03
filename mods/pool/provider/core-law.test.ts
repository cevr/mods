// The core law's reader has teeth: it finds a provider's name however an
// identifier or prose spells it, leaves English alone, and holds exactly the
// core's source files. The count it must reach is zero; core-law.ts prints it.
import { describe, expect, test } from "bun:test"
import { inScope, namesIn, violationsOf } from "./core-law.ts"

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
