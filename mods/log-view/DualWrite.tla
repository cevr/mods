-------------------------------- MODULE DualWrite --------------------------------
(*
 * Formal specification of row LV-2 (mods/log-view/SPEC.md §LV-2), checked
 * exhaustively by everystate via scripts/spec.ts:
 *
 * 1. Dual-write & equivalence (T1): valid candidate calls update the live store
 *    and append one ordered LogRecord (with per-session monotonic seq); refused
 *    calls emit 0 records and leave folded state unchanged; when only candidate
 *    calls have run, folded log state equals the live store.
 * 2. Mixed-version safety (T5): an installed 925b8220 writer may mutate the live
 *    store without writing a LogRecord; the live store remains the truth and
 *    later candidate calls and folds proceed without error.
 * 3. Retry idempotence & intra-session seq order (T6): retrying an already-seen
 *    callID emits no duplicate record, and seq strictly increases per session
 *    even when wall-clock milliseconds tie.
 * 4. Silent TUI dismissal & owed rule (T3): TUI dismiss writes one silent
 *    record (resume = FALSE, waking 0 idle sessions) and closes the question
 *    iff no work waits on it (~owed).
 * 5. Bare-terminal staged receipt (T4): staging writes <head, tree>; verify/land
 *    embeds at most once when staged == gitNow and deletes the staged file;
 *    mismatched staged files are refused and kept on disk.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  CallIds,
  Heads,
  CheckGuard

VARIABLES
  storeOps,
  logOps,
  seenCalls,
  seq,
  refusedLogged,
  installedWrote,
  questionOpen,
  questionOwed,
  dismissCount,
  wokeIdle,
  gitSnap,
  stagedOnce,
  staged,
  embeddedReceipts,
  mismatchDeleted

vars == <<storeOps, logOps, seenCalls, seq, refusedLogged, installedWrote,
          questionOpen, questionOwed, dismissCount, wokeIdle,
          gitSnap, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

TypeOK ==
  /\ storeOps \subseteq (CallIds \cup {"installed"})
  /\ logOps \subseteq CallIds
  /\ seenCalls \subseteq CallIds
  /\ seq \in 0..6
  /\ refusedLogged \in Nat
  /\ installedWrote \in BOOLEAN
  /\ questionOpen \in BOOLEAN
  /\ questionOwed \in BOOLEAN
  /\ dismissCount \in 0..2
  /\ wokeIdle \in BOOLEAN
  /\ gitSnap \in Heads
  /\ stagedOnce \in BOOLEAN
  /\ staged \subseteq Heads
  /\ embeddedReceipts \in 0..6
  /\ mismatchDeleted \in BOOLEAN

Init ==
  /\ storeOps = {}
  /\ logOps = {}
  /\ seenCalls = {}
  /\ seq = 0
  /\ refusedLogged = 0
  /\ installedWrote = FALSE
  /\ questionOpen = TRUE
  /\ questionOwed \in BOOLEAN
  /\ dismissCount = 0
  /\ wokeIdle = FALSE
  /\ gitSnap \in Heads
  /\ stagedOnce = FALSE
  /\ staged = {}
  /\ embeddedReceipts = 0
  /\ mismatchDeleted = FALSE

\* Valid state-carrying tool call (or retry of the same callID) at the same or later wall-clock ms.
CandidateValidCall(cid) ==
  /\ seq < 6
  /\ IF CheckGuard /\ cid \in seenCalls THEN
       UNCHANGED <<storeOps, logOps, seenCalls, seq>>
     ELSE
       /\ storeOps' = storeOps \cup {cid}
       /\ logOps' = IF cid \in logOps /\ ~CheckGuard THEN logOps ELSE logOps \cup {cid}
       /\ seenCalls' = seenCalls \cup {cid}
       /\ seq' = seq + 1
  /\ UNCHANGED <<refusedLogged, installedWrote, questionOpen, questionOwed,
                 dismissCount, wokeIdle, gitSnap, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

\* Refused tool call: leaves 0 records in the log and mutates neither store nor fold.
CandidateRefusedCall ==
  /\ refusedLogged = 0
  /\ refusedLogged' = IF CheckGuard THEN 0 ELSE 1
  /\ UNCHANGED <<storeOps, logOps, seenCalls, seq, installedWrote, questionOpen,
                 questionOwed, dismissCount, wokeIdle, gitSnap, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

\* Installed 925b8220 writer mutates the live store offline without emitting a LogRecord (T5).
InstalledOfflineWrite ==
  /\ ~installedWrote
  /\ installedWrote' = TRUE
  /\ storeOps' = storeOps \cup {"installed"}
  /\ UNCHANGED <<logOps, seenCalls, seq, refusedLogged, questionOpen, questionOwed,
                 dismissCount, wokeIdle, gitSnap, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

\* TUI dismissal on an idle session (T3): silent synthetic (resume = FALSE), respects owed rule.
TuiDismiss ==
  /\ seq < 6
  /\ dismissCount < 1
  /\ dismissCount' = dismissCount + 1
  /\ seq' = seq + 1
  /\ wokeIdle' = IF CheckGuard THEN wokeIdle ELSE TRUE
  /\ questionOpen' = IF questionOwed THEN questionOpen ELSE FALSE
  /\ UNCHANGED <<storeOps, logOps, seenCalls, refusedLogged, installedWrote,
                 questionOwed, gitSnap, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

\* Bare-terminal script stages <git-common-dir>/opencode-receipts/<head>-<tree>.json (T4).
StageBareReceipt(h) ==
  /\ ~stagedOnce
  /\ stagedOnce' = TRUE
  /\ staged' = {h}
  /\ UNCHANGED <<storeOps, logOps, seenCalls, seq, refusedLogged, installedWrote,
                 questionOpen, questionOwed, dismissCount, wokeIdle, gitSnap, embeddedReceipts, mismatchDeleted>>

\* Checkout advances or dirties tracked tree after receipt was staged.
CheckoutMoves(h) ==
  /\ gitSnap # h
  /\ gitSnap' = h
  /\ UNCHANGED <<storeOps, logOps, seenCalls, seq, refusedLogged, installedWrote,
                 questionOpen, questionOwed, dismissCount, wokeIdle, stagedOnce, staged, embeddedReceipts, mismatchDeleted>>

\* Next verify or land checks staged receipts against gitSnap (T4).
VerifyOrLandIngest ==
  /\ seq < 6
  /\ staged # {}
  /\ IF gitSnap \in staged THEN
       /\ embeddedReceipts' = embeddedReceipts + 1
       /\ seq' = seq + 1
       /\ staged' = IF CheckGuard THEN staged \ {gitSnap} ELSE staged
       /\ mismatchDeleted' = mismatchDeleted
     ELSE
       /\ embeddedReceipts' = embeddedReceipts
       /\ seq' = seq
       /\ staged' = IF CheckGuard THEN staged ELSE {}
       /\ mismatchDeleted' = IF CheckGuard THEN mismatchDeleted ELSE TRUE
  /\ UNCHANGED <<storeOps, logOps, seenCalls, refusedLogged, installedWrote,
                 questionOpen, questionOwed, dismissCount, wokeIdle, gitSnap, stagedOnce>>

Next ==
  \/ \E cid \in CallIds : CandidateValidCall(cid)
  \/ CandidateRefusedCall
  \/ InstalledOfflineWrite
  \/ TuiDismiss
  \/ \E h \in Heads : StageBareReceipt(h) \/ CheckoutMoves(h)
  \/ VerifyOrLandIngest

Spec == Init /\ [][Next]_vars

\* T1: When only the candidate has written, the folded log equals the live store;
\*     after an installed 925b8220 write (T5), every candidate record still folds as a subset of the store.
FoldMatchesStore ==
  /\ (~installedWrote => logOps = storeOps)
  /\ logOps \subseteq storeOps

\* T1: A refused tool call leaves 0 LogRecords.
RefusedLeavesNoRecord == refusedLogged = 0

\* T3: TUI dismissal never wakes an idle session, and an owed question never closes by dismissal.
SilentOwedDismiss ==
  /\ ~wokeIdle
  /\ (questionOwed => questionOpen)

\* T4: A staged receipt embeds at most once across multiple lands, and a mismatched staged file is kept.
StagedReceiptLaw ==
  /\ embeddedReceipts <= 1
  /\ ~mismatchDeleted

\* T6: Retried callIDs never advance seq or duplicate records beyond distinct seen calls + synthetic events.
CallIdIdempotent == seq = Cardinality(seenCalls) + dismissCount + embeddedReceipts
==================================================================================
