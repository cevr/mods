# Wakes, monitors and alarms as automations: the spec for R0 to R2, R5 and batching

Owner (2026-12-06): "is it possible for us to use what we use wakes and monitors for and … fold it into automation so we have one concept, yet have the benefits of all three"; "intersecting automations can just be printed out all at once … we can just kind of batch"; "remember to change the dock as well … we have a wake tab".

Plan: `automations-one/plan.md`, shape A: the tool names stay, and each `wake` and `monitor` writes a row in OpenCode's automation store whose Code Mode program calls guarded tools of ours. This file states what rows R0, R1, R2 and R5 and the batching decision promise, each as a law with a failing test or a checked model. It holds no product code.

## Decisions that bind

- Fold with batching: rows due together arrive at the session as ONE message. No fixed spacing between fires.
- Monitor interval floor: 15 s (the pin's `MIN_CODE_INTERVAL`).
- No fork change of any kind. The plugin API on the pin has no run-now, so no law here may need one, and none does.
- Checks run detached from the session and from the row's run.
- `job` and the OS backstop are not folded (R4 is out). Latches (R3) and hand-written rows (R6) are out of this spec.
- The dock's Wakes and Monitors tabs read the same store and show what `wake_list` shows (R5 is required).

## Words

| Word | Meaning |
|---|---|
| row | One automation in OpenCode's store (`Automation.Info`: id `aut_…`, name, trigger, action, status, `nextDueAt`, `runCount`, `lastOutput`, `state`). |
| fire | A row's run that owes its session a letter: an alarm's time came, or a monitor's condition was met. |
| letter | The short synthetic message a fire arrives in (`mods/wake/message.ts`), metadata `source: "wake"`. |
| tick | One pass of the scheduler over the rows that are due. |
| batch | The fires one tick owes one session, delivered as one letter. |
| mark | The durable record that a row's fire was delivered: the row no longer runs. |

## Laws

Every sim test runs `cmd/wake/server.ts`'s plugin on the simulated host at 20 seeds. The store is read as a plugin reads it on the pin, `ctx.experimental.automation.list({ sessionID })` (`cmd/wake/automation-laws.ts`). "Fails today" is the assertion each test stops at on `a60a3276`.

| ID | Law | Test or model | Fails today with |
|---|---|---|---|
| R0 | The automations the fold builds on are what the pin installs: a plugin creates a code row for a session, lists it, the scheduler runs it at its time, the program's call of a plugin tool carries `context.automation.id` and a message id naming the row, the list then shows it `done` after one run, and delete removes it. | `cmd/wake/automation-pin.test.ts` (real boot of the fork, probe `cmd/wake/fixtures/automation-probe/server.ts`) | Passes on pin `a315cb00`: it is the trace, and stays as the guard for a later fork merge. |
| M1 | A monitor is one row of the session's automation list, the same row from check to check, and the row keeps its last check's output. A quiet check asks the model nothing and sends nothing. The met condition is exactly one message (today's letter) and one turn; then the row no longer runs. | `cmd/wake/automation-monitor.sim.test.ts` (first test) | `automation-monitor.sim.test.ts:70`: expected one `every` row that ran and keeps "waiting", received `[]`. |
| M-floor | An interval under 15 s is set at 15 s: the answer names 15 s and says more than a monitor asked at 15 s does, no two checks are closer than 15 s, and `wake_list` shows 15 s. | `cmd/wake/automation-monitor.sim.test.ts` (second test) | `:107`: expected the answer to contain "every 15s", received "… every 2s …". |
| W1 | An alarm is one `at` row until it fires. One fire is one message across a reload, an outage and failed writes of the plugin's storage at any point around the due time; fired, it is marked once and nothing fires again. | `cmd/wake/automation-alarm.sim.test.ts` (first test); `mods/wake/Batch.tla` `FiredOnce` | `automation-alarm.sim.test.ts:52`: expected `["at"]`, received `[]`. |
| W2 | A fire the session refuses (it is archived) is written again as a row due later, never lost; the alarm keeps its id in `wake_list`; the fire arrives once when the session takes letters again. | `cmd/wake/automation-alarm.sim.test.ts` (second test); `Batch.tla` `NeverLost` | `:100`: expected one `at` row due later, received `[]`. |
| W3 | A fire late by an outage says how late, measured from the row's due time, which is the alarm's. | `cmd/wake/automation-alarm.sim.test.ts` (third test) | `:126`: expected the row's due time `[1000000180000]`, received `[]`. |
| B1 | Alarms due at one instant arrive as one message naming each, with each note verbatim, and start one turn; each is marked fired once. | `cmd/wake/automation-batch.sim.test.ts` (first test); `Batch.tla` `DueTogetherOneMessage` | `automation-batch.sim.test.ts:61`: expected 1 message, received 3. |
| B2 | Alarms that came due while no server ran arrive at its start as one message, in due order, each with how late it is; a reload after it fires nothing again. | `cmd/wake/automation-batch.sim.test.ts` (second test) | `:98`: expected 1 message, received 3. |
| B3 | A run with a reload in the second after the first due time (between a delivery and its marks), failed writes, or an outage over one or all due times is a behaviour of `Batch.tla`: no row named twice, none lost, rows due together in one message. | `cmd/wake/automation-batch.sim.test.ts` (third test, `tests/spec-trace.ts` `conformTo`); its teeth `cmd/wake/batch-trace.test.ts` (passes: it checks the trace reader, not the product) | `:169`: expected "conforms", received "mismatch: Deliver can happen here, but it does not produce the observed values." |
| P1 | The dock's Wakes and Monitors tabs show `wake_list`'s entries, each is one running row of the session's automation list, which runs nothing else; the Monitors tab's last output line is what the row keeps; a cancel from the pane and a fire take the entry out of all three together. | `cmd/wake/automation-pane.sim.test.ts` | `automation-pane.sim.test.ts:97`: expected each entry to be one row `[1,1,1,1,1]`, received `[0,0,0,0,0]`. |

None of the laws needs run-now: each row runs at its own time on the host's clock, or at the server's start.

## The model: `mods/wake/Batch.tla`

Three rows (`a` and `b` due at tick 1, `c` at tick 2), one inbox, one server that stops anywhere. Steps: `Advance`, `Claim` (the tick takes every owed row as one durable batch), `Deliver` (one message under an id the claim fixes; the host stores an id once), `MarkRow`, `Close`, `Refuse`, `Crash`, `Start`. Checked by `bun scripts/spec.ts mods/wake/Batch.tla`.

| Invariant | Promise |
|---|---|
| `FiredOnce` | One fire is named in one message, also across a stop (W1). |
| `NeverLost` | A row marked fired is in the inbox, or still owed by a batch that survives a stop (W2). |
| `DueTogetherOneMessage` | Rows due together arrive in one message (BATCH). |
| `NeverEarly` | No row is named before it is due. |

| Configuration | States | Result |
|---|---|---|
| `Batch.cfg` (the design) | 110 | every invariant holds |
| `Batch.mutant.cfg` (rows marked before the delivery, the batch in memory) | 242 | breaks `NeverLost`, as expected |
| `Batch.perrow.cfg` (a message for each row) | 210 | breaks `DueTogetherOneMessage`, as expected |
| `Batch.volatile.cfg` (delivery first, but the batch only in memory) | 742 | breaks `FiredOnce` and `DueTogetherOneMessage`, as expected |
| `Batch.refused.cfg` (a refused delivery ends its rows, as upstream's failed `at` row) | 74 | breaks `NeverLost`, as expected |
| `Batch.witness.cfg` (the design) | 110 | reaches the stop between a delivery and its marks, and the end with every row delivered and marked |

What the model asks of the design: the batch a tick takes must survive a stop before it is delivered under a fixed id, and a row is marked only once its message is in the inbox. A batch kept only in memory names a row twice when another row comes due during the stop (`Batch.volatile.cfg`).

## What stays as it is

- The tool names `wake`, `monitor`, `wake_cancel`, `wake_list` (`mods/wake/tools.ts` `NAMES`), their inputs (`WakeInput`, `MonitorInput`, `CancelInput`, `ListInput`) and their letters (`mods/wake/message.ts`). The tests that pin them today stay green and may not be weakened: `mods/wake/message.test.ts`, `mods/wake/wake.test.ts`, `cmd/wake/server.test.ts`, and the letters the laws above read (`⏰ Wake <id> fired`, `⏰ Monitor <id> matched`, `Note: <note>`, `It fired <span> late: no OpenCode server was running at …`, the metadata `source`, `kind`, `id`, `outcome`, `firedAt`, `lateMs`).
- With the store assertions taken out, every law's other assertions hold on `a60a3276` except the floor and the batch (run once in scratch, 20 seeds each): the laws ask for nothing else new.
- `job`, the OS backstop, notices, latches and the handle registry.

What differs, or is open, is a question in `cmd/wake/automation-questions.test.ts` (Q0 to Q15), not a decision here.

## What the implementor needs that is not there

- The simulated host does not model `ctx.experimental.automation` (`sim/context.ts` `OPERATIONS`): a read of it is an unmodelled reach, and the laws read no rows. The world needs the store (create, list, delete), the scheduler's tick and a Code Mode run of a row's program, each with a law in `sim/host-laws.ts` held to the pin by `tests/host-laws.test.ts`. R0's probe shows what to model: an `at` row runs once at its time, the tool call carries `context.automation.id` and a message id naming the row, and the row is `done` with `runCount` 1.
- Existing tests set monitors under 15 s (the plan counts 14: sims, scenarios and unit tests at 1, 3, 5 or 10 s). They move to 15 s or more of virtual time with the floor.
- A sim file past its 5 s CPU budget is split, not given more.

## The Sabbath's quiet: `mods/wake/QuietRest.tla`

A mode-"wake" fire whose session is idle does not start a turn over the Sabbath's rest (`mods/orchestrate/sabbath.ts`,
`@dotfiles/decider/sabbath`): it is kept and goes as one coalesced wake per session at rest end + 1 minute. The model
checks the design (no wake in the rest, not before the minute, one wake per send, no change dropped, one report per
change, the owner's message immediate, unchanged ticks quiet) and its mutants (`QuietRest.wakeInRest.cfg`,
`dropInRest`, `perChange`, `deferOwner`, `repeatUnchanged`, `releaseEarly`, `volatile`), each breaking its named
invariant. Check: `bun scripts/spec.ts mods/wake/QuietRest.tla`. The queue sweep's digest and 52-minute tick and the
brief inject deferral are tested on the simulated clock in `mods/queue/memory/quiet.test.ts`,
`mods/wake/memory/quiet.test.ts` and `mods/orchestrate/opencode/quiet.test.ts`.

## A shell's end no request read: `mods/wake/ShellEnd.tla`

The host tells a background shell's end with a notice, unless a `wait` or a `kill` took the end on itself: then the turn's
next request reads it in the call's answer. A turn a second look ended (`turnEnds`) has no next request, so such an end
told nobody and the session sat idle on a shell that was gone. The wakes stamp the end on the call's result
(`mods/wake/ends.ts`) and, at `experimental.idle`, tell what no request read, in the same execution. The model checks that
no session is idle with an end untold and that no end is told twice, across two restarts, with a mutant per rule
(`noCheck` is the measured loss; `sendAfter`, `beside`, `tellRead`, `startDrops`). Check:
`bun scripts/spec.ts mods/wake/ShellEnd.tla`; the laws are `cmd/wake/shell-end.sim.test.ts` and
`cmd/wake/shell-end-orders.sim.test.ts`.
