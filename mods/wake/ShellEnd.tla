------------------------------ MODULE ShellEnd ------------------------------
(*
 * A background shell's end, told to its session exactly once, whatever the order of the shell's end, the turn's last
 * request, the turn's end and a server restart.
 *
 * Who tells an end:
 *   - the host's notice (the fork's tool/plugin/shell.ts `notify`): an inbox item of its own, admitted once the shell
 *     ended, unless a call took the end on itself;
 *   - the call that took it (a `wait` that saw it, a `kill`: the fork's `answered` claim), when a later request of the
 *     turn reads the call's answer;
 *   - the wakes' letter: at the turn's end (`experimental.idle`, which runs before the session goes idle, and whose
 *     admitted input the same execution reads), for an end a call took and no request read.
 *
 * The measured loss (2026-12-21, a cell's second look then `.wait()`): the look ended the turn (`turnEnds: true`), the
 * wait in the same cell took the shell's end 2 to 3 s before the turn ended, and no request ever read the answer.
 *
 * Steps:
 *   TurnStart            a prompt, or a waiting inbox item, starts a turn;
 *   Request              the turn's next request: it reads every committed answer and a delivered item;
 *   Take / GiveBack      a call waits on the running shell (its claim), or its wait ends with the shell still running;
 *   LookEnds             a call of the same step met a second look: no request follows this step;
 *   ShellEnds            the shell ends; under a claim its end is the call's answer;
 *   Reattach             a call waits on a shell that already ended: the host's notice is still the one that tells it;
 *   HostNotice           the host admits its notice for an end no call took;
 *   Hook                 the turn's end: the wakes' check, then either the letter is read on, or the session goes idle;
 *   Crash / Start        the server goes at any step and starts again: a busy session's turn is resumed with a request,
 *                        and an end no call took is told by the host's notice (its restart-wake.ts).
 *
 * Mutant modes, one per rule:
 *   "none"         - the design
 *   "noCheck"      - no check at the turn's end: the measured loss                    -> NotStranded
 *   "sendAfter"    - the letter is sent once the session is idle, from memory         -> NotStranded (a crash between)
 *   "beside"       - the letter goes beside the host's own waiting notice             -> ToldOnce
 *   "tellRead"     - the letter tells an end an earlier request of the turn read      -> ToldOnce
 *   "startDrops"   - a start does not resume the turn the crash cut                   -> NotStranded
 *
 * Check: bun scripts/spec.ts mods/wake/ShellEnd.tla
 *
 * @reads mods/wake/ends.ts mods/wake/opencode/ends.ts cmd/wake/server.ts
 *)
EXTENDS Integers

CONSTANT Mutant

VARIABLES shell, claim, answer, notice, letter, told, turn, ends, up, prompts, crashes

vars == <<shell, claim, answer, notice, letter, told, turn, ends, up, prompts, crashes>>

\* shell: running or ended; claim: a call of this step waits on it.
\* answer: no call holds the end / one does and no request read it / a request read it / a call shows an end that is the host's to tell.
\* notice, letter: the host's inbox item and the wakes': none, waiting, read.
\* turn: idle / step (a request is out or its calls run) / over (the last step is recorded, the session not idle yet)
\*       / owed (idle with the sendAfter mutant's letter still to send).

TypeOK ==
  /\ shell \in {"running", "ended"}
  /\ claim \in BOOLEAN
  /\ answer \in {"none", "taken", "read", "shown"}
  /\ notice \in {"none", "waiting", "read"}
  /\ letter \in {"none", "waiting", "read"}
  /\ told \in 0..3
  /\ turn \in {"idle", "step", "over", "owed"}
  /\ ends \in BOOLEAN /\ up \in BOOLEAN
  /\ prompts \in 0..2 /\ crashes \in 0..2

Init ==
  /\ shell = "running" /\ claim = FALSE /\ answer = "none"
  /\ notice = "none" /\ letter = "none" /\ told = 0
  /\ turn = "step" /\ ends = FALSE /\ up = TRUE /\ prompts = 0 /\ crashes = 0

Waiting == notice = "waiting" \/ letter = "waiting"
Bit(b) == IF b THEN 1 ELSE 0

\* A request reads the calls' answers and takes what waits. A letter read beside the answer it speaks of is one telling.
Reads ==
  /\ told' = told + Bit(answer = "taken" \/ letter = "waiting") + Bit(notice = "waiting")
  /\ answer' = IF answer = "taken" THEN "read" ELSE answer
  /\ notice' = IF notice = "waiting" THEN "read" ELSE notice
  /\ letter' = IF letter = "waiting" THEN "read" ELSE letter

TurnStart ==
  /\ up /\ turn \in {"idle", "owed"}
  /\ \/ Waiting /\ UNCHANGED prompts
     \/ ~Waiting /\ prompts < 2 /\ prompts' = prompts + 1
  /\ Reads /\ turn' = "step" /\ ends' = FALSE
  /\ UNCHANGED <<shell, claim, up, crashes>>

\* A step whose calls are answered goes on with a request, unless one of them ended the turn.
Request ==
  /\ up /\ turn = "step" /\ ~claim /\ ~ends
  /\ answer = "taken" \/ Waiting
  /\ Reads
  /\ UNCHANGED <<shell, claim, turn, ends, up, prompts, crashes>>

Take ==
  /\ up /\ turn = "step" /\ shell = "running" /\ ~claim
  /\ claim' = TRUE
  /\ UNCHANGED <<shell, answer, notice, letter, told, turn, ends, up, prompts, crashes>>

GiveBack ==
  /\ up /\ claim /\ shell = "running"
  /\ claim' = FALSE
  /\ UNCHANGED <<shell, answer, notice, letter, told, turn, ends, up, prompts, crashes>>

LookEnds ==
  /\ up /\ turn = "step" /\ ~ends
  /\ ends' = TRUE
  /\ UNCHANGED <<shell, claim, answer, notice, letter, told, turn, up, prompts, crashes>>

ShellEnds ==
  /\ shell = "running"
  /\ shell' = "ended" /\ claim' = FALSE
  /\ answer' = IF claim THEN "taken" ELSE answer
  /\ UNCHANGED <<notice, letter, told, turn, ends, up, prompts, crashes>>

Reattach ==
  /\ up /\ turn = "step" /\ shell = "ended" /\ answer = "none"
  /\ answer' = "shown"
  /\ UNCHANGED <<shell, claim, notice, letter, told, turn, ends, up, prompts, crashes>>

HostNotice ==
  /\ up /\ shell = "ended" /\ answer \in {"none", "shown"} /\ notice = "none"
  /\ notice' = "waiting"
  /\ UNCHANGED <<shell, claim, answer, letter, told, turn, ends, up, prompts, crashes>>

\* The last step is recorded: no call of it runs, and either it ended the turn or it answered in text.
StepOver ==
  /\ up /\ turn = "step" /\ ~claim
  /\ ends \/ (answer # "taken" /\ letter # "waiting")
  /\ turn' = "over"
  /\ UNCHANGED <<shell, claim, answer, notice, letter, told, ends, up, prompts, crashes>>

\* What the wakes' check calls an untold end.
Untold ==
  \/ answer = "taken"
  \/ Mutant = "beside" /\ answer = "shown" /\ notice # "read"
  \/ Mutant = "tellRead" /\ answer = "read"
Letters == Untold /\ letter = "none" /\ Mutant # "noCheck"

Hook ==
  /\ up /\ turn = "over"
  /\ IF Letters /\ Mutant # "sendAfter"
     THEN \* Admitted before the session goes idle: the same execution's next request reads it, and the call's answer with it.
          letter' = "waiting" /\ turn' = "step" /\ ends' = FALSE
     ELSE turn' = (IF Letters THEN "owed" ELSE "idle") /\ UNCHANGED <<letter, ends>>
  /\ UNCHANGED <<shell, claim, answer, notice, told, up, prompts, crashes>>

SendLate ==
  /\ up /\ turn = "owed"
  /\ letter' = "waiting" /\ answer' = "read" /\ turn' = "idle"
  /\ UNCHANGED <<shell, claim, notice, told, ends, up, prompts, crashes>>

Crash ==
  /\ up /\ crashes < 2
  /\ up' = FALSE /\ crashes' = crashes + 1 /\ claim' = FALSE
  /\ UNCHANGED <<shell, answer, notice, letter, told, turn, ends, prompts>>

\* The host resumes a turn the crash cut, with a request that reads its calls' answers; what waits in the inbox is taken by it.
Start ==
  /\ ~up /\ up' = TRUE
  /\ IF turn \in {"step", "over"} /\ Mutant # "startDrops"
     THEN Reads /\ turn' = "step" /\ ends' = FALSE
     ELSE turn' = "idle" /\ UNCHANGED <<answer, notice, letter, told, ends>>
  /\ UNCHANGED <<shell, claim, prompts, crashes>>

Next ==
  \/ TurnStart \/ Request \/ Take \/ GiveBack \/ LookEnds \/ ShellEnds \/ Reattach \/ HostNotice
  \/ StepOver \/ Hook \/ SendLate \/ Crash \/ Start

Spec == Init /\ [][Next]_vars

\* An idle session never holds an end that only an unread answer tells: it is told, or a notice of it waits or is due.
NotStranded == ~(up /\ turn = "idle" /\ shell = "ended" /\ answer = "taken" /\ ~Waiting)
\* One end is told once at most.
ToldOnce == told <= 1
=============================================================================
