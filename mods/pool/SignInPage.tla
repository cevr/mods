---------------------------- MODULE SignInPage ----------------------------
(*
 * Paging the owner when a sign-in expires: reads of one source (good or bad)
 * interleaved with server restarts.
 *
 * A bad read counts a bad streak; the second consecutive bad read sends one
 * notice in the wakes' notify mode, and a durable mark keeps it from repeating
 * while the source stays bad, across a restart. A good read clears the streak
 * and the mark, so a later expiry pages again. lawRun counts the reads' own
 * consecutive bad streak and expected the law's good-to-bad(x2) transitions:
 * notices must equal expected.
 *
 * Mutants (one per rule, each its own configuration): "pageOnOne" pages on
 * the first bad read; "noticeTwice" pages again while the mark stands;
 * "noClear" keeps the mark past a good read so a later expiry is silent;
 * "restartForgets" loses the streak and mark on a restart; "wakeMode" asks
 * wake mode instead of notify.
 *
 * Check: bun scripts/spec.ts mods/pool/SignInPage.tla
 *
 * @reads mods/pool/sign-in-page.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Mutant

VARIABLES
  signIn,     \* the source's sign-in now: "good" | "bad"
  reads,      \* consecutive bad reads the pager has kept
  lawRun,     \* consecutive bad reads of the read sequence itself
  paged,      \* the notice for this expiry was sent (durable)
  notices,    \* notices sent
  expected,   \* the law's good-to-bad(x2) transitions
  mode,       \* the last notice's wake mode: "none" | "notify" | "wake"
  restarts,   \* restarts so far
  broken      \* the rules a history broke

vars == <<signIn, reads, lawRun, paged, notices, expected, mode, restarts, broken>>

ReadGood ==
  /\ signIn = "good"
  /\ reads' = 0
  /\ lawRun' = 0
  /\ paged' = (IF Mutant = "noClear" THEN paged ELSE FALSE)
  /\ UNCHANGED <<signIn, notices, expected, mode, restarts, broken>>

ReadBad ==
  /\ signIn = "bad"
  /\ reads < 4
  /\ lawRun < 4
  /\ expected < 3
  /\ notices < 6
  /\ reads' = reads + 1
  /\ lawRun' = lawRun + 1
  /\ expected' = (IF lawRun = 1 THEN expected + 1 ELSE expected)
  /\ UNCHANGED <<signIn, restarts>>
  /\ \/ /\ ~paged /\ (reads + 1 = 2 \/ Mutant = "pageOnOne")
        /\ notices' = notices + 1
        /\ paged' = TRUE
        /\ mode' = (IF Mutant = "wakeMode" THEN "wake" ELSE "notify")
        /\ broken' = broken \cup (IF reads + 1 = 1 THEN {"pageOnOne"} ELSE {})
     \/ /\ paged
        /\ IF Mutant = "noticeTwice"
           THEN /\ notices' = notices + 1
                /\ broken' = broken \cup {"noticeTwice"}
                /\ UNCHANGED <<paged, mode>>
           ELSE /\ UNCHANGED <<notices, paged, mode, broken>>
     \/ /\ ~paged /\ reads + 1 /= 2 /\ Mutant /= "pageOnOne"
        /\ UNCHANGED <<notices, paged, mode, broken>>

Restart ==
  /\ restarts < 2
  /\ restarts' = restarts + 1
  /\ IF Mutant = "restartForgets"
     THEN /\ reads' = 0
          /\ paged' = FALSE
          /\ broken' = broken \cup {"restartForgets"}
     ELSE /\ UNCHANGED <<reads, paged, broken>>
  /\ UNCHANGED <<signIn, lawRun, notices, expected, mode>>

Toggle ==
  /\ signIn' = (IF signIn = "good" THEN "bad" ELSE "good")
  /\ UNCHANGED <<reads, lawRun, paged, notices, expected, mode, restarts, broken>>

Init ==
  /\ signIn = "good"
  /\ reads = 0
  /\ lawRun = 0
  /\ paged = FALSE
  /\ notices = 0
  /\ expected = 0
  /\ mode = "none"
  /\ restarts = 0
  /\ broken = {}

Next == Toggle \/ ReadGood \/ ReadBad \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ signIn \in {"good", "bad"}
  /\ reads \in 0..4
  /\ lawRun \in 0..4
  /\ paged \in BOOLEAN
  /\ notices \in 0..6
  /\ expected \in 0..3
  /\ mode \in {"none", "notify", "wake"}
  /\ restarts \in 0..2
  /\ broken \subseteq {"pageOnOne", "noticeTwice", "restartForgets"}

\* Every notice is one good-to-bad(x2) transition, and every such transition pages once.
NoticesMatch == notices = expected

\* A notice is only ever the wakes' notify mode: it never starts a turn.
NotifyOnly == mode /= "wake"
====
