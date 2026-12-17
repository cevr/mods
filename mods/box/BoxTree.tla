------------------------------ MODULE BoxTree ------------------------------
(*
 * Boxes nest: STARTERS form a tree. The root host (starter 0) starts boxes; a
 * box started with role "orchestrator" runs its own server and is a starter
 * too (it may start worker boxes, orchestrator boxes to depth cap D, and
 * local subagents, which are not boxes); a "worker" box starts nothing.
 *
 * Every box's name carries its lineage: [root |-> 0, parent |-> parent's
 * session, session |-> its own session]; a provider list of names therefore
 * rebuilds the tree. Each starter has its own durable record (rec) and its
 * in-flight creates (inflight); a starter may Restart (inflight lost, record
 * kept) or a box starter may be LOST (its box removed/crashed, its record
 * gone). Losing or cancelling a starter stops every box below it at the
 * nearest live ancestor's reaper (mutant reapOwnChildrenOnly stops only the
 * live ancestor's own children).
 *
 * The cap N is org-wide, counted from the provider's list (InUseCount), not
 * from one starter's memory; the depth cap is D. The create credential, the
 * instabox API key Secret name, is selected only on orchestrator boxes.
 *
 * A child's hand-back is told to its own starter (told[par]); a starter box
 * hands back only after its subtree has handed back or been removed. Reaping
 * is idempotent: two ancestors reaping the same box remove it once and
 * neither fails (mutant doubleReap removes it twice).
 *
 * Mutant = "none" is the design. Each other value takes one guard away:
 * - "perStarterCap": create checks its own children, not the provider list (OrgCapHolds).
 * - "noDepthCap": create ignores D (DepthHolds).
 * - "nameFromSessionOnly": the name carries no parent (LineageNames).
 * - "reapOwnChildrenOnly": a live ancestor stops only its own children (SubtreeRemoved).
 * - "keyOnEveryBox": every box gets the create credential (LeafStartsNothing).
 * - "doubleReap": reaping an already removed box removes it again (NoDoubleReap).
 * - "handBackEarly": a starter box hands back with a live subtree (HandBackClimbs).
 * - "handBackLocal": a child's hand-back is not told to its starter (HandBackClimbs).
 *
 * Check: bun scripts/spec.ts mods/box/BoxTree.tla
 *
 * @reads mods/box/README.md
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  K,        \* potential boxes (session ids 1..K)
  N,        \* org-wide cap on boxes in the whole tree
  D,        \* depth cap on boxes below the root host
  Mutant

Boxes == 1..K
Starters == 0..K
Roles == {"orchestrator", "worker"}
States == {"absent", "creating", "ready", "removing", "removed"}
Ends == {"none", "handback", "cancel", "lost"}

FreshBox(b) == [st |-> "absent", role |-> "none", par |-> 0, dep |-> 0,
                nm |-> [root |-> 0, parent |-> 0, session |-> b],
                key |-> FALSE, hand |-> FALSE, end |-> "none", removals |-> 0]
FreshStarter == [rec |-> {}, inflight |-> {}, told |-> {}]

VARIABLES bx, sr

vars == <<bx, sr>>

Par(b) == bx[b].par
Par2(b) == IF Par(b) = 0 THEN 0 ELSE bx[Par(b)].par
Par3(b) == IF Par2(b) = 0 THEN 0 ELSE bx[Par2(b)].par

\* a is a strict ancestor starter of box b (the root host 0 is every box's ancestor).
Anc(a, b) == a # b /\ (Par(b) = a \/ Par2(b) = a \/ Par3(b) = a)

StarterLive(s) == IF s = 0 THEN TRUE ELSE (bx[s].role = "orchestrator" /\ bx[s].st = "ready" /\ bx[s].end = "none")
StarterDepth(s) == IF s = 0 THEN 0 ELSE bx[s].dep
NearestLive(b) == IF StarterLive(Par(b)) THEN Par(b) ELSE IF Par(b) # 0 /\ StarterLive(Par2(b)) THEN Par2(b) ELSE 0

BoxExists(b) == bx[b].st \in {"creating", "ready", "removing"}
InUseCount == Cardinality({b \in Boxes : BoxExists(b)})
PerStarterCount(s) == Cardinality({b \in Boxes : Par(b) = s /\ BoxExists(b)})

TypeOK ==
  /\ \A b \in Boxes :
       /\ bx[b].st \in States
       /\ bx[b].role \in {"none", "orchestrator", "worker"}
       /\ bx[b].par \in Starters
       /\ bx[b].dep \in 0..K
       /\ bx[b].nm.root \in Starters /\ bx[b].nm.parent \in Starters /\ bx[b].nm.session \in Boxes
       /\ bx[b].key \in BOOLEAN /\ bx[b].hand \in BOOLEAN
       /\ bx[b].end \in Ends
       /\ bx[b].removals \in 0..2
  /\ \A s \in Starters :
       /\ sr[s].rec \subseteq Boxes
       /\ sr[s].inflight \subseteq Boxes
       /\ sr[s].told \subseteq Boxes

Init ==
  /\ bx = [b \in Boxes |-> FreshBox(b)]
  /\ sr = [s \in Starters |-> FreshStarter]

\* A live starter asks the provider for a box: its record is written BEFORE create.
BeginCreate(s, b, r) ==
  /\ StarterLive(s)
  /\ bx[b].st = "absent"
  /\ \A t \in Starters : b \notin sr[t].rec
  /\ IF Mutant = "perStarterCap" THEN PerStarterCount(s) < N ELSE InUseCount < N
  /\ \/ StarterDepth(s) + 1 <= D
     \/ Mutant = "noDepthCap"
  /\ bx' = [bx EXCEPT ![b] = [bx[b] EXCEPT
        !.st = "creating",
        !.role = r,
        !.par = s,
        !.dep = StarterDepth(s) + 1,
        !.nm = (IF Mutant = "nameFromSessionOnly"
                THEN [root |-> 0, parent |-> 0, session |-> b]
                ELSE [root |-> 0, parent |-> s, session |-> b]),
        !.key = (IF Mutant = "keyOnEveryBox" THEN TRUE ELSE r = "orchestrator"),
        !.hand = FALSE,
        !.end = "none",
        !.removals = 0]]
  /\ sr' = [sr EXCEPT ![s] = [sr[s] EXCEPT !.rec = sr[s].rec \cup {b}, !.inflight = sr[s].inflight \cup {b}]]

CreateOk(b) ==
  /\ bx[b].st = "creating"
  /\ bx' = [bx EXCEPT ![b] = [bx[b] EXCEPT !.st = "ready"]]
  /\ sr' = [sr EXCEPT ![Par(b)] = [sr[Par(b)] EXCEPT !.inflight = sr[Par(b)].inflight \ {b}]]

CreateFail(b) ==
  /\ bx[b].st = "creating"
  /\ bx' = [bx EXCEPT ![b] = FreshBox(b)]
  /\ sr' = [sr EXCEPT ![Par(b)] = [sr[Par(b)] EXCEPT !.rec = sr[Par(b)].rec \ {b}, !.inflight = sr[Par(b)].inflight \ {b}]]

\* A starter restarts: its in-flight creates are forgotten, its durable record and told notices stay.
Restart(s) ==
  /\ StarterLive(s)
  /\ sr' = [sr EXCEPT ![s] = [sr[s] EXCEPT !.inflight = {}]]
  /\ UNCHANGED bx

\* A box hands back: a starter box only after its subtree handed back or was removed.
HandBack(b) ==
  /\ bx[b].st = "ready"
  /\ bx[b].end = "none"
  /\ \/ bx[b].role = "worker"
     \/ Mutant = "handBackEarly"
     \/ \A c \in Boxes : Anc(b, c) => (bx[c].end = "handback" \/ bx[c].st \in {"absent", "removed"})
  /\ bx' = [bx EXCEPT ![b] = [bx[b] EXCEPT !.st = "removing", !.end = "handback", !.hand = TRUE]]
  /\ sr' = IF Mutant = "handBackLocal"
           THEN sr
           ELSE [sr EXCEPT ![Par(b)] = [sr[Par(b)] EXCEPT !.told = sr[Par(b)].told \cup {b}]]

\* A box is cancelled: it and every box below it stop (at the nearest live ancestor's reaper).
Cancel(b) ==
  /\ bx[b].st \in {"creating", "ready"}
  /\ bx[b].end = "none"
  /\ bx' = [c \in Boxes |->
       IF c = b
       THEN [bx[c] EXCEPT !.st = "removing", !.end = "cancel", !.hand = FALSE]
       ELSE IF Anc(b, c) /\ bx[c].st \in {"creating", "ready"}
               /\ (Mutant # "reapOwnChildrenOnly" \/ Par(c) = NearestLive(b))
            THEN [bx[c] EXCEPT !.st = "removing"]
            ELSE bx[c]]
  /\ UNCHANGED sr

\* A starter box is lost (its box removed or crashed): its record is gone and its subtree stops.
Lose(b) ==
  /\ bx[b].role = "orchestrator"
  /\ bx[b].st = "ready"
  /\ bx[b].end = "none"
  /\ bx' = [c \in Boxes |->
       IF c = b
       THEN [bx[c] EXCEPT !.st = "removed", !.end = "lost", !.hand = FALSE]
       ELSE IF Anc(b, c) /\ bx[c].st \in {"creating", "ready"}
               /\ (Mutant # "reapOwnChildrenOnly" \/ Par(c) = NearestLive(b))
            THEN [bx[c] EXCEPT !.st = "removing"]
            ELSE bx[c]]
  /\ sr' = [sr EXCEPT ![b] = FreshStarter]

\* A live ancestor reaps a box in removing: the provider removes it once.
Reap(a, b) ==
  /\ StarterLive(a)
  /\ Anc(a, b)
  /\ bx[b].st = "removing"
  /\ \/ Mutant # "reapOwnChildrenOnly"
     \/ Par(b) = a
  /\ bx' = [bx EXCEPT ![b] = [bx[b] EXCEPT !.st = "removed", !.removals = bx[b].removals + 1]]
  /\ UNCHANGED sr

\* A second ancestor reaps the same box: design no-op (it is already gone); doubleReap removes it again.
ReapAgain(a, b) ==
  /\ StarterLive(a)
  /\ Anc(a, b)
  /\ bx[b].st = "removed"
  /\ bx[b].removals < 2
  /\ \/ Mutant # "reapOwnChildrenOnly"
     \/ Par(b) = a
  /\ bx' = IF Mutant = "doubleReap"
           THEN [bx EXCEPT ![b] = [bx[b] EXCEPT !.removals = bx[b].removals + 1]]
           ELSE bx
  /\ UNCHANGED sr

Next ==
  \/ \E s \in Starters, b \in Boxes, r \in Roles : BeginCreate(s, b, r)
  \/ \E b \in Boxes : CreateOk(b) \/ CreateFail(b)
  \/ \E s \in Starters : Restart(s)
  \/ \E b \in Boxes : HandBack(b) \/ Cancel(b) \/ Lose(b)
  \/ \E a \in Starters, b \in Boxes : Reap(a, b) \/ ReapAgain(a, b)

Spec == Init /\ [][Next]_vars /\ \A b \in Boxes : WF_vars(Reap(0, b)) /\ WF_vars(CreateOk(b))

\* At most N boxes exist in the whole tree, counted from the provider's list.
OrgCapHolds == InUseCount <= N

\* No box is deeper than D.
DepthHolds == \A b \in Boxes : BoxExists(b) => bx[b].dep <= D

\* Every box's name determines its root, parent and session, so list() alone rebuilds the tree.
LineageNames == \A b \in Boxes : BoxExists(b) => bx[b].nm = [root |-> 0, parent |-> bx[b].par, session |-> b]

\* A cancelled or lost starter has no box below it left running (all are removing or gone).
SubtreeRemoved ==
  \A s \in Boxes, b \in Boxes :
    (bx[s].end \in {"cancel", "lost"} /\ Anc(s, b) /\ BoxExists(b)) => bx[b].st = "removing"

\* A worker box holds no create credential (the API key Secret name) and has no children.
LeafStartsNothing ==
  \A b \in Boxes :
    BoxExists(b) =>
      ((bx[b].role = "worker" => (~bx[b].key /\ \A c \in Boxes : bx[c].par # b))
       /\ (bx[b].key => bx[b].role = "orchestrator"))

\* Two ancestors reaping the same box remove it once and neither fails.
NoDoubleReap == \A b \in Boxes : bx[b].removals <= 1

\* A child's hand-back reaches its own starter; a starter hands back only after its subtree has.
HandBackClimbs ==
  /\ \A b \in Boxes :
       bx[b].end = "handback" =>
         IF bx[b].par = 0 THEN b \in sr[0].told
         ELSE (b \in sr[bx[b].par].told \/ bx[bx[b].par].end = "lost")
  /\ \A b \in Boxes :
       (bx[b].end = "handback" /\ bx[b].role = "orchestrator") =>
         \A c \in Boxes : Anc(b, c) => (bx[c].end = "handback" \/ bx[c].st \in {"absent", "removed"})

\* Every box in removing is eventually removed (under WF_vars(Reap(0, b)) for every box b).
OrphansRemoved == \A b \in Boxes : (bx[b].st = "removing") ~> (bx[b].st = "removed")

\* A lost starter's whole subtree is eventually removed (Lose moves it to removing; the root's reaper removes it).
LostSubtreeRemoved == \A s \in Boxes, b \in Boxes : (bx[s].end = "lost" /\ Anc(s, b)) ~> (bx[b].st = "removed")
=============================================================================
