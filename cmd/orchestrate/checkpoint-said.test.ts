// The note after a checkpoint: what that text says whole is left to it, and nothing else is.
import { expect, test } from "bun:test"
import { ledgerText, SubagentNow } from "@dotfiles/opencode-orchestrate/ledger"
import { DateTime, Option } from "effect"
import { saidBy } from "./checkpoint-said.ts"

const DUE = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-04T15:00:09Z"))

test("what the checkpoint above says is left to it; what it cut, did not read or only resembles is said in full", () => {
  const item = (text: string, state = "next") => ({ text, state, detail: Option.none<string>() })
  const wake = { kind: "monitor", note: "CI", dueAt: DUE }
  const child = (id: string) => SubagentNow.cases.Running.make({ child: { child: id, agent: "implementor", description: Option.some("implementor alpha r1"), startedAt: 1, calledAt: 1 } })
  const checkpoint = [
    "## Queue: items not done",
    "- queue:land [ses_r/msg_1] [next] Land alpha two (waits on his answer to q1)",
    "- queue:gate [ses_r/msg_1] [running] Run the gate",
    "- queue:long [ses_r/msg_1] [next] One two three …",
    "## Subagents running",
    "- subagent:ses_a [ses_r/msg_2] implementor: implementor alpha r1",
    "## Alarms, monitors and latches (read from its store, not the log)",
    "- wake_1 monitor due 2026-11-04T15:00:09.000Z: CI",
    "## His turns since the checkpoint before, verbatim",
    "- [ses_r/msg_3] Land alpha",
  ].join("\n")
  const held = { queue: [item("Land alpha two"), item("Run the gate", "waiting"), item("Land alpha"), item("One two three four")], wakes: [wake], jobs: [] }
  expect(ledgerText(held, [child("ses_a"), child("ses_b")], saidBy(checkpoint)).split("\n")).toEqual([
    "Your ledger, as it stood at the compaction:",
    "Queue, not done, beside what the checkpoint above lists:",
    "- [next] Land alpha",
    "- [next] One two three four",
    "Subagents now:",
    "- ses_a (implementor): running",
    "- ses_b (implementor alpha r1): running",
    "Wakes and monitors: as the checkpoint above lists them; no job runs.",
  ])
  const unread = "## Queue: items not done\n- UNREAD: the session's log did not read"
  expect(ledgerText(held, [], saidBy(unread))).toBe(ledgerText(held, []))
})
