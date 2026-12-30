// @reads mods/orchestrate/orchestrator.md
// The agents.json this repo ships decodes with the schema the plugin loads it by. Its roles come from the orchestrate
// skill dir in dotfiles (protocol.md); its orchestrator section is mods/orchestrate/orchestrator.md, compiled by
// scripts/agents.ts, and the shipped section and role efforts are that file's as it stands.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Generated } from "../mods/orchestrate/role.ts"
import written from "../mods/orchestrate/agents.json"
import { SUBAGENT_SKILLS } from "../mods/orchestrate/subagent-skills-table.ts"
import { effortOf, orchestratorRules, orchestratorSection } from "./agents.ts"

const source = orchestratorRules()

test("the shipped agents.json decodes", () => {
  expect(() => Schema.decodeUnknownSync(Generated)(written)).not.toThrow()
})

test("the shipped orchestrator section and role efforts are orchestrator.md's as it stands (run `bun run agents` after an edit)", () => {
  expect(written.orchestrator.section).toBe(orchestratorSection(source))
  expect({ implementor: written.agents.implementor.effort, verifier: written.agents.verifier.effort, worker: written.agents.worker.effort }).toEqual({
    implementor: effortOf(source, "implementor"),
    verifier: effortOf(source, "verifier"),
    worker: effortOf(source, "worker"),
  })
})

test("each role is denied every skill but the table's, in the shipped agents.json; the orchestrator has no rule of its own", () => {
  expect(Object.keys(written.agents).toSorted()).toEqual(["implementor", "verifier", "worker"])
  for (const [role, agent] of Object.entries(written.agents)) {
    const rules = agent.permissions.filter((rule) => rule.action === "skill")
    expect([role, rules[0]]).toEqual([role, { action: "skill", resource: "*", effect: "deny" }])
    expect([role, rules.slice(1)]).toEqual([role, Object.keys(SUBAGENT_SKILLS).map((resource) => ({ action: "skill", resource, effect: "allow" }))])
  }
  // The orchestrator takes build's permissions and the planner is the owner's config's: neither is written here.
  expect(Object.keys(written.orchestrator).toSorted()).toEqual(["description", "section"])
})

test("the root's rules stay small: under 6,500 characters", () => {
  expect(source.length).toBeLessThan(6_500)
})

test("the root's rules name nothing that was cut, and no skill to load", () => {
  const cut = [/end-of-step/, /round-policy/, /rewrite\.md/, /\bTest strength\b/, /\bOn base\b/, /\bBlocker or Major\b/, /`long run`/, /\bbatch mode\b/, /`single fix`/, /third failed round/, /SKILL\.md/, /load the `?orchestrate`? skill/i]
  expect(cut.filter((pattern) => pattern.test(source))).toEqual([])
})

describe("the owner's kept rules", () => {
  const kept: ReadonlyArray<readonly [string, RegExp]> = [
    ["at most four lanes", /At most four lanes/],
    ["no review step", /there is no review step/],
    ["done is the law red then green and the affected checks", /the law red before and green after, the checks the change affects green/],
    ["the one run covers the built pair, so what it pushed is installable as it stands", /A landing is the verification: one run[^\n]*the built pair[^\n]*pushes that same head, installable as it stands/],
    ["no agent is a step of a run, and nothing verifies after it", /Nothing verifies after a run[\s\S]*never a step of a run/],
    ["a unit without a law is refused", /`hand_back` call names the law in `law`; the land refuses a unit without one/],
    ["a red line sends its unit back by name; no letter means green", /\*\*Fallout\*\* is a letter naming the unit, the line and its log[^\n]*No letter means green/],
    ["subagents ask the orchestrator", /Subagents ask you \(`ask_orchestrator`\)/],
    ["a subagent's ask blocks; the orchestrator answers in its own words or accepts the assumption", /waits blocked until you answer[^\n]*own words[^\n]*text `accept`/],
    ["deploy is reserved", /Reserved[^\n]*\bdeploy\b/],
    ["publish is reserved", /Reserved[^\n]*\bpublish\b/],
    ["paid runs are reserved", /Reserved[^\n]*paid runs/],
    ["a force-push to a shared branch is reserved", /Reserved[^\n]*force-push to a shared branch/],
    ["non-additive format changes are reserved", /Reserved[^\n]*non-additive/],
    ["the Sabbath hold", /\*\*The Sabbath\*\*[^\n]*no agent works/],
    ["a red merge check never pushes", /A red merge check never pushes/],
    ["verification never on Codex", /never verify on Codex/],
    ["every brief ends with the closing line", /`Finish the whole list; be economical\.` as its last line/],
    ["a spec unit's models and failing tests come first; implementors stack on it", /\*\*spec unit\*\*[^\n]*TLA\+[^\n]*everystate[^\n]*failing tests[^\n]*stack on its head/],
  ]
  for (const [name, pattern] of kept) test(name, () => expect(source).toMatch(pattern))
})
