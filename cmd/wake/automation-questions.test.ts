// The fold's open questions (mods/wake/SPEC.md): what the plan (automations-one/plan.md) and the binding decisions
// leave open, and what would differ from today's `wake`, `monitor`, `wake_cancel` and `wake_list`.
//
// Each test.todo is a question, not a decision: the laws beside this file (automation-*.sim.test.ts) pin only what
// was decided, and say here what they assume meanwhile. An implementor may not answer one by landing past it.
import { describe, test } from "bun:test"

describe("the fold: R0, the pin", () => {
  test.todo(
    "Q0 run-now: the plugin API on a315cb00 is create, list, delete (no run; run-now is the HTTP route automation.run). No law here needs it. Does a later row (a parked far-future row fired by a job's end, a scenario that wants a fire at once)?",
  )
})

describe("the fold: compatibility of wake, monitor, wake_cancel and wake_list (names, inputs and letters stay; what differs)", () => {
  test.todo(
    "Q1 ids: does a wake keep an id of its own (today w…) in receipts, letters, wake_list and wake_cancel, or take its row's aut_ id? The laws read the id the tool answers with and ask only that the row names it. A repeating alarm and a refused fire change rows (an at row ends, a new one is written): the id the agent holds must not move.",
  )
  test.todo(
    "Q2 intervalSeconds: under 15 s it is set at 15 s and the answer says so (pinned). Is an interval under 1 s still refused (today: intervalSeconds must be at least 1), or clamped with the rest? Does the monitor tool's description name the floor?",
  )
  test.todo(
    "Q3 the clamp's words: the law asks only that the answer names 15 s and says more than a monitor asked at 15 s. What does it say, and does the set RPC (tray, migrate-schedules) answer the same?",
  )
  test.todo(
    "Q4 a monitor's deadline: the row's program compares the clock at each run, so 'give up and wake anyway' is told up to one interval (15 s or more) after timeoutSeconds, where today it is told at the deadline. Accepted?",
  )
  test.todo(
    "Q5 a check's length: checks run detached, so a check may run past the automation run's 30 s; today one check is cut at 60 s (CHECK_TIMEOUT_MS). Does the 60 s cut stay, and is its timeout told as today ('the check ran out of time')? The plan's M2 and M3 (a timeout told once; a check that ends while the server is down told once after the start) are not in this spec's brief: R1's, or a later unit's?",
  )
  test.todo(
    "Q6 wake_list and last output: the row keeps the monitor's last output and the pane shows it. Does wake_list show it too? The pane's 'last check' is today 'since this server started'; kept by the row it survives a restart. Intended?",
  )
  test.todo(
    "Q7 a deleted session: today its alarms and monitors go with it; upstream keeps the automation of a deleted session (plan section 5: inferred, the row pauses). Do the rows go, as the entries do today?",
  )
  test.todo(
    "Q8 a fired or cancelled row: the laws ask only that it no longer runs. Does it stay in the automation list as done, or is it deleted, so the list holds only what is pending?",
  )
  test.todo(
    "Q9 a refused fire: its new row is due later (pinned: later than now, and it arrives once the session takes letters). How much later? Today the fire goes again after 30 s.",
  )
})

describe("the fold: batching (owner 2026-12-06: 'intersecting automations can just be printed out all at once')", () => {
  test.todo(
    "Q10 the batch letter: one message naming every row, in due order, each note verbatim and each one's lateness (pinned). What are its first line, its one-row description in the transcript, and its metadata (today one id, kind, mode, tick, firedAt and lateMs per message; the dock and the tray read them)? One alarm alone keeps today's letter.",
  )
  test.todo(
    "Q11 what batches: alarms due together do (pinned). Does a monitor's met condition, or a job's end, that falls in the same tick share their message?",
  )
  test.todo(
    "Q12 modes in one batch: a wake alarm and a notify alarm due together: one message that starts a turn, or the notice kept apart for the next turn?",
  )
  test.todo(
    "Q13 newSession: an alarm that starts a fresh session is assumed outside any batch (it sends this session nothing). Right?",
  )
  test.todo(
    "Q14 how close is 'together' while a server runs: one due instant, and due times all past at a start, are pinned. Two alarms a second apart, or within one sleep of the scheduler (up to 30 s on the pin): one message or two? In due order, which goes first of two rows due at the same instant?",
  )
  test.todo(
    "Q15 sessions: rows of two sessions due together are assumed one message for each session. Right?",
  )
})
