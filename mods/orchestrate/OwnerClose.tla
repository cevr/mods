------------------------------- MODULE OwnerClose -------------------------------
(*
 * The close of a commitment by decision (mods/orchestrate/commitments-tool.ts
 * answerUsed and childRefusalOf, mods/orchestrate/record.ts decideDecide and
 * decideReopen), as the owner ruled on 2026-12-20: the root orchestrator closes
 * any commitment, the owner's included, with a why and evidence and no question
 * to him first; a subagent at any depth never closes one; the owner's latest
 * answer about it, when it is not a yes, holds it open; a reopen puts it back,
 * its history kept.
 *
 * Interleaved: the owner answering (yes or no) about the commitment, the root's
 * decide (with or without a why and evidence), a subagent's decide, the root's
 * reopen.
 *
 * Each mutant flag drops one rule; its configuration expects the invariant that
 * rule keeps.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/OwnerClose.tla
 *
 * @reads mods/orchestrate/commitments-tool.ts mods/orchestrate/record.ts
 *)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Callers,        \* the sessions that call decide: "root" and subagents
  MaxSteps,       \* the longest history explored
  KeepsNo,        \* the owner's no holds the commitment
  RootOnly,       \* only the root closes
  NeedsEvidence,  \* a close names its why and evidence
  KeepsHistory    \* a reopen appends to the history, never rewrites it

VARIABLES
  state,      \* "open" or "decided"
  latest,     \* the owner's latest answer about it: "none", "yes" or "no"
  history,    \* the events: [kind, by, answer, evidence]
  steps,
  closes      \* how many decides closed it, counted apart from the history

vars == <<state, latest, history, steps, closes>>

Event(kind, by, ev) == [kind |-> kind, by |-> by, answer |-> latest, evidence |-> ev]

Init ==
  /\ state = "open"
  /\ latest = "none"
  /\ history = <<>>
  /\ steps = 0
  /\ closes = 0

Step == steps < MaxSteps /\ steps' = steps + 1

Answer(a) ==
  /\ Step
  /\ latest' = a
  /\ UNCHANGED <<state, history, closes>>

Decide(by, ev) ==
  /\ Step
  /\ state = "open"
  /\ (RootOnly => by = "root")
  /\ (NeedsEvidence => ev)
  /\ (KeepsNo => latest # "no")
  /\ state' = "decided"
  /\ history' = Append(history, Event("decided", by, ev))
  /\ closes' = closes + 1
  /\ UNCHANGED latest

Reopen ==
  /\ Step
  /\ state = "decided"
  /\ state' = "open"
  /\ history' = IF KeepsHistory THEN Append(history, Event("reopened", "root", TRUE)) ELSE <<>>
  /\ UNCHANGED <<latest, closes>>

Next ==
  \/ \E a \in {"yes", "no"} : Answer(a)
  \/ \E by \in Callers, ev \in BOOLEAN : Decide(by, ev)
  \/ Reopen

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ state \in {"open", "decided"}
  /\ latest \in {"none", "yes", "no"}
  /\ steps \in 0..MaxSteps

Decisions == {i \in 1..Len(history) : history[i].kind = "decided"}

\* Only the root closes: no decision by a subagent.
OnlyTheRoot == \A i \in Decisions : history[i].by = "root"

\* Every close rests on its why and evidence.
OnEvidence == \A i \in Decisions : history[i].evidence

\* No close while his latest answer about it was a no.
NoOverride == \A i \in Decisions : history[i].answer # "no"

\* The history keeps every close, through each reopen: one decided event per close, and a reopen after each but an open one's last.
HistoryKept ==
  /\ Cardinality(Decisions) = closes
  /\ (state = "decided" => Len(history) > 0 /\ history[Len(history)].kind = "decided")
  /\ (state = "open" /\ closes > 0 => history[Len(history)].kind = "reopened")

=============================================================================
