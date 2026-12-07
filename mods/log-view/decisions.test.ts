// Open plan decisions for losses measured in plan.md §1C, §2, and §6 (S4).
//
// Each test.todo names an unresolved loss without inventing the decision.
// Implementor rows cannot replace or land past these until the plan decides each one.
import { describe, test } from "bun:test"

describe("log-view open decisions (S4 — plan must decide before landing)", () => {
  test.todo(
    "S4.1 removed session: when sessions.remove(root) cascade-deletes session_v2/session_message/session_part, does the run keep in-flight units (via tombstone, archive, or external log) or accept losing them?",
  )

  test.todo(
    "S4.2 30-day sweep: when 30-day retention runs, do we protect orchestrator session trees forever (never pruning them) or prune at 30d and accept losing >30d units, closed commitments, decisions, and answered questions (or archive them outside session_part)?",
  )

  test.todo(
    "S4.3 non-tool facts: how are non-tool state changes (TUI ctrl+x question dismiss, pool askFor/withdrawFor, terminal bun run gate receipts, CLI doc-put, passNow git checks) captured if the session log is the only source of truth—synthetic records, separate store, or dropped?",
  )

  test.todo(
    "S4.4 another harness: how do external-harness units and sessions (Ergo Antigravity agy-pane, agy-subagent, acp) participate when OpenCode's session log is the source of truth—shared ledger, cross-harness bridge, or OpenCode-only runs?",
  )
})
