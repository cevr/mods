---------------------------- MODULE ChildLifecycle ----------------------------
(*
 * Subagent child lifecycle, provenance basis, reload preservation, observer
 * revision floors, and restart row reconstruction (mods/kernel/child-lifecycle.ts,
 * mods/kernel/subagents.ts, mods/kernel/opencode/child-lifecycle.ts,
 * cmd/kernel/server.ts).
 *
 * Check: bun scripts/spec.ts mods/kernel/ChildLifecycle.tla
 * Conformance: cmd/kernel/settle-child-attempts.sim.test.ts
 *
 * @reads mods/kernel/child-lifecycle.ts mods/kernel/subagents.ts
 * @reads mods/kernel/opencode/child-lifecycle.ts mods/kernel/opencode/child-row.ts cmd/kernel/server.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS
  InboxIds,
  MaxSeq,
  MaxRev,
  MaxActivation,
  MaxGenerations,
  MaxIncarnations,
  ConformOnly,
  TrackTrace,
  EnableSecondObserver,
  CheckGuards

VARIABLES
  phase,
  generation,
  route,
  compatible,
  room,
  refused,
  sawNotice,
  deniedThenStarted,
  incompatibleStarted,
  endState,
  handBack,
  closedRound,
  delivered,
  seen,
  seq,
  stepError,
  pendingShell,
  pendingWake,
  traceTag,
  exitObserved,
  cutBroken,
  activation,
  execution,
  executionSeen,
  oldExecutionSeen,
  shellSeen,
  exitSeen,
  pending,
  ordinary,
  inputSeen,
  inputExecution,
  admission,
  actualAdmission,
  unseenThrough,
  incarnation,
  stopSeen,
  foreignPreserved,
  instanceSound,
  owner,
  ownerDirty,
  rowObs,
  toolObs,
  reloadPreserved

sVars == <<phase, generation, route, compatible, room, refused, sawNotice,
           deniedThenStarted, incompatibleStarted, endState, handBack,
           closedRound, delivered, seen, seq, stepError, pendingShell,
           pendingWake, traceTag, exitObserved, cutBroken, activation, execution,
           executionSeen, oldExecutionSeen, shellSeen, exitSeen, pending,
           ordinary, inputSeen, inputExecution, admission, actualAdmission,
           unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound>>

tVars == <<owner, ownerDirty, rowObs, toolObs, reloadPreserved>>
vars == <<sVars, tVars>>

Phases == {"Held", "Active", "ShellWork", "ResultUndetermined", "WakePending", "Recovering", "Unknown", "Settled"}
Routes == {"None", "Primary", "Secondary"}
Ends == {"NoEnd", "Ok", "Failed", "Cancelled"}
Bases == {"Current", "AsOf"}
AllInputs == {1, 2, 3}

Tag(name) == IF TrackTrace THEN name ELSE IF name = "diagnostic" THEN "diagnostic" ELSE ""

ZeroInputs == [i \in AllInputs |-> 0]
ZeroPairs == [i \in InboxIds |-> 0]

NoObsReply == [
  rev |-> 0,
  obsPhase |-> "Other",
  basis |-> "Current",
  terminalFact |-> FALSE,
  basisMatches |-> TRUE
]

NoObserver == [
  last |-> NoObsReply,
  inflight |-> NoObsReply,
  requested |-> FALSE,
  checking |-> TRUE,
  floor |-> 0,
  inHistory |-> TRUE
]

RowFromFacts(ph, en, sh, wk, ex, lingered) ==
  IF ph = "Active" THEN "Working"
  ELSE IF sh \/ wk THEN "Waiting"
  ELSE IF ex /\ en = "Failed" THEN "Undetermined"
  ELSE IF en = "Failed" /\ ph = "Settled" THEN (IF lingered THEN "Hidden" ELSE "Failure")
  ELSE "Other"

VisibleRow(ph, en, lingered) ==
  IF ph = "Active" THEN "Working"
  ELSE IF ph = "ShellWork" \/ ph = "WakePending" THEN "Waiting"
  ELSE IF ph = "ResultUndetermined" THEN "Undetermined"
  ELSE IF ph = "Settled" /\ en = "Failed" THEN (IF lingered THEN "Hidden" ELSE "Failure")
  ELSE "Other"

RestoredRow(lingered) ==
  RowFromFacts(phase, endState, phase = "ShellWork" /\ pendingShell, phase = "WakePending" /\ pendingWake, exitObserved, lingered)

EvaluatedAt(ph, stSeen, exSeen, shSeen, exiSeen, pend, inSeen) ==
  IF ph = "Held" THEN {}
  ELSE IF ph = "Unknown" THEN {stSeen}
  ELSE IF ph = "ShellWork" THEN {exSeen, shSeen}
  ELSE IF ph = "ResultUndetermined" THEN {exSeen, exiSeen}
  ELSE IF ph = "WakePending" THEN {exSeen, inSeen[IF 1 \in pend THEN 1 ELSE 2]}
  ELSE {exSeen}

BasisFor(usedSet, act) ==
  IF \A s \in usedSet : s = act THEN "Current" ELSE "AsOf"

CurrentUsed == EvaluatedAt(phase, stopSeen, executionSeen, shellSeen, exitSeen, pending, inputSeen)
CurrentBasis == BasisFor(CurrentUsed, activation)

AnswerAt(rev, sq, ph, en, stSeen, exSeen, shSeen, exiSeen, pend, inSeen, act) ==
  LET usedSet == EvaluatedAt(ph, stSeen, exSeen, shSeen, exiSeen, pend, inSeen)
      bas == BasisFor(usedSet, act)
  IN [
       rev |-> rev,
       seq |-> sq,
       phase |-> ph,
       end |-> en,
       obsPhase |-> IF ph \in {"Settled", "ShellWork"} THEN ph ELSE "Other",
       basis |-> bas,
       terminalFact |-> (ph = "Settled" /\ exSeen = act),
       basisMatches |-> (bas = BasisFor(usedSet, act))
     ]

OwnerSlice(ans) == [
  rev |-> ans.rev,
  obsPhase |-> ans.obsPhase,
  basis |-> ans.basis,
  terminalFact |-> ans.terminalFact,
  basisMatches |-> ans.basisMatches
]

CurrentOwner(rev) ==
  OwnerSlice(AnswerAt(rev, seq, phase, endState, stopSeen, executionSeen, shellSeen, exitSeen, pending, inputSeen, activation))

TakeRead(obs, own) == [obs EXCEPT !.inflight = own, !.requested = TRUE, !.checking = TRUE]
Invalidate(obs, rev) == [obs EXCEPT !.floor = rev, !.checking = TRUE]
AcceptObs(obs) ==
  IF obs.inflight.rev < obs.floor \/ obs.inflight.rev < obs.last.rev
  THEN [obs EXCEPT !.requested = FALSE]
  ELSE [obs EXCEPT !.requested = FALSE, !.last = obs.inflight, !.checking = FALSE, !.inHistory = TRUE]

ValidObserver(obs) ==
  /\ obs.inHistory
  /\ (obs.checking \/ obs.last.rev >= obs.floor)
  /\ ((~obs.checking /\ obs.last.obsPhase = "Settled" /\ obs.last.basis = "Current") => obs.last.terminalFact)

MarkOwnerDirty ==
  /\ ownerDirty' = TRUE
  /\ UNCHANGED <<owner, rowObs, toolObs, reloadPreserved>>

TypeOK ==
  /\ phase \in Phases
  /\ generation \in 1..2
  /\ route \in Routes
  /\ compatible \in BOOLEAN
  /\ room \in BOOLEAN
  /\ refused \in BOOLEAN
  /\ sawNotice \in BOOLEAN
  /\ deniedThenStarted \in BOOLEAN
  /\ incompatibleStarted \in BOOLEAN
  /\ endState \in Ends
  /\ handBack \in BOOLEAN
  /\ closedRound \in BOOLEAN
  /\ delivered \in 0..1
  /\ seen \in 0..2
  /\ seq \in 0..MaxSeq
  /\ stepError \in BOOLEAN
  /\ pendingShell \in BOOLEAN
  /\ pendingWake \in BOOLEAN
  /\ exitObserved \in BOOLEAN
  /\ cutBroken \in BOOLEAN
  /\ activation \in 1..MaxActivation
  /\ execution \in 0..MaxSeq
  /\ pending \subseteq InboxIds
  /\ ordinary \subseteq InboxIds
  /\ unseenThrough \in 0..MaxSeq
  /\ incarnation \in 1..2
  /\ foreignPreserved \in BOOLEAN
  /\ instanceSound \in BOOLEAN
  /\ ownerDirty \in BOOLEAN
  /\ reloadPreserved \in BOOLEAN

Init ==
  /\ phase = "Held"
  /\ generation = 1
  /\ route = "None"
  /\ compatible = FALSE
  /\ room = FALSE
  /\ refused = FALSE
  /\ sawNotice = FALSE
  /\ deniedThenStarted = FALSE
  /\ incompatibleStarted = FALSE
  /\ endState = "NoEnd"
  /\ handBack = FALSE
  /\ closedRound = FALSE
  /\ delivered = 0
  /\ seen = 1
  /\ seq = 0
  /\ stepError = FALSE
  /\ pendingShell = FALSE
  /\ pendingWake = FALSE
  /\ traceTag = ""
  /\ exitObserved = FALSE
  /\ cutBroken = FALSE
  /\ activation = 1
  /\ execution = 0
  /\ executionSeen = 0
  /\ oldExecutionSeen = 0
  /\ shellSeen = 0
  /\ exitSeen = 0
  /\ pending = {}
  /\ ordinary = {}
  /\ inputSeen = ZeroInputs
  /\ inputExecution = ZeroPairs
  /\ admission = ZeroPairs
  /\ actualAdmission = ZeroPairs
  /\ unseenThrough = 0
  /\ incarnation = 1
  /\ stopSeen = 0
  /\ foreignPreserved = TRUE
  /\ instanceSound = TRUE
  /\ owner = NoObsReply
  /\ ownerDirty = FALSE
  /\ rowObs = NoObserver
  /\ toolObs = NoObserver
  /\ reloadPreserved = TRUE

ReadCatalog(v) ==
  /\ phase = "Held"
  /\ compatible # v
  /\ compatible' = v
  /\ UNCHANGED <<phase, generation, route, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen,
                 exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

ReadPace(v) ==
  /\ phase = "Held"
  /\ room # v
  /\ room' = v
  /\ UNCHANGED <<phase, generation, route, compatible, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen,
                 exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

Admit ==
  /\ phase = "Held"
  /\ ~refused
  /\ (room \/ compatible)
  /\ seq < MaxSeq
  /\ phase' = "Active"
  /\ route' = IF room THEN "Primary" ELSE "Secondary"
  /\ compatible' = FALSE
  /\ room' = FALSE
  /\ seq' = seq + 1
  /\ execution' = execution + 1
  /\ executionSeen' = activation
  /\ traceTag' = Tag("started")
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, stepError, pendingShell, pendingWake,
                 exitObserved, cutBroken, activation, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary,
                 inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation,
                 stopSeen, foreignPreserved, instanceSound>>

Notice ==
  /\ phase \in {"Active", "Recovering", "ShellWork", "WakePending"}
  /\ ~sawNotice
  /\ sawNotice' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen,
                 exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

StopAuthorization ==
  /\ phase \in {"Active", "Recovering"}
  /\ ~refused
  /\ refused' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen,
                 exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

Shutdown ==
  /\ phase = "Active"
  /\ phase' = "Recovering"
  /\ traceTag' = Tag("shutdown")
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 exitObserved, cutBroken, activation, execution, oldExecutionSeen, shellSeen, exitSeen, pending,
                 ordinary, inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation,
                 stopSeen, foreignPreserved, instanceSound>>

Resume ==
  /\ phase = "Recovering"
  /\ ~refused
  /\ seq < MaxSeq
  /\ phase' = "Active"
  /\ seq' = seq + 1
  /\ execution' = execution + 1
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, oldExecutionSeen, shellSeen, exitSeen, pending,
                 ordinary, inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation,
                 stopSeen, foreignPreserved, instanceSound>>

ShellPending ==
  /\ phase = "Active"
  /\ ~pendingShell
  /\ pendingShell' = TRUE
  /\ shellSeen' = activation
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, stepError,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

Diagnostic ==
  /\ phase = "Active"
  /\ (~stepError \/ traceTag # "diagnostic")
  /\ stepError' = TRUE
  /\ traceTag' = "diagnostic"
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, pendingShell,
                 pendingWake, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen,
                 shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

FailedSegment ==
  /\ phase = "Active"
  /\ ~pendingWake
  /\ seq < MaxSeq
  /\ phase' = IF pendingShell THEN "ShellWork" ELSE "Settled"
  /\ endState' = "Failed"
  /\ seq' = seq + 1
  /\ traceTag' = Tag("failed")
  /\ exitObserved' = FALSE
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 handBack, closedRound, delivered, seen, stepError, pendingShell, pendingWake, cutBroken, activation,
                 execution, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution,
                 admission, actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved,
                 instanceSound>>

ShellExited ==
  /\ pendingShell
  /\ phase \in {"Active", "ShellWork"}
  /\ pendingShell' = FALSE
  /\ phase' = IF phase = "ShellWork" THEN "ResultUndetermined" ELSE "Active"
  /\ exitObserved' = (phase = "ShellWork")
  /\ traceTag' = Tag("exited")
  /\ exitSeen' = activation
  /\ ownerDirty' = IF phase = "ShellWork" THEN TRUE ELSE ownerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingWake, cutBroken, activation,
                 execution, executionSeen, oldExecutionSeen, shellSeen, pending, ordinary, inputSeen,
                 inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                 foreignPreserved, instanceSound, owner, rowObs, toolObs, reloadPreserved>>

WakeEnqueued(id) ==
  /\ phase \in {"ResultUndetermined", "WakePending"}
  /\ endState = "Failed"
  /\ delivered = 0
  /\ id \notin (pending \cup ordinary)
  /\ seq < MaxSeq
  /\ pendingWake' = TRUE
  /\ phase' = "WakePending"
  /\ traceTag' = Tag("enqueued")
  /\ exitObserved' = FALSE
  /\ pending' = pending \cup {id}
  /\ inputSeen' = [inputSeen EXCEPT ![id] = activation]
  /\ seq' = seq + 1
  /\ inputExecution' = [inputExecution EXCEPT ![id] = execution]
  /\ admission' = [admission EXCEPT ![id] = seq + 1]
  /\ actualAdmission' = [actualAdmission EXCEPT ![id] = seq + 1]
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, stepError, pendingShell, cutBroken, activation,
                 execution, executionSeen, oldExecutionSeen, shellSeen, exitSeen, ordinary, unseenThrough,
                 incarnation, stopSeen, foreignPreserved, instanceSound>>

WakeCancelled(id) ==
  /\ phase \in {"WakePending", "Active"}
  /\ id \in pending
  /\ seq < MaxSeq
  /\ LET rest == pending \ {id}
         done == rest = {}
         attributable == admission[id] > unseenThrough
         closesEpoch == done /\ phase = "WakePending" /\ attributable /\ inputExecution[id] = execution
     IN /\ pending' = rest
        /\ pendingWake' = ~done
        /\ phase' = IF closesEpoch THEN "Settled"
                     ELSE IF done /\ phase = "WakePending" THEN "Unknown"
                     ELSE phase
        /\ traceTag' = Tag("cancelled")
        /\ inputSeen' = [inputSeen EXCEPT ![id] = activation]
        /\ seq' = seq + 1
        /\ instanceSound' = (instanceSound /\ (~attributable \/ admission[id] = actualAdmission[id]))
        /\ executionSeen' = IF closesEpoch THEN activation ELSE executionSeen
        /\ MarkOwnerDirty
        /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError,
                       pendingShell, exitObserved, cutBroken, activation, execution, oldExecutionSeen, shellSeen,
                       exitSeen, ordinary, inputExecution, admission, actualAdmission, unseenThrough,
                       incarnation, stopSeen, foreignPreserved>>

ReuseForNotice(id) ==
  /\ ~ConformOnly
  /\ admission[id] > 0
  /\ id \notin (pending \cup ordinary)
  /\ seq < MaxSeq
  /\ seq' = seq + 1
  /\ ordinary' = ordinary \cup {id}
  /\ inputExecution' = [inputExecution EXCEPT ![id] = 0]
  /\ admission' = [admission EXCEPT ![id] = seq + 1]
  /\ actualAdmission' = [actualAdmission EXCEPT ![id] = seq + 1]
  /\ MarkOwnerDirty
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, inputSeen, unseenThrough, incarnation,
                 stopSeen, foreignPreserved, instanceSound>>

CloseNotice(id) ==
  /\ id \in ordinary
  /\ seq < MaxSeq
  /\ seq' = seq + 1
  /\ ordinary' = ordinary \ {id}
  /\ foreignPreserved' = TRUE
  /\ MarkOwnerDirty
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, instanceSound>>

MissPositions(id, reuse, width) ==
  /\ ~ConformOnly
  /\ phase = "WakePending"
  /\ id \in pending
  /\ (~reuse \/ width = 2)
  /\ seq + width <= MaxSeq
  /\ LET nextSeq == seq + width
     IN /\ seq' = nextSeq
        /\ unseenThrough' = nextSeq
        /\ actualAdmission' = IF reuse THEN [actualAdmission EXCEPT ![id] = nextSeq] ELSE actualAdmission
        /\ MarkOwnerDirty
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError,
                       pendingShell, pendingWake, traceTag, exitObserved, cutBroken, activation, execution,
                       executionSeen, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen,
                       inputExecution, admission, incarnation, stopSeen, foreignPreserved, instanceSound>>

SeePosition ==
  /\ ~ConformOnly
  /\ phase = "WakePending"
  /\ seq < MaxSeq
  /\ seq' = seq + 1
  /\ MarkOwnerDirty
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound>>

Recreate(observed) ==
  /\ ~ConformOnly
  /\ generation = 1
  /\ incarnation < MaxIncarnations
  /\ owner.rev = 0
  /\ phase = "WakePending"
  /\ phase' = "Held"
  /\ generation' = 1
  /\ route' = "None"
  /\ compatible' = FALSE
  /\ room' = FALSE
  /\ refused' = FALSE
  /\ sawNotice' = FALSE
  /\ deniedThenStarted' = FALSE
  /\ incompatibleStarted' = FALSE
  /\ endState' = "NoEnd"
  /\ handBack' = FALSE
  /\ closedRound' = FALSE
  /\ delivered' = 0
  /\ seen' = 1
  /\ seq' = 0
  /\ stepError' = FALSE
  /\ pendingShell' = FALSE
  /\ pendingWake' = FALSE
  /\ traceTag' = Tag(IF observed THEN "created" ELSE "changed-marker")
  /\ exitObserved' = FALSE
  /\ cutBroken' = FALSE
  /\ execution' = 0
  /\ executionSeen' = 0
  /\ oldExecutionSeen' = 0
  /\ shellSeen' = 0
  /\ exitSeen' = 0
  /\ pending' = {}
  /\ ordinary' = {}
  /\ inputSeen' = ZeroInputs
  /\ inputExecution' = ZeroPairs
  /\ admission' = ZeroPairs
  /\ actualAdmission' = ZeroPairs
  /\ unseenThrough' = 0
  /\ incarnation' = 2
  /\ stopSeen' = 0
  /\ foreignPreserved' = TRUE
  /\ instanceSound' = TRUE
  /\ MarkOwnerDirty
  /\ UNCHANGED activation

CancelForeign ==
  /\ ~ConformOnly
  /\ seq < MaxSeq
  /\ inputSeen[3] # activation
  /\ LET nextInSeen == [inputSeen EXCEPT ![3] = activation]
         nextBasis == BasisFor(EvaluatedAt(phase, stopSeen, executionSeen, shellSeen, exitSeen, pending, nextInSeen), activation)
     IN /\ seq' = seq + 1
        /\ inputSeen' = nextInSeen
        /\ foreignPreserved' = (nextBasis = CurrentBasis)
        /\ MarkOwnerDirty
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError,
                       pendingShell, pendingWake, traceTag, exitObserved, cutBroken, activation, execution,
                       executionSeen, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary,
                       inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                       instanceSound>>

ObserveOlderExecution ==
  /\ execution >= 2
  /\ oldExecutionSeen # activation
  /\ oldExecutionSeen' = activation
  /\ foreignPreserved' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, stepError,
                 pendingShell, pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, instanceSound, tVars>>

WakeResumed ==
  /\ phase = "WakePending"
  /\ ~refused
  /\ seq < MaxSeq
  /\ phase' = "Active"
  /\ stepError' = FALSE
  /\ endState' = "NoEnd"
  /\ seq' = seq + 1
  /\ traceTag' = Tag("resumed")
  /\ execution' = execution + 1
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 handBack, closedRound, delivered, seen, pendingShell, pendingWake, exitObserved, cutBroken,
                 activation, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen,
                 inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                 foreignPreserved, instanceSound>>

WakeDelivered(id) ==
  /\ phase = "Active"
  /\ pendingWake
  /\ id \in pending
  /\ seq < MaxSeq
  /\ LET rest == pending \ {id}
     IN /\ pending' = rest
        /\ pendingWake' = (rest # {})
        /\ inputSeen' = [inputSeen EXCEPT ![id] = activation]
        /\ seq' = seq + 1
        /\ traceTag' = Tag("delivered")
        /\ MarkOwnerDirty
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError,
                       pendingShell, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen,
                       shellSeen, exitSeen, ordinary, inputExecution, admission, actualAdmission, unseenThrough,
                       incarnation, stopSeen, foreignPreserved, instanceSound>>

SucceededSegment ==
  /\ phase = "Active"
  /\ ~pendingShell
  /\ ~pendingWake
  /\ seq < MaxSeq
  /\ phase' = "Settled"
  /\ endState' = "Ok"
  /\ seq' = seq + 1
  /\ traceTag' = Tag("succeeded")
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 handBack, closedRound, delivered, seen, stepError, pendingShell, pendingWake, exitObserved,
                 cutBroken, activation, execution, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary,
                 inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                 foreignPreserved, instanceSound>>

StopTimesOut ==
  /\ phase \in {"Active", "ShellWork", "WakePending", "ResultUndetermined", "Recovering"}
  /\ pendingShell' = FALSE
  /\ pendingWake' = FALSE
  /\ pending' = {}
  /\ phase' = "Unknown"
  /\ traceTag' = Tag("timeout")
  /\ exitObserved' = FALSE
  /\ stopSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, cutBroken, activation, execution,
                 executionSeen, oldExecutionSeen, shellSeen, exitSeen, ordinary, inputSeen, inputExecution,
                 admission, actualAdmission, unseenThrough, incarnation, foreignPreserved, instanceSound>>

Settle(e) ==
  /\ phase \in {"Active", "Recovering", "Unknown"}
  /\ ~pendingShell
  /\ ~pendingWake
  /\ seq < MaxSeq
  /\ phase' = "Settled"
  /\ endState' = e
  /\ seq' = seq + 1
  /\ traceTag' = Tag("settled")
  /\ executionSeen' = activation
  /\ MarkOwnerDirty
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 handBack, closedRound, delivered, seen, stepError, pendingShell, pendingWake, exitObserved,
                 cutBroken, activation, execution, oldExecutionSeen, shellSeen, exitSeen, pending, ordinary,
                 inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                 foreignPreserved, instanceSound>>

HandBack ==
  /\ phase = "Settled"
  /\ endState = "Ok"
  /\ ~refused
  /\ ~handBack
  /\ handBack' = TRUE
  /\ closedRound' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, delivered, seen, seq, stepError, pendingShell, pendingWake,
                 traceTag, exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen,
                 exitSeen, pending, ordinary, inputSeen, inputExecution, admission, actualAdmission,
                 unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

Deliver ==
  /\ phase = "Settled"
  /\ delivered = 0
  /\ delivered' = 1
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, seen, seq, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

NextGeneration ==
  /\ ~ConformOnly
  /\ incarnation = 1
  /\ owner.rev = 0
  /\ phase = "Settled"
  /\ generation < MaxGenerations
  /\ ~refused
  /\ generation' = 2
  /\ route' = "None"
  /\ phase' = "Held"
  /\ endState' = "NoEnd"
  /\ handBack' = FALSE
  /\ closedRound' = FALSE
  /\ delivered' = 0
  /\ sawNotice' = FALSE
  /\ stepError' = FALSE
  /\ inputSeen' = ZeroInputs
  /\ MarkOwnerDirty
  /\ UNCHANGED <<compatible, room, refused, deniedThenStarted, incompatibleStarted, seen, seq, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound>>

ReadLatest ==
  /\ seen # generation
  /\ seen' = generation
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seq, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

ObserverRestart ==
  /\ LET mismatch == (VisibleRow(phase, endState, FALSE) # RestoredRow(FALSE))
                  \/ (VisibleRow(phase, endState, TRUE) # RestoredRow(TRUE))
     IN /\ cutBroken # (cutBroken \/ mismatch)
        /\ cutBroken' = (cutBroken \/ mismatch)
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, stepError,
                       pendingShell, pendingWake, traceTag, exitObserved, activation, execution, executionSeen,
                       oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                       actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

RefreshOwner ==
  /\ owner.rev < MaxRev
  /\ ownerDirty
  /\ owner' = CurrentOwner(owner.rev + 1)
  /\ ownerDirty' = FALSE
  /\ UNCHANGED <<sVars, rowObs, toolObs, reloadPreserved>>

KernelReload ==
  /\ activation < MaxActivation
  /\ owner.rev < MaxRev
  /\ LET nextAct == activation + 1
         before == AnswerAt(owner.rev, seq, phase, endState, stopSeen, executionSeen, shellSeen, exitSeen, pending, inputSeen, activation)
         nextAns == AnswerAt(owner.rev + 1, seq, phase, endState, stopSeen, executionSeen, shellSeen, exitSeen, pending, inputSeen, nextAct)
     IN /\ activation' = nextAct
        /\ owner' = OwnerSlice(nextAns)
        /\ ownerDirty' = FALSE
        /\ reloadPreserved' = (nextAns.phase = before.phase /\ nextAns.end = before.end /\ nextAns.seq = before.seq)
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, stepError,
                       pendingShell, pendingWake, traceTag, exitObserved, cutBroken, execution, executionSeen,
                       oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution,
                       admission, actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved,
                       instanceSound, rowObs, toolObs>>

Observers ==
  /\ UNCHANGED <<sVars, owner, ownerDirty, reloadPreserved>>
  /\ \/ /\ ~ownerDirty
        /\ ~rowObs.requested
        /\ rowObs.inflight # owner \/ rowObs.last # owner
        /\ rowObs' = TakeRead(rowObs, owner)
        /\ UNCHANGED toolObs
     \/ /\ EnableSecondObserver
        /\ ~ownerDirty
        /\ ~toolObs.requested
        /\ toolObs.inflight # owner \/ toolObs.last # owner
        /\ toolObs' = TakeRead(toolObs, owner)
        /\ UNCHANGED rowObs
     \/ /\ rowObs.requested
        /\ rowObs' = AcceptObs(rowObs)
        /\ UNCHANGED toolObs
     \/ /\ EnableSecondObserver
        /\ toolObs.requested
        /\ toolObs' = AcceptObs(toolObs)
        /\ UNCHANGED rowObs
     \/ /\ rowObs.floor < owner.rev
        /\ rowObs' = Invalidate(rowObs, owner.rev)
        /\ UNCHANGED toolObs
     \/ /\ EnableSecondObserver
        /\ toolObs.floor < owner.rev
        /\ toolObs' = Invalidate(toolObs, owner.rev)
        /\ UNCHANGED rowObs

\* Mutants (enabled when CheckGuards = FALSE; at most one fault injection per behaviour).
NoFaultInjected ==
  /\ ~incompatibleStarted
  /\ ~deniedThenStarted
  /\ ~cutBroken
  /\ foreignPreserved
  /\ rowObs.inHistory
  /\ (~closedRound \/ handBack)
  /\ seen >= generation - 1
MutantStaleReplyWins ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ rowObs.requested
  /\ rowObs.inflight.rev < rowObs.floor
  /\ rowObs' = [rowObs EXCEPT !.checking = FALSE, !.last = rowObs.inflight, !.requested = FALSE]
  /\ UNCHANGED <<sVars, owner, ownerDirty, toolObs, reloadPreserved>>

MutantMixesRevisions ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ rowObs.last.obsPhase = "ShellWork"
  /\ phase = "ResultUndetermined"
  /\ rowObs' = [rowObs EXCEPT !.checking = FALSE, !.inHistory = FALSE,
                !.last = [rowObs.last EXCEPT !.obsPhase = "Settled", !.terminalFact = FALSE]]
  /\ UNCHANGED <<sVars, owner, ownerDirty, toolObs, reloadPreserved>>

MutantLaundersProvenance ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ phase \in {"Settled", "WakePending"}
  /\ CurrentBasis = "AsOf"
  /\ LET nextInSeen == [i \in AllInputs |-> activation]
         nextBasis == BasisFor(EvaluatedAt(phase, stopSeen, activation, shellSeen, exitSeen, pending, nextInSeen), activation)
     IN /\ seq' = seq
        /\ executionSeen' = activation
        /\ inputSeen' = nextInSeen
        /\ foreignPreserved' = (nextBasis = CurrentBasis)
        /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                       incompatibleStarted, endState, handBack, closedRound, delivered, seen, stepError,
                       pendingShell, pendingWake, traceTag, exitObserved, cutBroken, activation, execution,
                       oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputExecution, admission,
                       actualAdmission, unseenThrough, incarnation, stopSeen, instanceSound, tVars>>

MutantIgnoresAdmissionGeneration ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ phase = "WakePending"
  /\ admission[1] # actualAdmission[1]
  /\ phase' = "Settled"
  /\ pending' = {}
  /\ pendingWake' = FALSE
  /\ executionSeen' = activation
  /\ instanceSound' = FALSE
  /\ UNCHANGED <<generation, route, compatible, room, refused, sawNotice, deniedThenStarted, incompatibleStarted,
                 endState, handBack, closedRound, delivered, seen, seq, stepError, pendingShell, traceTag,
                 exitObserved, cutBroken, activation, execution, oldExecutionSeen, shellSeen, exitSeen, ordinary,
                 inputSeen, inputExecution, admission, actualAdmission, unseenThrough, incarnation, stopSeen,
                 foreignPreserved, tVars>>

MutantLosesExitOnRestart ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ phase = "ResultUndetermined"
  /\ ~cutBroken
  /\ cutBroken' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seen, seq, stepError,
                 pendingShell, pendingWake, traceTag, exitObserved, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

MutantNoticeCloses ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ sawNotice
  /\ phase = "Active"
  /\ ~closedRound
  /\ closedRound' = TRUE
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, delivered, seen, seq, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

MutantRetryDenied ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ phase \in {"Held", "Recovering"}
  /\ refused
  /\ ~deniedThenStarted
  /\ phase' = "Active"
  /\ route' = "Secondary"
  /\ deniedThenStarted' = TRUE
  /\ UNCHANGED <<generation, compatible, room, refused, sawNotice, incompatibleStarted, endState, handBack,
                 closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake, traceTag,
                 exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen, exitSeen,
                 pending, ordinary, inputSeen, inputExecution, admission, actualAdmission, unseenThrough,
                 incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

MutantAdmitIncompatible ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ phase = "Held"
  /\ ~room
  /\ ~compatible
  /\ ~incompatibleStarted
  /\ phase' = "Active"
  /\ route' = "Secondary"
  /\ incompatibleStarted' = TRUE
  /\ UNCHANGED <<generation, compatible, room, refused, sawNotice, deniedThenStarted, endState, handBack,
                 closedRound, delivered, seen, seq, stepError, pendingShell, pendingWake, traceTag,
                 exitObserved, cutBroken, activation, execution, executionSeen, oldExecutionSeen, shellSeen, exitSeen,
                 pending, ordinary, inputSeen, inputExecution, admission, actualAdmission, unseenThrough,
                 incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

MutantStaleWins ==
  /\ ~CheckGuards
  /\ NoFaultInjected
  /\ generation = 2
  /\ seen = 2
  /\ seen' = 0
  /\ UNCHANGED <<phase, generation, route, compatible, room, refused, sawNotice, deniedThenStarted,
                 incompatibleStarted, endState, handBack, closedRound, delivered, seq, stepError, pendingShell,
                 pendingWake, traceTag, exitObserved, cutBroken, activation, execution, executionSeen,
                 oldExecutionSeen, shellSeen, exitSeen, pending, ordinary, inputSeen, inputExecution, admission,
                 actualAdmission, unseenThrough, incarnation, stopSeen, foreignPreserved, instanceSound, tVars>>

Next ==
  \/ \E v \in BOOLEAN : ReadCatalog(v) \/ ReadPace(v) \/ Recreate(v)
  \/ Admit
  \/ Notice
  \/ StopAuthorization
  \/ Shutdown
  \/ Resume
  \/ ShellPending
  \/ Diagnostic
  \/ FailedSegment
  \/ ShellExited
  \/ \E id \in InboxIds :
       \/ WakeEnqueued(id)
       \/ WakeCancelled(id)
       \/ ReuseForNotice(id)
       \/ CloseNotice(id)
       \/ WakeDelivered(id)
       \/ \E reuse \in BOOLEAN, width \in {1, 2} : MissPositions(id, reuse, width)
  \/ SeePosition
  \/ CancelForeign
  \/ ObserveOlderExecution
  \/ WakeResumed
  \/ SucceededSegment
  \/ StopTimesOut
  \/ \E e \in {"Ok", "Failed", "Cancelled"} : Settle(e)
  \/ HandBack
  \/ Deliver
  \/ NextGeneration
  \/ ReadLatest
  \/ ObserverRestart
  \/ RefreshOwner
  \/ KernelReload
  \/ Observers

  \/ MutantStaleReplyWins
  \/ MutantMixesRevisions
  \/ MutantLosesExitOnRestart
  \/ MutantAdmitIncompatible


Spec == Init /\ [][Next]_vars

\* All 21 invariants of the subagent child-lifecycle specification:
ValidRowObserver == ValidObserver(rowObs)
ValidToolObserver == ValidObserver(toolObs)
OwnerBasisMatchesActivation == owner.basisMatches
ReloadPreserved == reloadPreserved
ForeignPreserved == foreignPreserved
InstanceSound == instanceSound
PendingWakeMatchesSet == (pendingWake <=> (pending # {}))
ClosedRoundSettledOk == (~closedRound \/ (phase = "Settled" /\ endState = "Ok" /\ handBack /\ ~refused))
DeliveredAtMostOnce == delivered <= 1
DeliveredOnlySettled == (delivered = 0 \/ phase = "Settled")
NeverStartAfterDenial == ~deniedThenStarted
NeverStartIncompatible == ~incompatibleStarted
SeenWithinOneGeneration == seen >= generation - 1
SettledHasEndAndNoPending == (phase # "Settled" \/ (endState # "NoEnd" /\ ~pendingShell /\ ~pendingWake))
ShellWorkShape == (phase # "ShellWork" \/ (endState = "Failed" /\ pendingShell))
ResultUndeterminedShape == (phase # "ResultUndetermined" \/ (endState = "Failed" /\ ~pendingShell /\ ~pendingWake))
WakePendingShape == (phase # "WakePending" \/ (endState = "Failed" /\ pendingWake /\ ~pendingShell))
DiagnosticOnlyActive == (traceTag # "diagnostic" \/ phase = "Active")
RestoredRowMatchesVisible == RestoredRow(FALSE) = VisibleRow(phase, endState, FALSE)
RestoredLingeredRowMatchesVisible == RestoredRow(TRUE) = VisibleRow(phase, endState, TRUE)
RestartCutPreservesRows == ~cutBroken

Safe ==
  /\ ValidRowObserver
  /\ ValidToolObserver
  /\ OwnerBasisMatchesActivation
  /\ ReloadPreserved
  /\ ForeignPreserved
  /\ InstanceSound
  /\ PendingWakeMatchesSet
  /\ ClosedRoundSettledOk
  /\ DeliveredAtMostOnce
  /\ DeliveredOnlySettled
  /\ NeverStartAfterDenial
  /\ NeverStartIncompatible
  /\ SeenWithinOneGeneration
  /\ SettledHasEndAndNoPending
  /\ ShellWorkShape
  /\ ResultUndeterminedShape
  /\ WakePendingShape
  /\ DiagnosticOnlyActive
  /\ RestoredRowMatchesVisible
  /\ RestoredLingeredRowMatchesVisible
  /\ RestartCutPreservesRows
================================================================================
