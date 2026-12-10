import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { audit } from "../mods/cache/audit.ts"
import { DEFAULT_DIR, FILE_NAME } from "../mods/cache/filestore/request-log.ts"
import type { LedgerLine } from "../mods/cache/request-log.ts"
import { ORCHESTRATOR } from "../mods/orchestrate/role.ts"
import { readScratchDirectorySync, readScratchFileSync, scratchExistsSync } from "../tests/read-path.ts"
import { scratch } from "../tests/scratch.ts"
import { parseArgs, probeWith } from "./cache-audit.ts"

const NOW = Date.parse("2026-11-06T12:00:00Z")
const DAY = 86_400_000
const probe = (root: string, fork: string, config: string) =>
  probeWith({
    exists: scratchExistsSync,
    entries: readScratchDirectorySync,
    text: (file) => Option.getOrUndefined(Option.map(Option.liftPredicate(file, scratchExistsSync), (path) => readScratchFileSync(path, "utf8"))),
  }, root, fork, config)

describe("cache-audit's command line", () => {
  test("by default: the last 7 days of this machine's ledger, build, plan and the orchestrator as the primary agents, no static check", () => {
    expect(parseArgs([], NOW)).toEqual({
      since: NOW - 7 * DAY,
      top: 10,
      json: false,
      static: false,
      primary: new Set(["build", "plan", ORCHESTRATOR]),
      files: [join(DEFAULT_DIR, FILE_NAME)],
    })
  })

  test("flags", () => {
    expect(parseArgs(["--since", "24h", "--host", "box", "--top", "3", "--json", "--static", "--primary", "build,chat", "--file", "a.jsonl"], NOW)).toEqual({
      since: NOW - DAY,
      host: "box",
      top: 3,
      json: true,
      static: true,
      primary: new Set(["build", "chat"]),
      files: ["a.jsonl"],
    })
    expect(() => parseArgs(["--since", "last week"], NOW)).toThrow("--since last week: give 30m, 24h, 7d or an ISO time")
    expect(() => parseArgs(["--verbose"], NOW)).toThrow("unknown flag --verbose")
  })

  test("by default a root session's first request is a session start on build, plan and the orchestrator alike; a role's is a subagent's", () => {
    const first = (sessionID: string, agent: string): LedgerLine => ({
      at: NOW - DAY,
      host: "mac",
      sessionID,
      kind: "primary",
      agent,
      model: "anthropic/claude-opus",
      ttlMs: 3_600_000,
      prompt: 50_000,
      read: 0,
      write: 50_000,
      cause: "first",
    })
    const args = parseArgs([], NOW)
    const result = audit([first("ses_build", "build"), first("ses_plan", "plan"), first("ses_root", ORCHESTRATOR), first("ses_role", "verifier")], args)
    expect(result.coldStarts.map((tally) => [tally.cause, tally.count, tally.wasted])).toEqual([
      ["session-start", 3, 150_000],
      ["subagent-first", 1, 50_000],
    ])
  })
})

describe("the static probes", () => {
  /** The checkouts and config the probes read, in a scratch directory the test holds with `using`. */
  const tree = () => {
    const held = scratch("cache-audit-")
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(held.path, path)), { recursive: true })
      writeFileSync(join(held.path, path), text)
    }
    put("opencode/cmd/memory/server.ts", "event.system.push({ type: 'text', text: digest })")
    put("opencode/mods/memory/model.ts", "// digest: chosen once per session")
    put("opencode/cmd/notes/server.ts", "event.system.push({ type: 'text', text: new Date().toString() })")
    put("opencode/cmd/work/server.ts", "for (const id of WORKTREE_TOOLS) editor.remove(id)")
    put("opencode/cmd/flip/server.ts", "if (on) editor.remove(name)")
    put("opencode/cmd/kernel/server.ts", "runtime: { describe: (tools) => description(options, tools) }")
    put("opencode/mods/memory/digest.ts", "export const LIMITS: Limits = { notes: 30, chars: 4_000 }")
    put("opencode/cmd/orchestrate/server.ts", 'ctx.session.hook("compaction", (event) =>\n  Effect.sync(() => {\n    event.messages.push(keepMessage())\n  item.system = definition.system')
    put("opencode/mods/pool/anthropic/data.ts", 'cache: { lifetimes: ["5m", "1h"], role: "5m" },')
    put("fork/packages/core/src/instructions/builtins.ts", "changed: (_previous, date) => `Today's date is now: ${date}`")
    put("fork/packages/core/src/session/instruction-state.ts", "state.initial_values")
    put("config.json", JSON.stringify({ model: "anthropic/opus#medium", agents: { compaction: { model: "anthropic/haiku" } }, mcp: { servers: { browse: {} } } }))
    return held
  }

  test("read what each rule needs, and only model and MCP server names from the config", () => {
    using dir = tree()
    const root = dir.path
    expect(probe(join(root, "opencode"), join(root, "fork"), join(root, "config.json"))).toEqual({
      forkInstructionsFrozen: true,
      systemPushers: [
        { file: "cmd/memory/server.ts", frozen: true },
        { file: "cmd/notes/server.ts", frozen: false },
      ],
      kernelCatalogPerRequest: true,
      mcpServers: ["browse"],
      toolRemovers: ["cmd/flip/server.ts"],
      compactionModel: "anthropic/haiku",
      mainModel: "anthropic/opus",
      memoryDigestChars: 4_000,
      compactionKeepsPrefix: true,
      rolesOwnSystem: true,
      roleCacheTtl: "5m",
    })
  })

  test("nothing found reads as unknown, not as a pass", () => {
    using dir = tree()
    const root = dir.path
    expect(probe(join(root, "none"), join(root, "none"), join(root, "none.json"))).toEqual({ systemPushers: [], mcpServers: [], toolRemovers: [] })
  })
})
