------------------------------- MODULE LatchOpen -------------------------------
(*
 * Held starts opening on a server whose loop stalls (mods/wake/model.ts
 * `runLatch`, mods/orchestrate/model.ts `openLatch`, mods/orchestrate/opencode/
 * pool-pace.ts `reserveLaunch`, mods/pool/model.ts `seek`).
 *
 * Latches 1..N latched behind one hold that ends at once (a wave): each wake
 * asks the opener; the opener decides the earliest held waiting latch at a
 * time. A stall can make any wake's ask time out (its caller goes) and can lose
 * any answer on its way back (at most MaxLoss). The launch agreement waits on a
 * silent peer: a try that waits may answer in time or pass the orchestrator's
 * deadline (a stall), which holds the provider's starts on that cause until
 * its next try (an outage); the pool remembers the peer silent, and a stall can
 * make the next try come past that memory (Lapse).
 *
 * Mutant = "none" is the design; each other value takes one guard away:
 * - "noIdempotent": an open is not idempotent: no answer is kept for a re-ask
 *   and a re-ask of a started latch starts it again (NoDoubleOpen).
 * - "leave": a caller that goes takes its latch out of the opener's queue
 *   (OrderKept: a later one is decided while it waits on its re-ask).
 * - "noTimer": the opener does not decide a held latch at its time itself: a
 *   latch whose held answer was lost waits on its wake's re-ask (OrderKept).
 * - "noCause": a hold on an unavailable agreement records no cause (HoldHasCause).
 * - "noRetry": the next try after an unanswered reservation is no retry: past
 *   the pool's memory of the silent peer it waits on it again (BoundedTries).
 *
 * Check: bun scripts/spec.ts mods/wake/LatchOpen.tla
 *
 * @reads mods/wake/model.ts mods/orchestrate/model.ts mods/orchestrate/opencode/pool-pace.ts mods/pool/model.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS N, MaxLoss, Mutant

L == 1..N
Min(S) == CHOOSE x \in S : \A y \in S : x <= y

VARIABLES
  q,        \* latches waiting at the opener (one entry each)
  wk,       \* each wake: "idle" (will ask) or "asking"
  ans,      \* the answer on its way to each wake: "none", "held", "opened"
  kept,     \* the opener's last answer for each latch its wake has not applied
  heldOut,  \* latches the opener held on the outage (decided again at its end)
  started,  \* how many times each child was started
  cause,    \* why each latch is held now: "pace", "agreement", "none"
  out,      \* the agreement is unavailable: the provider's starts are held until its next try
  rt,       \* the starts whose next try is a retry (held because the pool did not answer: the one that waited, those held on it)
  mem,      \* the pool's memory of the silent peer: "fresh" or "lapsed"
  tw,       \* each start's tries that waited on the silent peer and passed the deadline
  loss,     \* answers lost so far
  fin       \* latches whose wake applied "opened": gone from its store

vars == <<q, wk, ans, kept, heldOut, started, cause, out, rt, mem, tw, loss, fin>>

Opened == {l \in L : started[l] >= 1}

Init ==
  /\ q = L
  /\ wk = [l \in L |-> "asking"]
  /\ ans = [l \in L |-> "none"]
  /\ kept = [l \in L |-> "none"]
  /\ heldOut = {}
  /\ started = [l \in L |-> 0]
  /\ cause = [l \in L |-> "pace"]
  /\ out = FALSE
  /\ rt = {}
  /\ mem = "lapsed"
  /\ tw = [l \in L |-> 0]
  /\ loss = 0
  /\ fin = {}

\* A wake asks: an answer it never applied is handed again; else its latch waits in the opener's queue (joined, never twice).
Ask(l) ==
  /\ wk[l] = "idle" /\ l \notin fin
  /\ wk' = [wk EXCEPT ![l] = "asking"]
  /\ IF kept[l] # "none" /\ Mutant # "noIdempotent"
       THEN /\ ans' = [ans EXCEPT ![l] = kept[l]] /\ UNCHANGED q
       ELSE /\ q' = q \cup {l} /\ UNCHANGED ans
  /\ UNCHANGED <<kept, heldOut, started, cause, out, rt, mem, tw, loss, fin>>

Answer(l, a, c) ==
  /\ ans' = [ans EXCEPT ![l] = IF wk[l] = "asking" THEN a ELSE "none"]
  /\ kept' = [kept EXCEPT ![l] = a]
  /\ cause' = [cause EXCEPT ![l] = c]

Open(l) ==
  /\ started' = [started EXCEPT ![l] = IF started[l] >= 1 /\ (Mutant # "noIdempotent" \/ started[l] >= 2) THEN @ ELSE @ + 1]
  /\ Answer(l, "opened", "none")
  /\ heldOut' = heldOut \ {l}

\* The opener decides the earliest held latch waiting.
Passes(l) == mem = "fresh" \/ (l \in rt /\ Mutant # "noRetry")
HeldOnAgreement(l) ==
  /\ Answer(l, "held", IF Mutant = "noCause" THEN "none" ELSE "agreement")
  /\ heldOut' = heldOut \cup {l}
Decide ==
  /\ q # {}
  /\ LET l == Min(q) IN
       /\ q' = q \ {l}
       /\ \/ /\ out
             /\ HeldOnAgreement(l)
             /\ rt' = IF l \in rt THEN rt ELSE rt \cup {l}
             /\ UNCHANGED <<started, out, mem, tw>>
          \/ /\ ~out /\ Passes(l)
             /\ Open(l) /\ rt' = rt \ {l}
             /\ UNCHANGED <<out, mem, tw>>
          \/ /\ ~out /\ ~Passes(l)
             /\ \/ /\ Open(l) /\ mem' = "fresh" /\ rt' = rt \ {l} /\ UNCHANGED <<out, tw>>
                \/ /\ tw[l] < 2
                   /\ HeldOnAgreement(l)
                   /\ out' = TRUE /\ rt' = rt \cup {l} /\ mem' = "fresh" /\ tw' = [tw EXCEPT ![l] = @ + 1]
                   /\ UNCHANGED started
  /\ UNCHANGED <<wk, loss, fin>>

\* The outage's next try comes: every latch held on it is decided again at once, earliest first (the opener's own time).
EndOutage ==
  /\ out
  /\ out' = FALSE
  /\ IF Mutant = "noTimer" THEN UNCHANGED <<q, heldOut>> ELSE /\ q' = q \cup heldOut /\ heldOut' = {}
  /\ UNCHANGED <<wk, ans, kept, started, cause, rt, mem, tw, loss, fin>>

\* A stall: the wake's ask times out and its caller goes.
Timeout(l) ==
  /\ wk[l] = "asking" /\ ans[l] = "none"
  /\ wk' = [wk EXCEPT ![l] = "idle"]
  /\ q' = IF Mutant = "leave" THEN q \ {l} ELSE q
  /\ UNCHANGED <<ans, kept, heldOut, started, cause, out, rt, mem, tw, loss, fin>>

\* A stall loses an answer on its way back.
Lose(l) ==
  /\ ans[l] # "none" /\ loss < MaxLoss
  /\ ans' = [ans EXCEPT ![l] = "none"]
  /\ loss' = loss + 1
  /\ UNCHANGED <<q, wk, kept, heldOut, started, cause, out, rt, mem, tw, fin>>

\* The wake applies its answer: held waits for its next time (then asks), opened is done.
Receive(l) ==
  /\ ans[l] # "none"
  /\ ans' = [ans EXCEPT ![l] = "none"]
  /\ kept' = [kept EXCEPT ![l] = "none"]
  /\ wk' = [wk EXCEPT ![l] = "idle"]
  /\ fin' = IF ans[l] = "opened" THEN fin \cup {l} ELSE fin
  /\ UNCHANGED <<q, heldOut, started, cause, out, rt, mem, tw, loss>>

\* A stall makes the next try come past the pool's memory of the silent peer.
Lapse ==
  /\ mem = "fresh" /\ mem' = "lapsed"
  /\ UNCHANGED <<q, wk, ans, kept, heldOut, started, cause, out, rt, tw, loss, fin>>

Next ==
  \/ Decide \/ EndOutage \/ Lapse
  \/ \E l \in L : Ask(l) \/ Timeout(l) \/ Lose(l) \/ Receive(l)

Spec == Init /\ [][Next]_vars /\ WF_vars(Decide) /\ WF_vars(EndOutage) /\ \A l \in L : WF_vars(Ask(l)) /\ WF_vars(Receive(l))

TypeOK ==
  /\ q \subseteq L /\ heldOut \subseteq L
  /\ \A l \in L : wk[l] \in {"idle", "asking"} /\ ans[l] \in {"none", "held", "opened"} /\ kept[l] \in {"none", "held", "opened"}
  /\ \A l \in L : started[l] \in 0..2 /\ cause[l] \in {"pace", "agreement", "none"}
  /\ fin \subseteq L /\ out \in BOOLEAN /\ rt \subseteq L /\ mem \in {"fresh", "lapsed"} /\ loss \in 0..MaxLoss
  /\ \A l \in L : tw[l] \in 0..2

\* None opens twice.
NoDoubleOpen == \A l \in L : started[l] <= 1

\* Earliest held first: a latch opens only after every one held before it (all were held by one hold, ended at once).
OrderKept == \A l \in Opened : \A k \in L : k < l => k \in Opened

\* A latch not opened is held with a cause; one held on the agreement has its next try (the outage's end) coming.
HoldHasCause == \A l \in L \ Opened : cause[l] # "none"

\* A silent peer costs a start at most one wait past the deadline: its retry passes it, however late it comes.
BoundedTries == \A l \in L : tw[l] <= 1

\* No due latch waits forever.
EveryLatchOpens == <>(\A l \in L : started[l] >= 1)
=============================================================================
