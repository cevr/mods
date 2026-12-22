// What a role's skill list and a refused load say; tests/subagent-skills.test.ts runs both in real OpenCode.
import { expect, test } from "bun:test"
import { Option } from "effect"
import { ORCHESTRATOR, ROLES } from "./role.ts"
import { refusal, withShortSkills } from "./subagent-skills.ts"
import { SUBAGENT_SKILLS } from "./subagent-skills-table.ts"

const entry = (id: string, description: string) => `  <skill>\n    <id>${id}</id>\n    <name>${id}</name>\n    <description>${description}</description>\n  </skill>`
const system = [{ type: "text" as const, text: `before\n${entry("effect", "Long.\nOver two lines.")}\n${entry("own-skill", "Kept.")}\nafter` }]

test("a role's list has the table's descriptions, and a skill the table has not keeps its own; another agent's list is as it was", () => {
  for (const role of ROLES)
    expect(withShortSkills(role, system).map((part) => part.text)).toEqual([`before\n${entry("effect", `${SUBAGENT_SKILLS.effect}`)}\n${entry("own-skill", "Kept.")}\nafter`])
  expect(withShortSkills(ORCHESTRATOR, system)).toBe(system)
})

test("a refusal names the skill's file, or that there is none; an unknown or listed id and another agent get none", () => {
  const registered = [{ id: "docx", path: "/skills/docx/SKILL.md" }, { id: "report", path: "skill://report" }, { id: "effect", path: "/skills/effect/SKILL.md" }]
  expect(refusal("worker", "docx", registered)).toEqual(Option.some("Skill docx is not offered to the worker agent. If the task needs it, read its file instead: /skills/docx/SKILL.md"))
  expect(Option.getOrElse(refusal("worker", "report", registered), () => "")).toContain("It has no file on disk")
  for (const [agent, id] of [["worker", "effect"], ["worker", "gone"], [ORCHESTRATOR, "docx"]] as const) expect(refusal(agent, id, registered)).toEqual(Option.none())
})
