------------------------------- MODULE LaunchRound -------------------------------
(*
 * Parallel launches of one provider on a host while a peer is silent
 * (mods/pool/model.ts `reserveLaunch`, launch-admission.md).
 *
 * Each start must answer within Deadline ticks of asking (the orchestrator's
 * 25 s, PoolPace.reserveLaunch), or its caller gives up and the start is held.
 * Asking the silent peer costs Wait ticks (the lease wait, 10 s). A start's
 * decision and its reservation are written under the provider's lock, one at a
 * time.
 *
 * Shared = TRUE is the design: the first start opens the provider's round,
 * which asks the peer off the lock; every start that asks while the round is
 * sought or held joins it; each then decides under the lock, which spans no
 * network call. A peer found silent is remembered for Memo ticks, and a round
 * opened meanwhile does not ask it.
 *
 * Shared = FALSE is the mutant, the code before: each start takes the lock and
 * asks the peer itself under it, so the k-th start answers after k waits.
 *
 * Check: bun scripts/spec.ts mods/pool/LaunchRound.tla
 *
 * @reads mods/pool/model.ts mods/pool/lease.ts mods/orchestrate/opencode/pool-pace.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Starts,
  Wait,
  Deadline,
  Memo,
  Horizon,
  Shared

None == "none"

VARIABLES
  now,
  st,
  at,
  askEnd,
  lock,
  round,
  roundEnd,
  roundAsked,
  silentUntil

vars == <<now, st, at, askEnd, lock, round, roundEnd, roundAsked, silentUntil>>

States == {"idle", "waiting", "asking", "joined", "deciding", "done", "late"}

TypeOK ==
  /\ now \in 0..Horizon
  /\ st \in [Starts -> States]
  /\ at \in [Starts -> 0..Horizon]
  /\ askEnd \in [Starts -> 0..(Horizon + Wait)]
  /\ lock \in Starts \cup {None}
  /\ round \in {"none", "asking", "agreed"}
  /\ roundEnd \in 0..(Horizon + Wait)
  /\ roundAsked \in BOOLEAN
  /\ silentUntil \in -1..(Horizon + Wait + Memo)

Init ==
  /\ now = 0
  /\ st = [s \in Starts |-> "idle"]
  /\ at = [s \in Starts |-> 0]
  /\ askEnd = [s \in Starts |-> 0]
  /\ lock = None
  /\ round = "none"
  /\ roundEnd = 0
  /\ roundAsked = FALSE
  /\ silentUntil = -1

Remembered == silentUntil > now

\* A start asks, at any time.
Arrive(s) ==
  /\ st[s] = "idle"
  /\ st' = [st EXCEPT ![s] = "waiting"]
  /\ at' = [at EXCEPT ![s] = now]
  /\ UNCHANGED <<now, askEnd, lock, round, roundEnd, roundAsked, silentUntil>>

\* --- The mutant: each start asks the peer under the lock. ---
TakeAndAsk(s) ==
  /\ ~Shared
  /\ st[s] = "waiting"
  /\ lock = None
  /\ lock' = s
  /\ st' = [st EXCEPT ![s] = "asking"]
  /\ askEnd' = [askEnd EXCEPT ![s] = now + Wait]
  /\ UNCHANGED <<now, at, round, roundEnd, roundAsked, silentUntil>>

Heard(s) ==
  /\ ~Shared
  /\ st[s] = "asking"
  /\ now >= askEnd[s]
  /\ st' = [st EXCEPT ![s] = "deciding"]
  /\ UNCHANGED <<now, at, askEnd, lock, round, roundEnd, roundAsked, silentUntil>>

\* --- The design: one round per provider, off the lock. ---
Open(s) ==
  /\ Shared
  /\ st[s] = "waiting"
  /\ round = "none"
  /\ round' = "asking"
  /\ roundAsked' = ~Remembered
  /\ roundEnd' = IF Remembered THEN now ELSE now + Wait
  /\ st' = [st EXCEPT ![s] = "joined"]
  /\ UNCHANGED <<now, at, askEnd, lock, silentUntil>>

Join(s) ==
  /\ Shared
  /\ st[s] = "waiting"
  /\ round \in {"asking", "agreed"}
  /\ st' = [st EXCEPT ![s] = "joined"]
  /\ UNCHANGED <<now, at, askEnd, lock, round, roundEnd, roundAsked, silentUntil>>

Settle ==
  /\ Shared
  /\ round = "asking"
  /\ now >= roundEnd
  /\ round' = "agreed"
  /\ silentUntil' = IF roundAsked THEN now + Memo ELSE silentUntil
  /\ UNCHANGED <<now, st, at, askEnd, lock, roundEnd, roundAsked>>

Decide(s) ==
  /\ Shared
  /\ st[s] = "joined"
  /\ round = "agreed"
  /\ lock = None
  /\ lock' = s
  /\ st' = [st EXCEPT ![s] = "deciding"]
  /\ UNCHANGED <<now, at, askEnd, round, roundEnd, roundAsked, silentUntil>>

EndRound ==
  /\ Shared
  /\ round = "agreed"
  /\ \A s \in Starts : st[s] \notin {"joined", "deciding"}
  /\ round' = "none"
  /\ UNCHANGED <<now, st, at, askEnd, lock, roundEnd, roundAsked, silentUntil>>

\* Both: the decision and reservation, written under the lock; the lock is let go.
Record(s) ==
  /\ st[s] = "deciding"
  /\ lock = s
  /\ st' = [st EXCEPT ![s] = "done"]
  /\ lock' = None
  /\ UNCHANGED <<now, at, askEnd, round, roundEnd, roundAsked, silentUntil>>

\* The caller's deadline: a start not answered by then is held; one already deciding finishes (its answer is written).
Expire(s) ==
  /\ st[s] \in {"waiting", "asking", "joined"}
  /\ now - at[s] >= Deadline
  /\ st' = [st EXCEPT ![s] = "late"]
  /\ lock' = IF lock = s THEN None ELSE lock
  /\ UNCHANGED <<now, at, askEnd, round, roundEnd, roundAsked, silentUntil>>

\* Steps that take no time are taken before the clock moves (in-memory work never waits on the clock).
Urgent ==
  \/ \E s \in Starts : st[s] = "deciding"
  \/ \E s \in Starts : ~Shared /\ st[s] = "waiting" /\ lock = None
  \/ \E s \in Starts : ~Shared /\ st[s] = "asking" /\ now >= askEnd[s]
  \/ \E s \in Starts : Shared /\ st[s] = "waiting"
  \/ \E s \in Starts : Shared /\ st[s] = "joined" /\ round = "agreed" /\ lock = None
  \/ Shared /\ round = "asking" /\ now >= roundEnd
  \/ Shared /\ round = "agreed" /\ \A s \in Starts : st[s] \notin {"joined", "deciding"}

Tick ==
  /\ now < Horizon
  /\ ~Urgent
  /\ now' = now + 1
  /\ UNCHANGED <<st, at, askEnd, lock, round, roundEnd, roundAsked, silentUntil>>

Next ==
  \/ \E s \in Starts : Arrive(s) \/ TakeAndAsk(s) \/ Heard(s) \/ Open(s) \/ Join(s) \/ Decide(s) \/ Record(s) \/ Expire(s)
  \/ Settle
  \/ EndRound
  \/ Tick

Spec == Init /\ [][Next]_vars

\* Every start answers inside the caller's deadline.
InTime == \A s \in Starts : st[s] # "late"

\* The lock is never held across a call to a peer.
LockOffNetwork == lock = None \/ st[lock] # "asking"

\* One start at a time decides and writes its reservation.
OneRecorder == Cardinality({s \in Starts : st[s] = "deciding"}) <= 1

=============================================================================
