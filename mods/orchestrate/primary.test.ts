import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { messagesWithoutPlanMode, movedTo, systemWithoutPlanMode, withoutPlanMode } from "./primary.ts"

// The fork's plan texts (packages/core/src/plugin/plan.ts), with a scratch plan directory.
const SELECTED = `You are in Plan mode. Discuss the plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:
/nonexistent/loop-probe-x/.opencode/plan

Do not modify any other files or ask a subagent to do so.

You remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch agents.`
const UNSELECTED = "You are no longer the Plan agent, so you are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active."

describe("the orchestrator as the one primary agent", () => {
  test("a root session on build or plan moves to the orchestrator; a child, another agent or none stays", () => {
    expect(movedTo({ agent: "build" })).toEqual(Option.some("orchestrator"))
    expect(movedTo({ agent: "plan" })).toEqual(Option.some("orchestrator"))
    expect(movedTo({ agent: "build", parentID: "ses_parent" })).toEqual(Option.none())
    expect(movedTo({ agent: "orchestrator" })).toEqual(Option.none())
    expect(movedTo({ agent: "implementor" })).toEqual(Option.none())
    expect(movedTo({})).toEqual(Option.none())
  })

  test("plan's texts leave a request's system and messages; everything else is kept as it was", () => {
    const base = "You are OpenCode.\n\nSkills: none."
    expect(withoutPlanMode(base)).toBe(base)
    expect(withoutPlanMode(`${base}\n\n${SELECTED}`)).toBe(base)
    expect(withoutPlanMode(`${UNSELECTED}\n\n${base}`)).toBe(base)
    const kept = { type: "text" as const, text: base }
    expect(systemWithoutPlanMode([kept, { type: "text" as const, text: SELECTED }])).toEqual([kept])
    const user = { role: "user", content: [{ type: "text", text: "Plan mode is a word the owner may type." }] }
    const messages = [
      { role: "system", content: [{ type: "text", text: UNSELECTED }] },
      user,
      { role: "system", content: [{ type: "text", text: `${UNSELECTED}\n\nKeep the tests green.` }] },
      { role: "assistant", content: [{ type: "text", text: SELECTED }] },
    ]
    const out = messagesWithoutPlanMode(messages)
    expect(out).toEqual([user, { role: "system", content: [{ type: "text", text: "Keep the tests green." }] }, messages[3]!])
    expect(out[0]).toBe(user)
  })
})
