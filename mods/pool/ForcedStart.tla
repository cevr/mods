---------------------------- MODULE ForcedStart ----------------------------
(*
 * An orchestrator's forced start passes the pool's spend-evenly lines, the
 * month's and the week's, for that start and its child's run (orchestrate
 * model.ts `forceOf`, pool model.ts `paceAsked`/`forcedPace`, fleet.ts
 * `ForcedRun`, pace.ts `liftMonth`). It replaces the push's month lift.
 *
 * Two pools, one account each, two sessions. An account may be past an even
 * line (the month's or the week's), and may stand on the NEVER list: at its
 * 5-hour hold line, at a limit the provider reports (a refusal, a retry-after,
 * a spent window), with no reading to go out on, or needing a sign-in. Starts
 * also need the launch agreement and, out of the Sabbath, the latch open.
 *
 * A caller is an orchestrator (a root or the orchestrator agent) or a worker.
 * A start asks force or not; it is forced only when its caller is an
 * orchestrator. A forced start that runs forces its child's run on the pool it
 * runs on; the run ends when the child hands back, is stopped or removed
 * (`End`), and a restart keeps it (`Restart`). A turn the pool's own hold
 * ends (`Hold`: the 5-hour line, a provider's retry-after; the Sabbath rests a
 * request within its turn) is the same run when it resumes by itself
 * (`Resume`): it keeps its force (cmd/pool/server.ts: a failed execution with
 * the pool's held row releases with `goesOn`). A turn that ends while a
 * background shell or subagent of its own runs (`Wait`) is no hand-back either:
 * the work's end wakes the same run (`Woken`), its force kept (the newest
 * `experimental.idle` listed the work). A new start of a session that
 * does not ask force unforces it. A request is admitted on the even lines
 * only when its session's run is forced on that pool.
 *
 * `broken` keeps the name of each rule an admission ever broke (a history
 * variable): each admission is judged as it happens, on the account's lines,
 * the force, the caller, the latch and the agreement as they stood then.
 *
 * Mutants (one per guard, each its own configuration): "worker" lets a worker
 * force; "noend" keeps a run forced past its end; "other" lets a forced run
 * pass another pool's lines; "session" lets a forced run's force reach another
 * session; "short" lets a force pass the 5-hour line; "hard" a provider's limit;
 * "evidence" a missing reading; "signin" a sign-in; "agreement" the launch
 * agreement; "sabbath" the Sabbath latch; "release" ends the force when a
 * hold ends the run's turn; "background" when a turn ends on background work.
 *
 * Check: bun scripts/spec.ts mods/pool/ForcedStart.tla
 *
 * @reads mods/pool/pace.ts mods/pool/model.ts mods/pool/fleet.ts mods/orchestrate/model.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Mutant

VARIABLES
  even,     \* [Pools -> BOOLEAN]: the account is past an even line (the month's or the week's)
  never,    \* [Pools -> Never \cup {"none"}]: what of the NEVER list the account stands on
  sabbath,  \* the Sabbath latch holds starts
  agreed,   \* the launch agreement is given
  forced,   \* [Sessions -> Pools \cup {"none"}]: the pool a session's run is forced on
  running,  \* [Sessions -> BOOLEAN]: the session's run goes on
  waiting,  \* [Sessions -> BOOLEAN]: the run's turn ended with background work of its own running, whose end wakes it
  held,     \* [Sessions -> BOOLEAN]: the run's turn a hold ended; the pool resumes it by itself
  broken    \* the rules some admission broke

vars == <<even, never, sabbath, agreed, forced, running, waiting, held, broken>>

Pools == {"go", "other"}
Sessions == {"s1", "s2"}
Callers == {"orchestrator", "worker"}
Never == {"short", "hard", "evidence", "signin"}

\* Whether a start's force counts: its caller is an orchestrator ("worker": any caller's).
Counts(caller) == caller = "orchestrator" \/ Mutant = "worker"

\* The NEVER item a force passes: none, but in the mutant that lets that one through.
Passed(n) == n = Mutant

\* An account takes work: nothing on the NEVER list holds it (but what a mutant's force passes), and past an even line only forced.
Takes(p, force) ==
  /\ (never[p] = "none" \/ (force /\ Passed(never[p])))
  /\ (~even[p] \/ force)

\* A session's run is forced on pool p ("other": on any pool; "session": another session's run forced on p forces this one).
RunForced(s, p) ==
  \/ forced[s] = p
  \/ (Mutant = "other" /\ forced[s] # "none")
  \/ (Mutant = "session" /\ \E t \in Sessions : forced[t] = p)

\* The rules an admission on pool p breaks: `force` it went out forced, `own` its own run forced on p, `worker` by a worker's force.
Breaks(p, force, own, worker, latch) ==
  {r \in {"even", "pool", "never", "worker", "latch", "resume"} :
     \/ (r = "even" /\ even[p] /\ ~force)
     \/ (r = "pool" /\ even[p] /\ ~own)
     \/ (r = "never" /\ never[p] # "none")
     \/ (r = "worker" /\ worker)
     \/ (r = "latch" /\ ~latch)}

TypeOK ==
  /\ even \in [Pools -> BOOLEAN]
  /\ never \in [Pools -> Never \cup {"none"}]
  /\ sabbath \in BOOLEAN
  /\ agreed \in BOOLEAN
  /\ forced \in [Sessions -> Pools \cup {"none"}]
  /\ running \in [Sessions -> BOOLEAN]
  /\ waiting \in [Sessions -> BOOLEAN]
  /\ held \in [Sessions -> BOOLEAN]
  /\ broken \subseteq {"even", "pool", "never", "worker", "latch", "resume"}

Init ==
  /\ even \in [Pools -> BOOLEAN]
  /\ never = [p \in Pools |-> "none"]
  /\ sabbath = FALSE
  /\ agreed = TRUE
  /\ forced = [s \in Sessions |-> "none"]
  /\ running = [s \in Sessions |-> FALSE]
  /\ waiting = [s \in Sessions |-> FALSE]
  /\ held = [s \in Sessions |-> FALSE]
  /\ broken = {}

\* A reading, a refusal or a sign-in moves an account's lines (the NEVER list on "go" alone: each guard needs one pool); the clock moves the Sabbath; a peer moves the agreement.
Read ==
  /\ \E p \in Pools, e \in BOOLEAN, n \in Never \cup {"none"} :
       /\ p = "go" \/ n = "none"
       /\ even' = [even EXCEPT ![p] = e]
       /\ never' = [never EXCEPT ![p] = n]
  /\ UNCHANGED <<sabbath, agreed, forced, running, waiting, held, broken>>
Clock ==
  /\ \E b, a \in BOOLEAN : sabbath' = b /\ agreed' = a
  /\ UNCHANGED <<even, never, forced, running, waiting, held, broken>>

\* A start of session s (a new child, or a later round) on pool p, by a caller, asking force or not. It runs only out
\* of the Sabbath ("sabbath": a forced one in it too) and with the agreement ("agreement": a forced one without it).
\* A forced start that runs forces its run on p; an unforced one leaves its run unforced (a later round is forced only
\* if it says so again).
Start ==
  /\ \E s \in Sessions, p \in Pools, caller \in Callers, asked \in BOOLEAN :
       LET force == asked /\ Counts(caller) IN
       /\ (~sabbath \/ (Mutant = "sabbath" /\ force))
       /\ (agreed \/ (Mutant = "agreement" /\ force))
       /\ Takes(p, force)
       /\ forced' = [forced EXCEPT ![s] = IF force THEN p ELSE "none"]
       /\ running' = [running EXCEPT ![s] = TRUE]
       /\ waiting' = [waiting EXCEPT ![s] = FALSE]
       /\ held' = [held EXCEPT ![s] = FALSE]
       /\ broken' = broken \cup Breaks(p, force, force, force /\ caller = "worker", ~sabbath /\ agreed)
  /\ UNCHANGED <<even, never, sabbath, agreed>>

\* A request of a running session on pool p: forced only by that session's own run forced on p.
Request ==
  /\ \E s \in Sessions, p \in Pools :
       /\ running[s]
       /\ ~waiting[s]
       /\ ~held[s]
       /\ Takes(p, RunForced(s, p))
       /\ broken' = broken \cup Breaks(p, RunForced(s, p), forced[s] = p, FALSE, TRUE)
  /\ UNCHANGED <<even, never, sabbath, agreed, forced, running, waiting, held>>

\* A hold the force never passes ends the run's turn; the pool resumes it by itself, the same run with the same force
\* ("release": the force ends there, which breaks "resume").
Hold ==
  /\ \E s \in Sessions :
       /\ running[s]
       /\ ~waiting[s]
       /\ ~held[s]
       /\ held' = [held EXCEPT ![s] = TRUE]
       /\ forced' = IF Mutant = "release" THEN [forced EXCEPT ![s] = "none"] ELSE forced
       /\ broken' = broken \cup {r \in {"resume"} : forced'[s] # forced[s]}
  /\ UNCHANGED <<even, never, sabbath, agreed, running, waiting>>

\* The hold opens by itself: the same run goes on.
Resume ==
  /\ \E s \in Sessions :
       /\ held[s]
       /\ held' = [held EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<even, never, sabbath, agreed, forced, running, waiting, broken>>

\* The run's turn ends while background work of its own runs: no hand-back, and its force stays ("background": the
\* force ends there, which breaks "resume").
Wait ==
  /\ \E s \in Sessions :
       /\ running[s]
       /\ ~waiting[s]
       /\ ~held[s]
       /\ waiting' = [waiting EXCEPT ![s] = TRUE]
       /\ forced' = IF Mutant = "background" THEN [forced EXCEPT ![s] = "none"] ELSE forced
       /\ broken' = broken \cup {r \in {"resume"} : forced'[s] # forced[s]}
  /\ UNCHANGED <<even, never, sabbath, agreed, running, held>>

\* The background work ends and wakes the session: the same run goes on.
Woken ==
  /\ \E s \in Sessions :
       /\ waiting[s]
       /\ waiting' = [waiting EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<even, never, sabbath, agreed, forced, running, held, broken>>

\* The child hands back or is stopped: its run ends, and its force with it ("noend": the force stays).
End ==
  /\ \E s \in Sessions :
       /\ running[s]
       /\ running' = [running EXCEPT ![s] = FALSE]
       /\ waiting' = [waiting EXCEPT ![s] = FALSE]
       /\ held' = [held EXCEPT ![s] = FALSE]
       /\ forced' = IF Mutant = "noend" THEN forced ELSE [forced EXCEPT ![s] = "none"]
  /\ UNCHANGED <<even, never, sabbath, agreed, broken>>

\* The server restarts: the forced runs are stored with their runs, and are kept.
Restart == UNCHANGED vars

Next == Read \/ Clock \/ Start \/ Request \/ Hold \/ Resume \/ Wait \/ Woken \/ End \/ Restart

Spec == Init /\ [][Next]_vars

\* No account past an even line takes work without a forced run on it (a forced start, or its session's run forced on that pool).
NoEvenPassUnforced == "even" \notin broken

\* A request passes an even line only by its own session's run, forced on that very pool.
OwnRunOwnPool == "pool" \notin broken

\* The force ends with its run: no session that is not running holds a forced run.
ForceEndsWithRun == \A s \in Sessions : forced[s] # "none" => running[s]

\* Nothing on the NEVER list is passed, forced or not.
NeverPassed == "never" \notin broken

\* A worker cannot force: a forced start is an orchestrator's.
WorkerCannotForce == "worker" \notin broken

\* A run whose turn a hold ended, or that waited on its own background work, resumes with the force it had.
HeldRunKeepsForce == "resume" \notin broken

\* No start runs in the Sabbath or without the launch agreement, forced or not.
LatchAndAgreementHold == "latch" \notin broken
=============================================================================
