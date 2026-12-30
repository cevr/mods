# Wake latch

A subagent start that orchestrate's pace or the Sabbath holds is not refused and not lost: it becomes a latch, a wake entry under the parent. The call answers at once that it latched; the child session exists, marked latched, with no prompt yet; `wake_list` lists the latch with what holds it and when it opens; at its recheck orchestrate decides it again, and once admitted the subagent starts in the background on that same child and its result wakes the parent as any background subagent's does. `wake_cancel` drops it. A latch survives a reload and downtime as an alarm does.

## Sub-features

- `latch-hold`: a held start answers latched, with the hold and when it opens.
- A held verifier follow-up keeps its existing child; if the host cannot mark that child, the request fails and no latch is left to reopen.
- `latch-list`: `wake_list` shows `latch · the worker subagent "<description>" (sessionID: <child>) · held by the pace: <reason> · opens <time>`.
- `latch-recheck`: decided again while still held, it latches again with the new times. A soft hold (the spend-evenly line alone) latches every role that takes no fallback, an implementor included; it opens when the pace does: the line catching up, a natural weekly reset, or a reset the pool claimed and observed giving back room.
- `latch-open`: once admitted, it starts in the background on its child; the result wakes the parent.
- `latch-cancel`: `wake_cancel` drops it; the child's mark reads cancelled.
- `latch-keep`: a reload or downtime keeps it, firing at once when overdue.
- `wake-alarm`: the plain alarm and monitor the same plugin keeps (`wake`, `monitor`, `wake_list`, `wake_cancel`, `job`).

## How to get to it (user POV)

- The agent's `subagent` call while the pace holds new agents, or on the Sabbath.
- `wake_list` and `wake_cancel`, direct (a root session's; a subagent is refused the wake tools).
- Prime's rows: the latched subagent's row reads `Latched` with its hold and when it opens.

## Driving it with the world

- **Preconditions:** orchestrate and wake loaded for one location, and a pace that holds: the suite's stand-in pool plugin holds every new agent for the first twelve seconds, then admits.
- **States:** held (latched), open, cancelled, a reload. Error is `cmd/wake/wake-faults.sim.test.ts` (failed writes, downtime). Loading is `n/a`.
- **World suites:** `cmd/orchestrate/launch-agreement.sim.test.ts`, `cmd/orchestrate/orchestrate-latch.sim.test.ts`, `cmd/orchestrate/orchestrate-latch-continue.sim.test.ts`, `cmd/orchestrate/orchestrate-latch-answer.sim.test.ts`, `cmd/orchestrate/orchestrate-codex-named.sim.test.ts`, `cmd/orchestrate/orchestrate-fast.sim.test.ts` (a fast start the pace holds latches and opens on its fast mode), `cmd/wake/wake.sim.test.ts`, `cmd/wake/wake-faults.sim.test.ts`, `cmd/wake/wake-repeat.sim.test.ts`, `cmd/wake/job.sim.test.ts`, `cmd/wake/job-events.sim.test.ts`, `cmd/wake/handles.sim.test.ts` (the kernel calls' handle registry), and, since the latch's decision runs through orchestrate's whole server (its pace, its Sabbath, its starts), every orchestrate suite: `cmd/orchestrate/orchestrate.sim.test.ts`, `cmd/orchestrate/canary.sim.test.ts`, `cmd/orchestrate/canary-follow-up.sim.test.ts`, `cmd/orchestrate/secrets.sim.test.ts`, `cmd/orchestrate/secrets-follow-up.sim.test.ts`, `cmd/orchestrate/commitments.sim.test.ts`, `cmd/orchestrate/commitments-callers.sim.test.ts`, `cmd/orchestrate/record-model.sim.test.ts`, `cmd/orchestrate/lanes.sim.test.ts`, `cmd/orchestrate/lost.sim.test.ts`, `cmd/orchestrate/orchestrate-faults.sim.test.ts`, `cmd/orchestrate/idle-root.sim.test.ts`, `cmd/orchestrate/idle-root-property.sim.test.ts`, `cmd/orchestrate/orch-tools.sim.test.ts`, `cmd/orchestrate/orch-tools-surface.sim.test.ts`, `cmd/orchestrate/step-field.sim.test.ts`, `cmd/orchestrate/orch-tools-model.sim.test.ts`, `cmd/orchestrate/batch-files.sim.test.ts`, `cmd/orchestrate/batch-files-lands.sim.test.ts`, `cmd/orchestrate/pool-status.sim.test.ts`, `cmd/orchestrate/compaction-ledger.sim.test.ts`, `cmd/orchestrate/digest-start.sim.test.ts`, `cmd/orchestrate/asking.sim.test.ts`, `cmd/orchestrate/orchestrator.sim.test.ts`, `cmd/orchestrate/retention-index.sim.test.ts`, `cmd/orchestrate/verify-before-land.sim.test.ts`. A drive runs a suite once however many features list it, `cmd/orchestrate/ask-hold-exits.sim.test.ts`, `cmd/orchestrate/ask-interleavings.sim.test.ts`, `cmd/orchestrate/ask-outlasts-cut.sim.test.ts`, `cmd/orchestrate/checkpoint-log.sim.test.ts`, `cmd/orchestrate/checkpoint-switch.sim.test.ts`, `cmd/orchestrate/checkpoint.sim.test.ts`, `cmd/orchestrate/commitments-turn.sim.test.ts`, `cmd/orchestrate/compaction-note.sim.test.ts`, `cmd/orchestrate/held-notice.sim.test.ts`, `cmd/orchestrate/held-start.sim.test.ts`, `cmd/orchestrate/logview-sync.sim.test.ts`, `cmd/orchestrate/lv2-equivalence.sim.test.ts`, `cmd/orchestrate/lv2-idempotence-order.sim.test.ts`, `cmd/orchestrate/lv2-no-leak.sim.test.ts`, `cmd/orchestrate/lv2b-size.sim.test.ts`, `cmd/orchestrate/merge-queue.sim.test.ts`, `cmd/orchestrate/merge-queue-trace.sim.test.ts`, `cmd/orchestrate/orchestrate-effort.sim.test.ts`, `cmd/orchestrate/orchestrate-family.sim.test.ts`, `cmd/orchestrate/orchestrate-tree.sim.test.ts`, `cmd/orchestrate/pass-recorded.sim.test.ts`, `cmd/orchestrate/progress-line.sim.test.ts`, `cmd/orchestrate/queue-false.sim.test.ts`, `cmd/orchestrate/quiet-reads.sim.test.ts`, `cmd/wake/automation-alarm.sim.test.ts`, `cmd/wake/automation-batch.sim.test.ts`, `cmd/wake/automation-migration.sim.test.ts`, `cmd/wake/automation-monitor.sim.test.ts`, `cmd/wake/automation-pane.sim.test.ts`, `cmd/wake/automation-rulings.sim.test.ts`, `cmd/wake/cell-row.sim.test.ts`, `cmd/wake/lv2-job-end.sim.test.ts`, `cmd/wake/lv2b-job-end.sim.test.ts`, `cmd/wake/restart-wakes-open-work.sim.test.ts`, `mods/wake/opencode/inbox.sim.test.ts`, `mods/wake/opencode/quiet-end.sim.test.ts`, `cmd/wake/shell-end-orders.sim.test.ts`, `cmd/wake/shell-end.sim.test.ts`, `cmd/wake/turn-handles.sim.test.ts`
- **Code:** `mods/wake/`, `cmd/wake/`, `mods/orchestrate/`, `cmd/orchestrate/`, `sim/`; `tests/owned.ts`, `tests/scratch.ts` (the spawn helper and scratch folders its real checks run through: a change to them is due on every such check)
- **Regression:** `mods/wake/*.test.ts`.

1. **Hold.** The parent's model calls `subagent` with `{ "agent": "worker", "description": "Check the export", … }` while the pace holds. The answer says it latched; the child exists with its `latch` mark.
2. **List.** The parent calls `wake_list`. The answer names the latch, the subagent, its child, the hold and when it opens.
3. **Open.** Time moves past the hold (`world.until`); the latch is decided again, admitted, and the worker runs on the same child, its report waking the parent.

## Driving it with real OpenCode

- **Real:** `tests/prime-latch.test.ts`, `tests/wake.test.ts`

A scratch server has no pool, so nothing holds a start: a latch is unreachable there by a user path (report it so). Its drawn row is proved by `tests/prime-latch.test.ts` (`scenarios/prime-latch.ts`). The plain alarm is reachable:

1. **Alarm.** Type `verify: call wake {"afterSeconds":600,"note":"verify wake"}`, Enter. Wait for `the alarm starts a new turn`: the turn's last line is the tool answer's last (the call itself shows folded as `+ 1 tool`).
2. **List.** Type `verify: call wake_list {}`, Enter. The answer lists the alarm and its note.
3. **Cancel.** Type `verify: call wake_cancel {"id":"<the id from step 1>"}`, Enter; `wake_list` again answers no pending entry.
4. **Proof.** Snapshot after each step into `$EVIDENCE/wake-latch/`.

## Gotchas

- `verify:seed` loads wake with `backstop: "off"`: its OS jobs stay in memory, so nothing outlives the scratch server. Never seed wake with the cron backstop.
- On the Sabbath (Friday sunset to Saturday sunset at the host) orchestrate latches every role start; a real run then latches with no pool at all.
- A subagent calling `wake` is refused: drive the wake tools from a root session.
