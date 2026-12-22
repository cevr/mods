---------------------------- MODULE CompactionNote ----------------------------
(*
 * A root compacts, and the orchestrate plugin tells it its status and its
 * ledger in one note (cmd/orchestrate/server.ts `tellCompacted`). The note
 * takes seconds to compute, waits in the root's inbox until its next request,
 * and another compaction may run at any of those moments: the host runs a
 * compaction ahead of what waits in the inbox. The promises, in the user's
 * words: after a compaction the context holds the note at most once
 * (OneNote), and once everything settled it holds one (NoteKept).
 *
 * Steps:
 *   Compact   a compaction completes: the context starts anew, but for the kept tail
 *   Handle    the plugin reads the host's next event: a compaction's end starts a note, a delivery ends a wait
 *   Send      a note is computed: it goes out when its compaction is still the newest seen
 *   Admit     the host takes the note into the root's inbox
 *   Deliver   the root's next request takes the inbox in
 *
 * Guards, each off in one mutant configuration:
 *   CutsTail  the kept tail starts after an earlier note (mods/orchestrate/kept-range.ts)
 *   Newest    a note computed for a compaction that is no longer the newest is dropped
 *   Waits     no second note while one is on its way to the context
 *
 * A server restart forgets a note on its way: not modelled.
 *
 * Check: bun scripts/spec.ts mods/orchestrate/CompactionNote.tla
 *
 * @reads cmd/orchestrate/server.ts mods/orchestrate/kept-range.ts mods/orchestrate/compaction-notes.ts
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxCompactions, CutsTail, Newest, Waits

VARIABLES
  done,       \* compactions completed
  newest,     \* the newest compaction the plugin has read of
  waiting,    \* a note is on its way: sent, not yet delivered
  computing,  \* compactions whose note is being computed
  sending,    \* notes sent, not yet admitted
  inbox,      \* notes admitted, not yet delivered
  context,    \* notes in the root's context
  events      \* the host's events the plugin has not read

vars == <<done, newest, waiting, computing, sending, inbox, context, events>>

Ended(k) == [kind |-> "ended", of |-> k]
Delivered(k) == [kind |-> "delivered", of |-> k]

Init ==
  /\ done = 0
  /\ newest = 0
  /\ waiting = FALSE
  /\ computing = {}
  /\ sending = {}
  /\ inbox = {}
  /\ context = {}
  /\ events = <<>>

Compact ==
  /\ done < MaxCompactions
  /\ done' = done + 1
  /\ context' = IF CutsTail THEN {} ELSE context
  /\ events' = Append(events, Ended(done + 1))
  /\ UNCHANGED <<newest, waiting, computing, sending, inbox>>

Handle ==
  /\ Len(events) > 0
  /\ events' = Tail(events)
  /\ IF Head(events).kind = "ended"
       THEN /\ newest' = Head(events).of
            /\ computing' = IF Waits /\ waiting THEN computing ELSE computing \cup {Head(events).of}
            /\ UNCHANGED waiting
       ELSE /\ waiting' = FALSE
            /\ UNCHANGED <<newest, computing>>
  /\ UNCHANGED <<done, sending, inbox, context>>

Send(k) ==
  /\ k \in computing
  /\ computing' = computing \ {k}
  /\ IF Newest => k = newest
       THEN sending' = sending \cup {k} /\ waiting' = TRUE
       ELSE UNCHANGED <<sending, waiting>>
  /\ UNCHANGED <<done, newest, inbox, context, events>>

Admit(k) ==
  /\ k \in sending
  /\ sending' = sending \ {k}
  /\ inbox' = inbox \cup {k}
  /\ UNCHANGED <<done, newest, waiting, computing, context, events>>

Deliver(k) ==
  /\ k \in inbox
  /\ inbox' = inbox \ {k}
  /\ context' = context \cup {k}
  /\ events' = Append(events, Delivered(k))
  /\ UNCHANGED <<done, newest, waiting, computing, sending>>

Next ==
  \/ Compact
  \/ Handle
  \/ \E k \in 1..MaxCompactions : Send(k) \/ Admit(k) \/ Deliver(k)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ done \in 0..MaxCompactions
  /\ newest \in 0..MaxCompactions
  /\ waiting \in BOOLEAN

\* After a compaction the context holds the note at most once.
OneNote == Cardinality(context) <= 1

\* Once every event is read and no note is on its way, a root that compacted holds one.
Settled == events = <<>> /\ computing = {} /\ sending = {} /\ inbox = {}
NoteKept == (Settled /\ done > 0) => context # {}

=============================================================================
