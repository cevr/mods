--------------------------------- MODULE Scan ---------------------------------
(*
 * Formal specification of row LV-3 (mods/log-view/SPEC.md, section LV-3): the cache is
 * rebuilt from the session log by scans that start from a stored cursor. Checked
 * exhaustively by everystate via scripts/spec.ts.
 *
 * The log of a session only grows (Append). The cache holds the fold of the records up
 * to a cursor: applied[r] counts how often record r is in the fold (1 is right, 0 is a
 * lost record, 2 a doubled one). A scanner reads the cache and the log after its
 * cursor (Read), then commits in two writes, each a compare-and-set against what it
 * read: the fold result first, the cursor after (a cache kept in one key makes them one
 * write, which is the same order with nothing between). Either scanner may be cut at
 * any point (Crash: a killed server), two scanners run at once, and the cache may be
 * wiped (Wipe: the key-value row is lost) and is then rebuilt by the next scans.
 *
 * 1. No record is lost (T2, T1): when no scan is under way, every record at or before
 *    the cursor is in the fold, whatever was cut and wherever.
 * 2. No record is doubled (T2): a record read again after a cut is folded once, since
 *    the fold is idempotent by the record's id and seq.
 * 3. No lost update (T5): what a scanner was told is committed stays committed: the
 *    cursor never falls behind an acknowledged one, and its records stay in the fold.
 *
 * The mutants: the cursor written before the fold result (CursorFirst = TRUE: a cut
 * between the two leaves the cursor past records the fold never got), a blind write in
 * place of the compare-and-set (CompareAndSet = FALSE: a scanner that read early
 * overwrites what a later one committed), and a fold that is not idempotent
 * (Idempotent = FALSE: the records read again after a cut are folded twice).
 *
 * @reads mods/log-view/lv3-laws.ts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Scanners,
  MaxLen,
  CursorFirst,
  CompareAndSet,
  Idempotent

VARIABLES
  len,
  applied,
  cursor,
  acked,
  wiped,
  pc,
  stale,
  base,
  from,
  seen

vars == <<len, applied, cursor, acked, wiped, pc, stale, base, from, seen>>

Records == 1..MaxLen
None == [r \in Records |-> 0]

TypeOK ==
  /\ len \in 0..MaxLen
  /\ applied \in [Records -> 0..2]
  /\ cursor \in 0..MaxLen
  /\ acked \in 0..MaxLen
  /\ wiped \in BOOLEAN
  /\ pc \in [Scanners -> {"idle", "read", "half"}]
  /\ stale \in [Scanners -> BOOLEAN]
  /\ base \in [Scanners -> [Records -> 0..2]]
  /\ from \in [Scanners -> 0..MaxLen]
  /\ seen \in [Scanners -> 0..MaxLen]

Init ==
  /\ len = 0
  /\ applied = None
  /\ cursor = 0
  /\ acked = 0
  /\ wiped = FALSE
  /\ pc = [s \in Scanners |-> "idle"]
  /\ stale = [s \in Scanners |-> FALSE]
  /\ base = [s \in Scanners |-> None]
  /\ from = [s \in Scanners |-> 0]
  /\ seen = [s \in Scanners |-> 0]

\* A tool call writes one more record into the log.
Append ==
  /\ len < MaxLen
  /\ len' = len + 1
  /\ UNCHANGED <<applied, cursor, acked, wiped, pc, stale, base, from, seen>>

\* A scan starts: it reads the cache (the fold and the cursor) and the log after the cursor.
Read(s) ==
  /\ pc[s] = "idle"
  /\ len > cursor
  /\ pc' = [pc EXCEPT ![s] = "read"]
  /\ stale' = [stale EXCEPT ![s] = FALSE]
  /\ base' = [base EXCEPT ![s] = applied]
  /\ from' = [from EXCEPT ![s] = cursor]
  /\ seen' = [seen EXCEPT ![s] = len]
  /\ UNCHANGED <<len, applied, cursor, acked, wiped>>

Once(n) == IF Idempotent THEN 1 ELSE IF n = 0 THEN 1 ELSE 2

\* The fold of what the scanner read: its base with every record after its cursor folded in.
Folded(s) == [r \in Records |-> IF r > from[s] /\ r <= seen[s] THEN Once(base[s][r]) ELSE base[s][r]]

\* A compare-and-set succeeds when nobody wrote the cache since this scanner read it; a blind write always does.
Wins(s) == ~CompareAndSet \/ ~stale[s]
Others(s) == [t \in Scanners |-> IF t = s THEN stale[t] ELSE TRUE]

WriteFold(s) ==
  /\ applied' = Folded(s)
  /\ UNCHANGED cursor

WriteCursor(s) ==
  /\ cursor' = seen[s]
  /\ UNCHANGED applied

\* The first write of a commit: the fold result, or in the mutant the cursor. A lost compare-and-set ends the scan.
First(s) ==
  /\ pc[s] = "read"
  /\ IF Wins(s)
       THEN /\ (IF CursorFirst THEN WriteCursor(s) ELSE WriteFold(s))
            /\ stale' = Others(s)
            /\ pc' = [pc EXCEPT ![s] = "half"]
       ELSE /\ pc' = [pc EXCEPT ![s] = "idle"]
            /\ UNCHANGED <<applied, cursor, stale>>
  /\ UNCHANGED <<len, acked, wiped, base, from, seen>>

\* The second write, and with it the scan's answer: what it read is committed.
Second(s) ==
  /\ pc[s] = "half"
  /\ IF Wins(s)
       THEN /\ (IF CursorFirst THEN WriteFold(s) ELSE WriteCursor(s))
            /\ stale' = Others(s)
            /\ acked' = IF seen[s] > acked THEN seen[s] ELSE acked
       ELSE UNCHANGED <<applied, cursor, stale, acked>>
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<len, wiped, base, from, seen>>

\* The server is killed under a scan: whatever it wrote stands, the rest is never written.
Crash(s) ==
  /\ pc[s] # "idle"
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<len, applied, cursor, acked, wiped, stale, base, from, seen>>

\* The cache is lost, once: nothing is folded and no cursor is kept; every scan under way has lost its compare-and-set.
Wipe ==
  /\ ~wiped
  /\ wiped' = TRUE
  /\ applied' = None
  /\ cursor' = 0
  /\ acked' = 0
  /\ stale' = [s \in Scanners |-> TRUE]
  /\ UNCHANGED <<len, pc, base, from, seen>>

Next ==
  \/ Append
  \/ Wipe
  \/ \E s \in Scanners : Read(s) \/ First(s) \/ Second(s) \/ Crash(s)

Spec == Init /\ [][Next]_vars

AtRest == \A s \in Scanners : pc[s] = "idle"

\* T2, T1: with no scan under way, every record at or before the cursor is in the fold: a cut loses none.
NoLostRecord == AtRest => \A r \in Records : r <= cursor => applied[r] >= 1

\* T2: no record is folded twice, however often it is read again.
NoDoubledRecord == \A r \in Records : applied[r] <= 1

\* T5: an acknowledged commit is never undone: the cursor stays at or past it and its records stay folded.
NoLostUpdate == acked <= cursor /\ \A r \in Records : r <= acked => applied[r] >= 1

\* T1: nothing is in the fold that the log does not hold.
OnlyTheLog == \A r \in Records : applied[r] >= 1 => r <= len

=============================================================================
