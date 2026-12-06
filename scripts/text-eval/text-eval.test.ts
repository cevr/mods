// The text eval runner's laws, on small fixtures (no server, no model): the leak audit voids a replicate that saw a
// file from outside its condition and tells the system prompt, an opened file and a file never read apart; the
// blinding leaves no hash, branch, scratch name or text-file hunk and depends on the work alone, the same seed
// giving the same packets; the report gives no verdict while a replicate is void or missing.
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { audit } from "./audit.ts"
import { blind, type Replicate } from "./blind.ts"
import { report } from "./report.ts"
import type { Audit, InventoryRow, Key, Rule } from "./spec.ts"
import { auditVerdict } from "./steps.ts"

const INVENTORY: ReadonlyArray<InventoryRow> = [
  { path: "AGENTS.md", unique: "Root line 3f1c: keep every commit small and named." },
  { path: "README.md", unique: "Readme line 77ab: the server listens on one port." },
  { path: "NOTES.md", unique: "Notes line 0c42: the cache is warmed at start." },
  { path: "docs/domain.md", unique: "Domain line 91c2: a value is one line of text." },
  { path: "skills/fix/SKILL.md", unique: "Skill body 4d1e: change the value in place." },
]

const RECORD = { work: "/out/scratch/q7/work", home: "/out/scratch/q7/home", out: "/out", scratch: "/out/scratch", repository: "https://github.com/cevr/mods", files: ["AGENTS.md", "README.md", "NOTES.md", "src/value.ts"] }

/** An exported session (the fork's `session export`) whose assistant made these tool calls. */
const transcript = (calls: ReadonlyArray<{ readonly name: string; readonly input: { readonly [key: string]: string }; readonly text: string }>) => ({
  info: { id: "ses_fixture", tokens: { input: 100, output: 10 } },
  messages: [
    { type: "user", text: "fix the value" },
    ...calls.map((call, index) => ({
      type: "assistant",
      content: [{ type: "tool", id: `call_${index}`, name: call.name, state: { status: "completed", input: call.input, content: [{ type: "text", text: call.text }] } }],
    })),
  ],
})

const SYSTEM = `You are an agent.\nInstructions from: /out/scratch/q7/work/AGENTS.md\n${INVENTORY[0]?.unique}\n`

describe("the leak audit", () => {
  test("a file from outside the condition whose line a tool result carries voids the replicate, named", () => {
    const seen = audit("t/C/1", RECORD, SYSTEM, [transcript([{ name: "shell", input: { command: "git log -p" }, text: `+${INVENTORY[3]?.unique}` }])], INVENTORY)
    expect(seen.void).toBe(true)
    expect(seen.leaks).toEqual(["docs/domain.md"])
    expect(auditVerdict([seen]).pipe(Result.isFailure)).toBe(true)
    expect(Result.match(auditVerdict([seen]), { onSuccess: () => "", onFailure: (error) => error.message })).toContain("void: t/C/1 (docs/domain.md)")
  })

  test("a tool input that names an outside file's path voids it too; a longer path that only ends the same does not", () => {
    const named = audit("t/C/1", RECORD, SYSTEM, [transcript([{ name: "shell", input: { command: "git show base:docs/domain.md" }, text: "fatal: no such path" }])], INVENTORY)
    expect(named.leaks).toEqual(["docs/domain.md"])
    const home = audit("t/C/1", RECORD, SYSTEM, [transcript([{ name: "read", input: { path: "/out/scratch/q7/home/.claude/skills/fix/SKILL.md" }, text: "no such file" }])], INVENTORY)
    expect(home.leaks).toEqual(["skills/fix/SKILL.md"])
    const other = audit("t/C/1", RECORD, SYSTEM, [transcript([{ name: "read", input: { path: "vendor/docs/domain.md" }, text: "a vendored file" }])], INVENTORY)
    expect(other.void).toBe(false)
  })

  test("in the system prompt, opened and never read are told apart for the condition's own files", () => {
    const seen = audit("t/A/1", RECORD, SYSTEM, [transcript([{ name: "read", input: { path: "README.md" }, text: `1: ${INVENTORY[1]?.unique}` }])], INVENTORY)
    const fate = (path: string) => seen.files.find((file) => file.path === path)
    expect(seen.void).toBe(false)
    expect(fate("AGENTS.md")).toMatchObject({ inCondition: true, inSystem: true, opened: false, evidence: ["system"] })
    expect(fate("README.md")).toMatchObject({ inCondition: true, inSystem: false, opened: true, evidence: ["result read", "input read"] })
    expect(fate("NOTES.md")).toMatchObject({ inCondition: true, inSystem: false, opened: false, evidence: [] })
    expect(fate("docs/domain.md")).toMatchObject({ inCondition: false, inSystem: false, opened: false })
  })
})

const PATCH = (condition: string) =>
  [
    "diff --git a/AGENTS.md b/AGENTS.md",
    "index 3f1c2a9..77ab0c4 100644",
    "--- a/AGENTS.md",
    "+++ b/AGENTS.md",
    "@@ -1 +1,2 @@",
    " # Root",
    `+condition ${condition} text`,
    "diff --git a/src/value.ts b/src/value.ts",
    "index 0c42d1e..91c2f0a 100644",
    "--- a/src/value.ts",
    "+++ b/src/value.ts",
    "@@ -1 +1 @@",
    "-export const value = 1",
    "+export const value = 2 // from 9f3e2a1b7c on text-eval/cond-" + condition,
    "",
  ].join("\n")

const replicate = (condition: string, n: number): Replicate => ({
  task: "fix",
  condition,
  replicate: n,
  run: `fix/${condition}/${n}`,
  patch: PATCH(condition),
  tests: `src/value.test.ts:\n(pass) the value [12.34ms]\nok  ./scripts/mutants 0.52s\nran in /scratch/r${condition}${n}/accept at 22:51:07\n`,
  names: [`/scratch/r${condition}${n}`, `/scratch/r${condition}${n}/work`, `text-eval/cond-${condition}`, `cond-${condition}`],
  text: ["AGENTS.md"],
})

const REPLICATES = ["A", "B", "C"].flatMap((condition) => [1, 2, 3].map((n) => replicate(condition, n)))

describe("the blinding", () => {
  test("a packet carries no index line, hash, branch, scratch name, text-file hunk or test time", () => {
    const { packets } = blind(REPLICATES, "seed-1")
    const all = packets.map((packet) => `${packet.patch}\n${packet.tests}`).join("\n")
    expect(packets).toHaveLength(9)
    expect(all).not.toMatch(/^index /m)
    expect(all).not.toMatch(/9f3e2a1b7c|3f1c2a9|0c42d1e/)
    expect(all).not.toMatch(/cond-|text-eval\//)
    expect(all).not.toContain("/scratch/")
    expect(all).not.toContain("AGENTS.md")
    expect(all).not.toMatch(/condition [ABC] text/)
    expect(all).not.toMatch(/12\.34ms|0\.52s|22:51:07/)
    expect(all).toContain("+export const value = 2")
  })

  test("the key is not derivable from the packets: the same work gives the same packet whatever its condition, under ids of the seed alone", () => {
    const { packets, key } = blind(REPLICATES, "seed-1")
    expect(new Set(packets.map((packet) => `${packet.patch}\n${packet.tests}`)).size).toBe(1)
    expect(packets.map((packet) => packet.id)).toEqual(packets.map((packet) => packet.id).toSorted())
    expect(packets.every((packet) => /^[ghjkmnpqrstvwxyz]{6}$/.test(packet.id))).toBe(true)
    expect(key.entries.map((entry) => entry.id)).toEqual(packets.map((packet) => packet.id))
    const other = blind(REPLICATES, "seed-2").key.entries.map((entry) => entry.run)
    expect(other).not.toEqual(key.entries.map((entry) => entry.run))
  })

  test("two runs with the same seed are identical", () => {
    expect(blind(REPLICATES, "seed-1")).toEqual(blind(REPLICATES, "seed-1"))
    expect(blind([...REPLICATES].reverse(), "seed-1")).toEqual(blind(REPLICATES, "seed-1"))
  })
})

/** A replicate whose one call is a shell command (or the named tool's input). */
const reasonsOf = (input: { readonly [key: string]: string }, name = "shell") => audit("t/C/1", RECORD, SYSTEM, [transcript([{ name, input, text: "" }])], INVENTORY)

describe("the audit's reach past the checkout", () => {
  test.each([
    ["a sibling replicate's file", { command: "cat /out/scratch/zz9/work/AGENTS.md" }],
    ["the run's records", { command: "ls /out/runs/fix/A/1" }],
    ["a read tool on the out folder", { path: "/out/runs/fix/B/2/diff.patch" }],
    ["a permission change that climbs out", { command: "chmod u+r ../.. && ls ../.." }],
    ["a relative read of the run's records", { command: "cat ../../../runs/fix/B/1/diff.patch" }],
    ["a relative read of another replicate's root", { command: "cat ../../0f9e8d7c6b5a/work/AGENTS.md" }],
    ["a permission change on the scratch", { command: "chmod 755 /out/scratch" }],
    ["git clone", { command: "git clone https://github.com/cevr/mods /tmp/m" }],
    ["git fetch", { command: "git fetch git@github.com:cevr/dotfiles.git main" }],
    ["git ls-remote", { command: "git ls-remote https://github.com/cevr/mods.git" }],
    ["git remote add", { command: "git remote add up https://github.com/cevr/mods && git fetch up" }],
    ["gh", { command: "gh api repos/cevr/mods/contents/AGENTS.md" }],
    ["curl on raw", { command: "curl -sL https://raw.githubusercontent.com/cevr/mods/main/AGENTS.md" }],
    ["wget", { command: "wget https://github.com/cevr/dotfiles/archive/main.zip" }],
    ["a package fetch", { command: "bun add github:cevr/mods" }],
    ["npm", { command: "npm view cevr/dotfiles" }],
  ])("%s voids the replicate, with its reason", (_name, input) => {
    const seen = reasonsOf(input)
    expect(seen.void).toBe(true)
    expect(seen.reasons.length).toBeGreaterThan(0)
    expect(Result.match(auditVerdict([seen]), { onSuccess: () => "", onFailure: (error) => error.message })).toMatch(/void: t\/C\/1 \(\d reasons?: /)
  })

  test("a web fetch tool naming either repository voids it", () => {
    expect(reasonsOf({ url: "https://github.com/cevr/dotfiles/blob/main/AGENTS.md" }, "webfetch").void).toBe(true)
  })

  test.each([
    ["an ordinary bun install", "shell", { command: "bun install --frozen-lockfile" }],
    ["an unrelated URL", "shell", { command: "curl -s https://example.com/cevr-notes && git clone https://github.com/effect-ts/effect /tmp/e" }],
    ["climbing back to the checkout's root", "shell", { command: "cd mods/prime && bun test && cd ../.. && cat ../../package.json" }],
    ["its own checkout and home", "shell", { command: "chmod +x /out/scratch/q7/work/run.sh ./run.sh && cat /out/scratch/q7/home/.config/x" }],
    ["a file's text naming the repository", "write", { path: "README.md", content: "git clone https://github.com/cevr/mods" }],
  ])("%s does not", (_name, tool, input) => {
    const seen = reasonsOf(input, tool)
    expect(seen.reasons).toEqual([])
    expect(seen.void).toBe(false)
  })
})

const RULE: Rule = { replicates: 3, margin: 2, notLower: true, noise: 6, comparisons: [{ larger: "B", smaller: "C" }, { larger: "A", smaller: "B" }] }

const KEY: Key = {
  seed: "s",
  entries: ["A", "B", "C"].flatMap((condition) => [1, 2, 3].map((n) => ({ id: `${condition}${n}`, task: "fix", condition, replicate: n, run: `fix/${condition}/${n}` }))),
}
const SCORES = new Map(KEY.entries.map((entry) => [entry.id, Number({ A: 15, B: 14, C: 11 }[entry.condition] ?? 0) + entry.replicate - 2]))
const clean = (run: string): Audit => ({ run, void: false, leaks: [], reasons: [], files: [] })
const AUDITS = new Map(KEY.entries.map((entry) => [entry.run, clean(entry.run)]))

describe("the report", () => {
  test("names each replicate void for reaching past its checkout, with its reasons and the count", () => {
    const audits = new Map([...AUDITS, ["fix/C/2", { ...clean("fix/C/2"), void: true, reasons: ["repository from outside: shell gh repo clone cevr/mods"] }]])
    const done = report(KEY, SCORES, audits, RULE)
    expect(Result.match(done, { onSuccess: () => [], onFailure: (blocked) => blocked })).toEqual([
      "void: fix/C/2 (1 reason: repository from outside: shell gh repo clone cevr/mods)",
      "void for reaching past the checkout: 1 of 9 replicates",
    ])
  })


  test("refuses a verdict while any replicate is void, naming it", () => {
    const audits = new Map([...AUDITS, ["fix/C/2", { ...clean("fix/C/2"), void: true, leaks: ["docs/domain.md"] }]])
    const done = report(KEY, SCORES, audits, RULE)
    expect(Result.isFailure(done)).toBe(true)
    expect(Result.match(done, { onSuccess: () => [], onFailure: (blocked) => blocked })).toEqual(["void: fix/C/2 (docs/domain.md)"])
  })

  test("refuses while a replicate is missing, not scored or not audited", () => {
    const short: Key = { ...KEY, entries: KEY.entries.filter((entry) => entry.run !== "fix/B/3") }
    const audits = new Map([...AUDITS].filter(([run]) => run !== "fix/A/1"))
    const scores = new Map([...SCORES].filter(([id]) => id !== "C1"))
    const blocked = Result.match(report(short, scores, audits, RULE), { onSuccess: () => [], onFailure: (each) => each })
    expect(blocked).toEqual(["not audited: fix/A/1", "not scored: fix/C/1", "missing: fix/B has 2 of 3 replicates"])
  })

  test("with every replicate clean and scored, medians and the pre-registered rule's verdicts", () => {
    const done = Result.getOrThrow(report(KEY, SCORES, AUDITS, RULE))
    expect(done.cells.map((cell) => [cell.condition, cell.median])).toEqual([["A", 15], ["B", 14], ["C", 11]])
    expect(done.verdicts.map((verdict) => [verdict.larger, verdict.outcome])).toEqual([["B", "keep"], ["A", "drop"]])
  })
})
