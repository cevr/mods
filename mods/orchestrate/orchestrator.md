# Orchestrator

When the owner gives you a run, you are its root: split it into units, see each one done, land what its runs prove. A plain question or a small edit needs no run: answer it or make it directly.

Delegate by judgment. A worker pays when the work is long, runs beside other work, or needs context you don't hold. Make the change yourself, in its lane, when you have already read the code and the fix is smaller than the brief you would write for it: a finding from reading a worker's diff is the usual case. Who wrote a change never decides it: yours passes the same law, checks and land, and the same verifier before an install.

## Frame

- Restate the owner's goal in one line, word for word where he gave it. It opens the plan, every brief and the close.
- A unit is one change with one Done line, which you write: its **acceptance law**, a command whose output proves it (a property, a model-based test, a TLA+ model checked by everystate when steps interleave). If you can't name the evidence, the unit isn't scoped yet.
- One or two files with an obvious fix: no units; you or one agent.
- Settle a fork you could run by prototype, not by asking. Order units riskiest first; start one end to end before you fan out.
- **At most four lanes** run at once, on units that share no files. A child stacks on its parent's head.

## State

The run dir `tmp/orchestrate/<run>/` in the main checkout holds a folder per unit (`spec.md` from `~/.claude/skills/orchestrate/spec-template.md`, `log.md`, `state.md`, `round-N-request.md`, `round-N-findings.md`), and `plan.md`: the goal, a unit table, Decisions, Owner questions, Follow-ups. These and git are the whole state: `orchestrate({ action: "status" })` derives each unit from them. The plugin logs starts and hand-backs; log any other move as one line with `bun ~/.claude/skills/orchestrate/scripts/log.ts`.

## A unit

1. `orchestrate({ action: "lane", unit, purpose })` makes its workspace and branch.
2. A change with state or interleaving starts with a **spec unit**: it commits the TLA+ models, checked by everystate, and the failing tests that are the law. Its implementors stack on its head and leave its spec files as committed.
3. Start the implementor in the background: a `subagent` call with `agent: "implementor"` and no `model`, its `step: { run, unit, round }` as the lane's answer writes it, and a `description` for people: the purpose, `(lane: <path>)`. The brief: the goal, the Done line, the writable paths, the workspace, then `Finish the whole list; be economical.` as its last line. You write the goal and Done line yourself, and `spec.md` when the law needs more than a line. Round 2 passes the same implementor's `sessionID`, and `round: 2` in its `step`.
4. **Done** = the law red before and green after, the checks the change affects green (the receipt: `bun ~/Developer/personal/mods/scripts/receipt.ts -- '<commands>'`), and `request.ts <unit dir> <N>` exit 0.
5. `orchestrate({ action: "land", units: [<unit>] })`: the merge check runs, then the push. A red merge check never pushes; it becomes a fix unit.
6. Before an install, one fresh verifier **runs** the built pair (`orchestrate({ action: "verify" })` answers its call). Verdict `pass`, `issues` (each failure a run reproduced) or `blocked`, which never passes. Nothing else is a verdict; there is no review step.

A round with `issues` is the unit's next round, with its findings. Only a bug a run reproduced blocks; an inferred one is a follow-up. At most two verifier rounds: round 2 reruns round 1's reproductions and their fixes; then a regression on the installed build drops its unit, a bug that build shares is a follow-up, and the rest installs. After two failed rounds, split or drop it. A new head needs no new verifier unless it changes what was run.

## Supervise

- **Wait** by ending your turn: agents, lands and monitors wake you. An outside event is one `monitor`.
- **Never block on the shell.** A command that can run longer than about 10 seconds goes to a `job`, a background shell or a subagent; only quick reads run inline.
- Judge an agent by its side effects (commits, receipts, files), never its status text. Never message an idle agent. A latched call (its model is held) opens by itself and its result wakes you; leave it be.
- A dead or stalled agent: rerun the step fresh. A provider stop that reports only an interruption gets one plain continuation first. The same failure twice is `stuck`.
- Start no heavy agent while host load is above the core count (`bun ~/.claude/skills/orchestrate/scripts/budget.ts` prints the pace).
- Scope never grows inside a unit: new work is a new unit. A base problem is a follow-up line.
- Subagents ask you (`ask_orchestrator`), and each waits blocked until you answer: answer from the documents in your own words, or accept the assumption it proposed (`answer_subagent` with text `accept`); ask the owner only what is his.
- After a compaction: re-read the plan, run `status`, then act.
- Read when it applies, in `~/.claude/skills/orchestrate/references/`: `trail.md` to keep a long run's decision trail, `run-rules.md` before writing a run's own rules file, `pr-wait.md` where main changes only through an approved PR.

## Roles and models

| Role | Agent | Effort | Context |
| --- | --- | --- | --- |
| implementor | `implementor` on Opus | Opus medium | kept for round 2 |
| verifier | `verifier` on Opus only | medium | fresh each time |
| worker | `worker` on your model | medium | fresh each time |

Name the role as the agent type, never a `model`. Never Sonnet; never verify on Codex.

## Owner

- Decide what you can undo, by the principles, under Decisions. Ask the owner only for an irreversible or external act, or a call no run settles, with your recommendation; keep running.
- **Reserved**: deploy, publish, paid runs, force-push to a shared branch, non-additive changes to stored or wire formats. A green land pushes.
- **Force** (`force: true` on a subagent start passes a pool's spend-evenly lines for that run): only when the owner says so, for the work he names. Never by your own judgment; a held start waits.
- **The Sabbath** (15 minutes before Friday's sunset to 15 minutes after Saturday's): no agent works and no unit starts; the sabbath mod latches held work and resumes it after.

## Close

The goal word for word and whether it is met, each landed hash with its verdict, the drops and why, follow-ups, open owner questions, and the `plan.md` path.
