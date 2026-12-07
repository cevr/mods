----------------------------- MODULE JobDescriptor -----------------------------
(*
 * Scripted kernel capability / descriptor release proof
 * (mods/wake/process/handle-processes.ts, supervise.ts, runner.ts).
 *
 * Fork/exec and process-group changes (setsid) do not close inherited
 * descriptors. Observation of descriptor / cgroup emptiness—not signalling or
 * PID lookup—frees capacity; on Darwin, an escaped holder that closed all FDs
 * remains ambient CPU demand and blocks new-start admission behind close.
 *
 * Check: bun scripts/spec.ts mods/wake/JobDescriptor.tla
 *
 * @reads mods/wake/process/handle-processes.ts mods/wake/process/supervise.ts mods/wake/process/runner.ts
 *)
EXTENDS Integers

CONSTANT CheckGuards

VARIABLES
  linux,
  launcher,
  watchdog,
  group,
  escaped,
  escapedWork,
  released,
  foreignSignals,
  admittedAfterClose

vars == <<linux, launcher, watchdog, group, escaped, escapedWork, released, foreignSignals, admittedAfterClose>>

DescriptorFree == ~(group \/ escaped)
CgroupFree == DescriptorFree /\ ~escapedWork

TypeOK ==
  /\ linux \in BOOLEAN
  /\ launcher \in BOOLEAN
  /\ watchdog \in BOOLEAN
  /\ group \in BOOLEAN
  /\ escaped \in BOOLEAN
  /\ escapedWork \in BOOLEAN
  /\ released \in BOOLEAN
  /\ foreignSignals \in 0..1
  /\ admittedAfterClose \in BOOLEAN

Init ==
  /\ linux \in BOOLEAN
  /\ launcher = TRUE
  /\ watchdog = ~linux
  /\ group = TRUE
  /\ escaped = FALSE
  /\ escapedWork = FALSE
  /\ released = FALSE
  /\ foreignSignals = 0
  /\ admittedAfterClose = FALSE

Duplicate ==
  /\ group
  /\ ~escaped
  /\ escaped' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, escapedWork, released, foreignSignals, admittedAfterClose>>

Setsid ==
  /\ group
  /\ ~escaped
  /\ group' = FALSE
  /\ escaped' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, escapedWork, released, foreignSignals, admittedAfterClose>>

ExecOrReparent ==
  /\ (group \/ escaped)
  /\ UNCHANGED vars

LoseLauncher ==
  /\ launcher
  /\ launcher' = FALSE
  /\ UNCHANGED <<linux, watchdog, group, escaped, escapedWork, released, foreignSignals, admittedAfterClose>>

LoseWatchdog ==
  /\ watchdog
  /\ watchdog' = FALSE
  /\ UNCHANGED <<linux, launcher, group, escaped, escapedWork, released, foreignSignals, admittedAfterClose>>

StopOwnGroup ==
  /\ group
  /\ ~linux
  /\ (launcher \/ watchdog)
  /\ group' = FALSE
  /\ UNCHANGED <<linux, launcher, watchdog, escaped, escapedWork, released, foreignSignals, admittedAfterClose>>

StopCgroup ==
  /\ linux
  /\ (group \/ escaped \/ escapedWork)
  /\ group' = FALSE
  /\ escaped' = FALSE
  /\ escapedWork' = FALSE
  /\ UNCHANGED <<linux, launcher, watchdog, released, foreignSignals, admittedAfterClose>>

CloseAll ==
  /\ escaped
  /\ escaped' = FALSE
  /\ escapedWork' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, released, foreignSignals, admittedAfterClose>>

Exit ==
  \/ /\ group
     /\ group' = FALSE
     /\ UNCHANGED <<linux, launcher, watchdog, escaped, escapedWork, released, foreignSignals, admittedAfterClose>>
  \/ /\ escaped
     /\ escaped' = FALSE
     /\ UNCHANGED <<linux, launcher, watchdog, group, escapedWork, released, foreignSignals, admittedAfterClose>>
  \/ /\ escapedWork
     /\ escapedWork' = FALSE
     /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, released, foreignSignals, admittedAfterClose>>

Release ==
  /\ ~released
  /\ DescriptorFree
  /\ (~linux \/ CgroupFree)
  /\ released' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, escapedWork, foreignSignals, admittedAfterClose>>

StartOther ==
  /\ released
  /\ ~escapedWork
  /\ admittedAfterClose' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, escapedWork, released, foreignSignals>>

\* Mutants (enabled when CheckGuards = FALSE).
MutantPgidProof ==
  /\ ~CheckGuards
  /\ ~group
  /\ escaped
  /\ released' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, escapedWork, foreignSignals, admittedAfterClose>>

MutantStalePid ==
  /\ ~CheckGuards
  /\ escaped
  /\ ~launcher
  /\ foreignSignals' = 1
  /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, escapedWork, released, admittedAfterClose>>

MutantIgnoreAmbient ==
  /\ ~CheckGuards
  /\ escapedWork
  /\ released
  /\ admittedAfterClose' = TRUE
  /\ UNCHANGED <<linux, launcher, watchdog, group, escaped, escapedWork, released, foreignSignals>>

Next ==
  \/ Duplicate
  \/ Setsid
  \/ ExecOrReparent
  \/ LoseLauncher
  \/ LoseWatchdog
  \/ StopOwnGroup
  \/ StopCgroup
  \/ CloseAll
  \/ Exit
  \/ Release
  \/ StartOther
  \/ MutantPgidProof
  \/ MutantStalePid
  \/ MutantIgnoreAmbient

Spec == Init /\ [][Next]_vars

ReleaseRequiresFree == released => (DescriptorFree /\ (~linux \/ CgroupFree))
NoForeignSignals == foreignSignals = 0
NoAdmissionWithEscapedWork == admittedAfterClose => ~escapedWork

Safe == ReleaseRequiresFree /\ NoForeignSignals /\ NoAdmissionWithEscapedWork
================================================================================
