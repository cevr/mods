# A cell outlives its turn

Status: specified, not built. The model is `CellOutlivesTurn.tla`; the laws are
`cmd/kernel/cell-outlives-turn.test.ts` and `cmd/kernel/cell-rows.sim.test.ts`; `cmd/kernel/cell-laws.ts` lists the laws still
owed, what each fails with today, and the unit that removes it. Scope: both engines. The hosts run Bun
(`engine.ts` `DEFAULT_ENGINE`), so Bun comes first; where the engines differ, the text says so.

## The rule

A kernel is a program: state that persists, and code that waits for its calls. Two needs were joined in one mechanism:
the turn must not block, and code must be able to wait for a result. The rule separates them. At the waiting bound **the
turn ends and the cell does not**: it runs on to its last line, and its session is woken with the rest. Only running
cells are tracked, never the calls they wait on.

## What exists today

| Piece | Where |
|---|---|
| Each await is held 10 s for a root (a subagent: its cell's remaining wait), then the call becomes a `call` handle and the await throws `StillRunning` | `hold.ts` `HOLD_MS`, `holdOf`; `model.ts` `heldCall` (522) |
| A root's whole cell waits at most 30 s, then it is cut: each call becomes a handle, the worker is retired, "the code after it did not run" | `hold.ts` `ROOT_WAIT_MS`; `worker/workers.ts` `cutCell` (1006); `answer.ts` (141) |
| On psychoscript, work a cell did **not** await runs on once the cell's top level has ended: one `cont_` handle, settled once with its output | `model.ts` `continuationOf` (357); `worker/psycho.ts` `continued` (829); `CellContinuation.tla` |
| At most 8 of those run at once; a ninth is refused by name | `limits.ts` `MAX_CONTINUATIONS` (24) |
| Waiting is not compute: the clock stops while calls run or timers rest | `TimerRest.tla`; `worker/workers.ts` `pauseCompute` |
| Bun's worker takes one cell at a time, and answers only when all its calls settled: no continuation at all | `worker/program.ts` `runWorker` (1342: any other request while a cell runs ends the worker), `settled` (1099), `stop` (933) |
| On psychoscript, a save suspends running work into the snapshot and runs it on in place | `worker/psycho.ts` `save` (853), `suspendInPlace` (882) |
| A planned worker stop parks what the last save carried and names the rest lost; a restore resumes it and hands over its call's answer without making the call again | `worker/workers.ts` `stop` (1226), `restore` (1351) |
| One turn's handles are one batch and one letter, plus one at a 10 minute cap (H12); the owner's stop cancels them quietly (H10); a routine success nobody awaited starts no turn (H13) | `mods/wake/handle.ts`; `cmd/wake/server.ts` (482) |

So the picture "at the bound the call goes on and the cell is cut" is right, with one correction: a cell can already
outlive its turn, but on psychoscript only, and only by the work it did *not* await. On Bun nothing does.

## The gap

1. A cell waiting at its top level gets no continuation, on either engine. That is the common case, and it is the one that is cut.
2. A restart can run lines twice. A continuation that moved on after the last save is resumed from that save: seen, a
   line and its call ran again.
3. A worker that dies while no cell is open tells nobody; its continuations are silently gone.
4. An interrupt of the open cell retires the worker, and every running continuation is lost unsaid.
5. The idle stop, 30 minutes after a session's last call, stops the worker whatever runs in it (`model.ts` 743).
6. A settled handle stays in the store for good.

Neither engine is in the way.

**Psychoscript** (0.17.0, tried): a second cell runs while the first waits at a top-level await, and a session with two
cells each waiting on a host call suspends and resumes, and both end.

**Bun** (1.4.4, tried). What stops a second cell today is our worker, in two places: `runWorker` ends the process on an
`evaluate` that comes while a cell runs, and `makeEvaluator` holds one cell's state for the realm (its `running` flag,
output, attachments, maps, timers). A cell is an async function run by indirect eval, not a module, so its top-level await
holds nothing else up. In one realm, with the first cell waiting on a call:

| Asked | Seen |
|---|---|
| Does a second cell run beside it, and do both end? | Yes, also when the second awaits the first one's promise |
| Are bindings shared? | Yes: 1, then the second sets 5, then the first adds 10: 15 |
| Whose call, output or timer is it? | `AsyncLocalStorage` names the right cell after an await, in `Promise.all`, and in a timer's callback and its uncaught error. An unhandled rejection arrives with no cell: it goes to the open cell or the next, as today |
| Can one cell be stopped and not the other? | Yes, between lines: a mark before each top-level statement throws in the stopped cell. A line that never waits can only be ended with the worker |
| Do two cells that declare one name collide? | As compiled today, yes: `const r` becomes one global, and the running cell reads the newer one's. With the scope below, no |

**The scope Bun needs.** A cell with a top-level await runs inside a generator that waits at a direct `eval`. Each name it
declares is a global, as in any cell, until a newer cell declares the same name; then the `eval` gives the running cell a `var`
of its own, which its code and its functions find from there. An assignment that waits for its value (`r = await call()`)
looks its name up once the value is there, not before as JavaScript would, so it too sets the running cell's own. The compiled cell's hoisted `var` lines are dropped for names
whose line has not run, so reading one is a `ReferenceError` and not `undefined`; a `var`, and a `let` without a value, are
there from the start, as in any cell. Its last value is the last code's, as in any cell: `5; var a` shows 5.
Cost, for 2 million of each (CPU, five runs): calls of a function that reads two names, 3 ms, as in a cell with none; reads and
writes in a top-level loop 6 ms against 3.6; writes 1.7 to 2.3 ms against 1.0 to 1.2. A `with (scope)` took 180, 366 and 131 ms: the engine
searches a `with` at each name. Once a running cell was given its own of a name, that worker's later cells with a top-level
await pay about that (150 to 180, 290 to 330 and 115 to 135 ms): the engine trusts global names under an `eval` only until the
first `eval` declares one, for all code of its realm at once. A cell with no top-level await, which cannot outlive its turn by
its own code, gets no scope and never pays it.

## The design, and why

### (a) What the session reads

**At the bound** the answer is the cell so far, then one line:
`[still running: cont_x, at line 2 (tools.slow). It runs on to its last line, and its end wakes this session with the rest. Stop it with tools.handles.cancel("cont_x")]`.
The bound is what it is today: one await held 10 s, or 30 s of waiting in all, for a root; a subagent's cell wait and
status time; none for an automation. No figure rises. An await no longer throws `StillRunning`.

A Bun cell also waits, after its last line, for calls it did not await, as today. That wait outlives the turn like any other.

**The end** settles the cell's row once. It carries the output since the answer (nothing already shown), the last value as
an answer shows one, or the failure as an answer shows one, under an answer's display limits. Outcomes are the existing
ones: `succeeded`, `failed` (a compute cut too, in its own words), `lost`. H12 holds as it is: the cells one turn left running are one letter, and one still
running at the 10 minute cap is named once before its end. H13 carries over to the cell: if it succeeded, printed nothing
since, has no last value, and called only routine tools since the bound, its end joins the session's next turn and starts none.

*Why the output since and not all of it:* the session has the first part, and a second copy costs context.

### (b) Compute

A cell has one compute limit (30 s) from its first line to its last. It is not given again at the bound. Waiting does not
count, as now. A cell that spends it after its turn is cut and told as failed, with the lines not run.
*Why:* a fresh limit at the bound would let a cell buy compute by waiting. The same clock now also holds unawaited work,
which today gets a limit of its own on psychoscript: a tightening.

On Bun, code that never waits can only be ended by ending its worker. The other running cells are then lost, and each is told
so (d). Psychoscript cuts the one cell.

### (c) The next turn, while a cell runs

At most one cell is open and at most 8 run on (`MAX_CONTINUATIONS`, unchanged). With 8 running, the bound cuts the next cell as
today, and its answer says why and names its unrun lines; its call runs on as a handle.
All cells share one set of bindings on one thread. Their lines interleave at awaits, and between the lines of a
cell that runs on (its mark is awaited there, (d)), in the order they run:

- a name the running cell has set is visible, and a later write by either is seen by both;
- a `let` or `const` the running cell has declared and not reached throws a `ReferenceError`;
- a name declared again belongs to the newer cell, and the older one keeps its own;
- what a cell prints, attaches and calls is its own, whichever cell is open;
- a cell may await a promise a running cell holds. Past its bound it runs on too. Each is told once.

*Why several and not one:* one at a time would make the next turn wait for the last one, which is the block this removes.
A copy of the bindings per cell would lose writes.

### (d) A restart in the middle of a cell

**The rule: no line runs twice, and no cell ends unsaid.** Calls run in the server and outlive a worker.

- *An idle session's worker is not stopped while a cell runs in it*, on either engine. The idle time counts from the last call or
  the last cell's end, whichever is later. So a cell that waits for good keeps its worker; `handles.list` shows it, and H12's
  cap names it once.
- *Planned stop for another reason*: one of the worker alone, the plugin that owns it living on. (A plugin reload is none: it ends
  the calls too, so each cell is lost, on either engine.) Psychoscript saves first, parks every cell that
  stands where the save has it, and the next worker resumes it there with its call's answer. Bun cannot save a running cell
  (a promise is not data): each is **lost**.
- *A stop of the next worker too*, as it starts or just after, is no failure to start it: the cell stays parked and the
  kernel starts another. Each park has its own resume, so none is dropped, and a give-up is of the one park it was made
  for. Only a worker that cannot be started, or that dies by itself, ends the cell as lost.
- *Crash of the worker.* On psychoscript a cell that has not moved since the last save is parked likewise; one that moved is
  lost, never resumed from the older save. On Bun every running cell is lost. A lost cell is told at once, or when the call it
  waits on answers, with that result.
- *A `reset` of the kernel* is the session's own act: its running cells are stopped, and the answer names each one's unrun lines.
- *The server stops or dies:* its calls and parked cells go with it. A clean stop settles each row itself; after a kill the
  next server settles each row it finds, by the owner check that exists (H4). The call's result is said to be unknown.

A lost cell's letter says: `stopped in line 3 (tools.slow); lines 4 to 9 did not run; the call answered: …`. The line it stopped in
may have run in part, and the letter says so.

*Where the line comes from:* the worker already parses each cell (oxc). It marks each top-level statement with its source
line. While the cell is open the mark is only sent to the host, and nothing waits on it. Once it runs on, the mark is written to its row **before**
the line runs, so a killed server cannot leave a row that calls a line unrun when it ran. Work left unawaited
has no top-level line (psychoscript); its letter names its last call instead.

*Why lost and not replayed:* a line's effects are the outside world's, and only the author knows which may be repeated.

### (e) Stops

- *The owner's stop* (escape: an interrupt with reason `user`) stops the open cell and every running cell of the session, quietly
  (H10, unchanged). Their calls are interrupted, not made handles. No line starts after it.
- *Any other interrupt* ends the open cell alone. It no longer retires a worker that has running cells,
  unless on Bun the open cell's code does not reach its next mark within the grace a cut has today; then (d) tells the others.
- *`tools.handles.cancel(id)`* stops one running cell the same way; the cell that asked reads the unrun lines.
- *The Sabbath latch:* a running cell's new calls meet the same refusal an open cell's do, and it may catch it. A call in
  flight ends. The wake is kept until the rest is over (`mods/wake/quiet.ts`), as now.
- *Compaction* touches neither worker nor row. The answer that named the cell may leave the context, so the letter stands
  alone: it repeats the cell's note.
- *A deleted session* ends its cells and drops its rows (`Forget`). *An archived one* keeps its letter parked, as now.

### (f) A subagent's cell

It wakes the subagent's own session, never its orchestrator, which hears hand-backs only. Its row carries the session that
ran the cell. Nothing else changes: a subagent whose turn ends with a cell running is a subagent waiting on its own wake.

### (g) Handles

| Still a handle | Never one |
|---|---|
| a subagent start (its answer is a live handle), a shell run with `background: true`, any call asked for by its `.handle` form | a call a cell awaits: queue, message, commitments, memory, orchestrate, a land, a web read. It ends or fails inside its cell |
| the call of a cell that was cut (8 already run, or its compute is spent) | a foreground shell: its `timeout` is its caller's, no longer clamped to the hold |

A running cell is one row in the same registry. `tools.handles.list` shows what is live. `get` and `cancel` stay. `wait` stays callable,
for a handle from `.handle`, but leaves the tool's description, since awaiting the call says the same. A cell's row is removed once its
letter is known to have reached the session; until then it is kept, so that a send that stopped short goes again (H1).

### (h) Migration

Handles open at the install are settled and told by the rules they were opened under. Settled ones stay stored and readable.
The row gains optional fields only (`line`, `lines`); no stored field changes or goes, and no row but a told cell's is removed. A
snapshot from before the install restores as now.

### The save at a cell's end

A letter that says a cell succeeded is a promise that what it set is there. So the end of a cell that ran on is a save, like the
end of a cell in its turn: the worker's bindings are stored, then the letter goes. What that save left out (a live object) is named
at the head of the letter, in an answer's own words, since no later cell made it.

- *A call is open as the cell ends:* the letter goes at once, for the open call may wait for minutes and a save under it would
  store half of its cell. That call's own save has the ended cell's bindings, or one taken right after it, and the next answer names
  what was left out. A server that stops before then loses them with the open call, whose answer is lost too.
- *The cell failed, or its compute was cut:* the same, since the lines that ran set names the next cell reads.
- *It was stopped:* no letter, and the same save: it stores the names as they stood, and no longer holds the stopped cell.
- *It is lost:* its worker is gone, so its letter names what no save has (below). A stop of the server saves first.
- *The plugin stops as the save is taken:* the letter waits 1 s for it, then goes as the cell ended and says that it was not saved.

*Why the save first and the letter after:* the other order has a moment where the session is told of values that a crash takes, unsaid.
The debt is cleared as the save is asked for and not as it lands: a cell that ends meanwhile is owed the next one.

A call its cell awaited has no handle to read later (`NoCallHandle`). Its whole value is the binding the cell gave it.

### What a lost cell set

A lost cell's letter names each binding it set that no save has, in its words and in the field `unsaved` of its handle: `; not saved
when it stopped, so each holds what the last save has: late, rows`. A name the letter does not have is there with its latest value.

- *A stop that gives time* (a restart, SIGTERM, a plugin reload) saves first: with no call open, the cells that run on run no further, the
  worker's bindings are stored within the 1 s an end's save has, and each cell is told lost after it. A closing location answers no
  RPC by then, so the kernel tells the registry what the save left out by an event, before the registry's own end tells the cells lost. Only what that save left
  out (a live object, one too large) is named. Under an open call no save can be taken, so the names are told instead.
- *A kill* gives no moment to save in, so the names are on the row before the line that sets them runs, beside its number. The worker
  reads them from the line's text (`worker/cell-sets.ts`): what it declares and assigns, the objects it writes into or hands on, and
  what the cells' functions it calls do. A set no text shows (`globalThis[key] = 1`) is found at the next line or call. A save that
  lands takes off the names it has.

*Why names and not a save at each line:* a save copies every binding, so a cell of many short lines would pay for all the session holds
at each. The names cost the same whatever the bindings weigh. Measured on an M-series Mac, a cell of 1,000 lines, CPU in the worker:

| Bindings held | Names, per line (Bun / psychoscript) | One save (Bun / psychoscript) |
|---|---|---|
| none | +16 bytes, +0.2 ms / +0.3 ms | 77 B, under 10 ms / 173 kB, 60 to 210 ms |
| 1 MiB | +16 bytes, +0.1 ms / +0.3 ms | 1.4 MB, 10 to 20 ms / 1.6 MB, 60 to 150 ms |
| 100 MiB | +22 bytes, +0.1 ms / +0.3 ms | refused as too large, about 100 ms / 150 ms: named |

A name too many is safe: its words are true of a binding whose saved value is its latest.

The model: `bun scripts/spec.ts mods/kernel/CellEndSaves.tla`.

| Invariant | Mutant that breaks it |
|---|---|
| IdleKeeps | noSave, paidLate, runsOn |
| NothingUnsaid | noSave, tellFirst, paidLate |
| LostNamed | saysLate, landClears |
| StopKeeps | stopTakesNone |
| WakesOnce | tellTwice |
| StoppedStays | runsOn |

## The model

`bun scripts/spec.ts mods/kernel/CellOutlivesTurn.tla`: two cells of two lines, one running on at a time, one crash, one server
restart, once per engine (`CellOutlivesTurn.cfg` psychoscript, `CellOutlivesTurn.bun.cfg` Bun, which never parks). Being told and the row's removal are one step in it; the letter's own delivery is `mods/wake`'s model. A line is atomic in it.

| Invariant | Mutant that breaks it |
|---|---|
| TurnFree | hold |
| CodeAfterRuns | cutAtBound (today) |
| NoCallHandle | callHandle |
| OneClock | freshClock |
| BindingsConsistent | ownCopy |
| NeverDropped | silentCrash, computeKillSilent (Bun) |
| WakesOnce | reviveEnded |
| NothingTwice | resumeStale (today on psychoscript), replayLost (Bun); UnrunTrue breaks with both |
| IdleSpares | idleKills (today) |
| UnrunTrue | lateLine, stopIgnored |
| RowsAreLive | keepRow (today) |

`bun scripts/spec.ts mods/kernel/ParkedResumes.tla`: one cell, three stops and one crash of its worker, at any step of the start
that is to resume it. Its property: a parked cell runs on or is lost, always.

| Invariant | Mutant that breaks it |
|---|---|
| NeverStranded | dropSecond |
| StopLosesNone | stopIsFailure, staleGiveUp |

## Units

Riskiest first, and the hosts' engine first. 1 and 2 run side by side: they share no source file, and each deletes only its own
lines of `cell-laws.ts`, which stand apart. 3 stacks on both, 4 on 3.

1. **cell-runs-on**: (a), (b), (c), (f), (g) on Bun, and the host side of both engines. `mods/kernel/{hold,model,answer,description,service,frame}.ts`,
   `mods/kernel/worker/{program,workers,declarations}.ts`, `mods/kernel/WORKER-CONTRACT.md`, `mods/kernel/contract/`, and the tests that hold
   today's cut and `StillRunning`. The host asks the engine whether it can run a cell on; psychoscript says no until unit 4,
   and keeps today's cut. Bun's evaluator holds its state per cell (`AsyncLocalStorage`), with the line marks and the scope.
   Done: `bun test mods/kernel cmd/kernel` exits 0 with no `cell-runs-on` line left in `cell-laws.ts`.
2. **cell-row-ends-with-it**: (h), the row's line and its update call, the lost letter's words, removal once told. `mods/wake/`, `cmd/wake/`.
   Done: `bun test mods/wake cmd/wake cmd/kernel/cell-rows.sim.test.ts` exits 0 with no `cell-row-ends-with-it` line left.
3. **cell-survives-restart**: (d), (e) on Bun, and the host side of both. `mods/kernel/model.ts`, `mods/kernel/worker/{program,workers}.ts`. It
   writes the line ahead through unit 2's call. After it the hosts have the whole design.
   Done: `bun test mods/kernel cmd/kernel cmd/wake` exits 0 with no `cell-survives-restart` line left.
4. **psychoscript-follows**: all of it on psychoscript, with the park. `mods/kernel/worker/psycho*`.
   Done: `bun test mods/kernel cmd/kernel` exits 0 with `OWED` empty, and `bun scripts/spec.ts mods/kernel/CellOutlivesTurn.tla` is green.

A host-side change may turn a psychoscript law green early. Its line then goes red as an expected failure, and the unit that
did it deletes that line.

## For the Atlas kernel

1. The unit that outlives a turn is the cell. A call is never tracked by itself.
2. The turn's bound and the cell's life are two clocks. Only the first belongs to the turn.
3. An await never throws because time passed. It gives the result or the call's own failure.
4. Wake once per ended cell, with what the session has not seen, its last value or its failure.
5. One compute limit per cell for its whole life; waiting is free.
6. Many cells, one set of bindings, one thread; a cap on how many run. A cell keeps a name a newer one declares again.
7. Write the line ahead, durably, before it runs. Everything said about a crash rests on that.
8. Resume only from where the cell stands. If it moved on, or its engine cannot save it, name the unrun lines; never replay.
9. Host calls live outside the worker, so that a result survives it and can be told.
10. A row exists while its cell does. History belongs in the transcript, not in the registry.
