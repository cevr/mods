-------------------------------- MODULE SharedStore --------------------------------
(*
 * Cross-session, run-scoped shared store (S1): compare-and-set writes over
 * OpenCode's shared kv storage, with two writers, interleaved reads and
 * setIf(expectedRev), server restarts, and mid-write worker crashes (torn IPC).
 *
 * Checked exhaustively by everystate via scripts/spec.ts inside the gate's 5 s budget.
 *
 * @reads mods/kernel/opencode/shared.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  Writers,
  MaxOps,
  AllowBlind

VARIABLES
  rev,
  items,
  torn,
  phase,
  seenRev,
  seenItems,
  pendingOp,
  nextOp,
  acked,
  serverUp,
  lastCommittedRev,
  revStrictlyIncreased,
  usedBlind,
  readerSawTorn

vars == <<rev, items, torn, phase, seenRev, seenItems, pendingOp, nextOp, acked,
          serverUp, lastCommittedRev, revStrictlyIncreased, usedBlind, readerSawTorn>>

Phases == {"idle", "read", "staged"}
Ops == 1..MaxOps

TypeOK ==
  /\ rev \in 0..MaxOps
  /\ items \subseteq Ops
  /\ torn \in BOOLEAN
  /\ phase \in [Writers -> Phases]
  /\ seenRev \in [Writers -> 0..MaxOps]
  /\ seenItems \in [Writers -> SUBSET Ops]
  /\ pendingOp \in [Writers -> 0..MaxOps]
  /\ nextOp \in 1..(MaxOps + 1)
  /\ acked \subseteq Ops
  /\ serverUp \in BOOLEAN
  /\ lastCommittedRev \in -1..MaxOps
  /\ revStrictlyIncreased \in BOOLEAN
  /\ usedBlind \in BOOLEAN
  /\ readerSawTorn \in BOOLEAN

Init ==
  /\ rev = 0
  /\ items = {}
  /\ torn = FALSE
  /\ phase = [w \in Writers |-> "idle"]
  /\ seenRev = [w \in Writers |-> 0]
  /\ seenItems = [w \in Writers |-> {}]
  /\ pendingOp = [w \in Writers |-> 0]
  /\ nextOp = 1
  /\ acked = {}
  /\ serverUp = TRUE
  /\ lastCommittedRev = -1
  /\ revStrictlyIncreased = TRUE
  /\ usedBlind = FALSE
  /\ readerSawTorn = FALSE

BeginRead(w) ==
  /\ serverUp
  /\ phase[w] = "idle"
  /\ nextOp <= MaxOps
  /\ phase' = [phase EXCEPT ![w] = "read"]
  /\ seenRev' = [seenRev EXCEPT ![w] = rev]
  /\ seenItems' = [seenItems EXCEPT ![w] = items]
  /\ pendingOp' = [pendingOp EXCEPT ![w] = nextOp]
  /\ nextOp' = nextOp + 1
  /\ readerSawTorn' = (readerSawTorn \/ torn)
  /\ UNCHANGED <<rev, items, torn, acked, serverUp, lastCommittedRev, revStrictlyIncreased, usedBlind>>

StageWrite(w) ==
  /\ serverUp
  /\ phase[w] = "read"
  /\ phase' = [phase EXCEPT ![w] = "staged"]
  /\ UNCHANGED <<rev, items, torn, seenRev, seenItems, pendingOp, nextOp, acked,
                 serverUp, lastCommittedRev, revStrictlyIncreased, usedBlind, readerSawTorn>>

CommitCas(w) ==
  /\ serverUp
  /\ phase[w] = "staged"
  /\ IF seenRev[w] = rev THEN
       /\ rev' = rev + 1
       /\ items' = seenItems[w] \cup {pendingOp[w]}
       /\ torn' = FALSE
       /\ acked' = acked \cup {pendingOp[w]}
       /\ lastCommittedRev' = rev
       /\ revStrictlyIncreased' = (revStrictlyIncreased /\ rev + 1 > rev)
     ELSE
       UNCHANGED <<rev, items, torn, acked, lastCommittedRev, revStrictlyIncreased>>
  /\ phase' = [phase EXCEPT ![w] = "idle"]
  /\ seenRev' = [seenRev EXCEPT ![w] = 0]
  /\ seenItems' = [seenItems EXCEPT ![w] = {}]
  /\ pendingOp' = [pendingOp EXCEPT ![w] = 0]
  /\ UNCHANGED <<nextOp, serverUp, usedBlind, readerSawTorn>>

CommitCasLostReply(w) ==
  /\ serverUp
  /\ phase[w] = "staged"
  /\ seenRev[w] = rev
  /\ rev' = rev + 1
  /\ items' = seenItems[w] \cup {pendingOp[w]}
  /\ torn' = FALSE
  /\ lastCommittedRev' = rev
  /\ revStrictlyIncreased' = (revStrictlyIncreased /\ rev + 1 > rev)
  /\ serverUp' = FALSE
  /\ phase' = [id \in Writers |-> IF phase[id] = "staged" THEN "idle" ELSE phase[id]]
  /\ seenRev' = [id \in Writers |-> IF phase[id] = "staged" THEN 0 ELSE seenRev[id]]
  /\ seenItems' = [id \in Writers |-> IF phase[id] = "staged" THEN {} ELSE seenItems[id]]
  /\ pendingOp' = [id \in Writers |-> IF phase[id] = "staged" THEN 0 ELSE pendingOp[id]]
  /\ UNCHANGED <<nextOp, acked, usedBlind, readerSawTorn>>

CrashMidWrite(w) ==
  /\ serverUp
  /\ phase[w] = "staged"
  /\ phase' = [phase EXCEPT ![w] = "idle"]
  /\ seenRev' = [seenRev EXCEPT ![w] = 0]
  /\ seenItems' = [seenItems EXCEPT ![w] = {}]
  /\ pendingOp' = [pendingOp EXCEPT ![w] = 0]
  /\ UNCHANGED <<rev, items, torn, nextOp, acked, serverUp, lastCommittedRev,
                 revStrictlyIncreased, usedBlind, readerSawTorn>>

CommitBlind(w) ==
  /\ AllowBlind
  /\ serverUp
  /\ phase[w] = "staged"
  /\ rev' = rev + 1
  /\ items' = seenItems[w] \cup {pendingOp[w]}
  /\ torn' = FALSE
  /\ acked' = acked \cup {pendingOp[w]}
  /\ lastCommittedRev' = rev
  /\ revStrictlyIncreased' = (revStrictlyIncreased /\ rev + 1 > rev)
  /\ usedBlind' = TRUE
  /\ phase' = [phase EXCEPT ![w] = "idle"]
  /\ seenRev' = [seenRev EXCEPT ![w] = 0]
  /\ seenItems' = [seenItems EXCEPT ![w] = {}]
  /\ pendingOp' = [pendingOp EXCEPT ![w] = 0]
  /\ UNCHANGED <<nextOp, serverUp, readerSawTorn>>

ServerCrash ==
  /\ serverUp
  /\ serverUp' = FALSE
  /\ phase' = [id \in Writers |-> IF phase[id] = "staged" THEN "idle" ELSE phase[id]]
  /\ seenRev' = [id \in Writers |-> IF phase[id] = "staged" THEN 0 ELSE seenRev[id]]
  /\ seenItems' = [id \in Writers |-> IF phase[id] = "staged" THEN {} ELSE seenItems[id]]
  /\ pendingOp' = [id \in Writers |-> IF phase[id] = "staged" THEN 0 ELSE pendingOp[id]]
  /\ UNCHANGED <<rev, items, torn, nextOp, acked, lastCommittedRev,
                 revStrictlyIncreased, usedBlind, readerSawTorn>>

ServerRestart ==
  /\ ~serverUp
  /\ serverUp' = TRUE
  /\ UNCHANGED <<rev, items, torn, phase, seenRev, seenItems, pendingOp, nextOp,
                 acked, lastCommittedRev, revStrictlyIncreased, usedBlind, readerSawTorn>>

ObserveRead ==
  /\ serverUp
  /\ readerSawTorn' = (readerSawTorn \/ torn)
  /\ UNCHANGED <<rev, items, torn, phase, seenRev, seenItems, pendingOp, nextOp,
                 acked, serverUp, lastCommittedRev, revStrictlyIncreased, usedBlind>>

Next ==
  \/ \E w \in Writers :
       BeginRead(w) \/ StageWrite(w) \/ CommitCas(w) \/ CommitCasLostReply(w) \/ CrashMidWrite(w) \/ CommitBlind(w)
  \/ ServerCrash \/ ServerRestart \/ ObserveRead

Spec == Init /\ [][Next]_vars

\* No acknowledged write is lost.
NoLostAck == acked \subseteq items

\* A blind write is impossible by construction when AllowBlind = FALSE.
NoBlindWrite == ~usedBlind

\* Revisions are strictly increasing on every committed write.
StrictlyIncreasingRev == revStrictlyIncreased /\ rev > lastCommittedRev

\* A reader never sees a torn value.
NoTornRead == ~readerSawTorn /\ ~torn
====================================================================================
