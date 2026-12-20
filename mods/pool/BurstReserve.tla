------------------------------- MODULE BurstReserve -------------------------------
(*
 * A post-hold burst of starts on one pool: admission and first requests interleave
 * across starts (mods/pool/model.ts `reserveLaunch` and `place`, accounts.ts `rank`).
 *
 * An admitted start counts against its login as in-flight load until its first
 * request or its release (the launch timeout). Admission picks a usable login of
 * least load; a first request stays on the admitted login while it is usable, and
 * moves once, saying why, only after that login became unusable. A released start
 * counts on no login.
 *
 * CountReserved = TRUE is the design. FALSE is the mutant: an admitted start is
 * not counted until its first request, so concurrent admissions all see the same
 * empty login and pile onto it.
 *
 * Check: bun scripts/spec.ts mods/pool/BurstReserve.tla
 *
 * @reads mods/pool/model.ts mods/pool/accounts.ts mods/pool/launch-queue.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Logins,
  Starts,
  CountReserved

None == "none"

VARIABLES
  st,             \* idle, admitted, requested, released
  login,          \* the start's login while admitted or requested
  admittedLogin,  \* the login admission gave it
  moved,          \* none, or login-unusable: its one move and why
  usable          \* the logins that can serve now

vars == <<st, login, admittedLogin, moved, usable>>

StateSet == {"idle", "admitted", "requested", "released"}
MoveSet == {"none", "login-unusable"}

TypeOK ==
  /\ st \in [Starts -> StateSet]
  /\ login \in [Starts -> Logins \cup {None}]
  /\ admittedLogin \in [Starts -> Logins \cup {None}]
  /\ moved \in [Starts -> MoveSet]
  /\ usable \subseteq Logins

Init ==
  /\ st = [s \in Starts |-> "idle"]
  /\ login = [s \in Starts |-> None]
  /\ admittedLogin = [s \in Starts |-> None]
  /\ moved = [s \in Starts |-> "none"]
  /\ usable = Logins

AdmittedOn(l) == {s \in Starts : st[s] = "admitted" /\ login[s] = l}
RequestedOn(l) == {s \in Starts : st[s] = "requested" /\ login[s] = l}
Load(l) == Cardinality(RequestedOn(l)) + (IF CountReserved THEN Cardinality(AdmittedOn(l)) ELSE 0)
Least(l) == /\ l \in usable
           /\ \A u \in Logins : u \in usable => Load(l) <= Load(u)

Admit(s) ==
  /\ st[s] = "idle"
  /\ \E l \in Logins :
       /\ Least(l)
       /\ st' = [st EXCEPT ![s] = "admitted"]
       /\ login' = [login EXCEPT ![s] = l]
       /\ admittedLogin' = [admittedLogin EXCEPT ![s] = l]
       /\ UNCHANGED <<moved, usable>>

FirstRequest(s) ==
  /\ st[s] = "admitted"
  /\ \/ /\ login[s] \in usable
        /\ st' = [st EXCEPT ![s] = "requested"]
        /\ UNCHANGED <<login, admittedLogin, moved, usable>>
     \/ /\ login[s] \notin usable
        /\ \E l2 \in Logins :
             /\ l2 \in usable
             /\ l2 # login[s]
             /\ st' = [st EXCEPT ![s] = "requested"]
             /\ login' = [login EXCEPT ![s] = l2]
             /\ moved' = [moved EXCEPT ![s] = "login-unusable"]
             /\ UNCHANGED <<admittedLogin, usable>>

Release(s) ==
  /\ st[s] = "admitted"
  /\ st' = [st EXCEPT ![s] = "released"]
  /\ login' = [login EXCEPT ![s] = None]
  /\ UNCHANGED <<admittedLogin, moved, usable>>

Break(l) ==
  /\ l \in usable
  /\ usable' = usable \ {l}
  /\ UNCHANGED <<st, login, admittedLogin, moved>>

Next ==
  \/ \E s \in Starts : Admit(s) \/ FirstRequest(s) \/ Release(s)
  \/ \E l \in Logins : Break(l)

Spec == Init /\ [][Next]_vars

\* After admission no login holds more than ceil(N/K) of the starts while all logins are usable.
Balanced ==
  usable = Logins =>
    \A l \in Logins : Load(l) <= (Cardinality(Starts) + Cardinality(Logins) - 1) \div Cardinality(Logins)

\* A start keeps the login admission gave it while it is usable; it moves at most once, only
\* after that login became unusable, and records why.
Sticky ==
  \A s \in Starts :
    /\ (st[s] \in {"admitted", "requested"} /\ moved[s] = "none" => login[s] = admittedLogin[s])
    /\ (st[s] \in {"admitted", "requested"} /\ moved[s] = "login-unusable" =>
         login[s] # admittedLogin[s] /\ admittedLogin[s] \notin usable)
    /\ (moved[s] = "login-unusable" => st[s] \in {"admitted", "requested", "released"})

\* A login counts no start that is released or on another login.
Counted ==
  \A l \in Logins : Load(l) <= Cardinality({s \in Starts : st[s] \in {"admitted", "requested"} /\ login[s] = l})

Safe == TypeOK /\ Balanced /\ Sticky /\ Counted
=============================================================================

