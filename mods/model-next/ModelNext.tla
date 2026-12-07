------------------------------- MODULE ModelNext -------------------------------
(*
 * Queued model switch for one session (mods/model-next/model.ts, pending.ts,
 * cmd/model-next/server.ts).
 *
 * The owner queues or cancels a switch, or switches directly, at any moment;
 * the session makes requests, its cache expires while it sits idle, it compacts
 * (ok or failed), and the server restarts.
 *
 * Hooked = TRUE is the landed design: the switch is applied inside a hook the
 * host awaits, in the same atomic step as compaction's end
 * (experimental.compaction.ended) or the start of the turn following an expired
 * cache (experimental.wake). With Hooked = FALSE (the evented design), the
 * switch runs on the event stream after compaction ends (Late) or from an
 * expiry timer (Decide, then Land), allowing a request in between.
 *
 * Check: bun scripts/spec.ts mods/model-next/ModelNext.tla
 *
 * @reads mods/model-next/model.ts mods/model-next/pending.ts mods/model-next/opencode/sessions.ts cmd/model-next/server.ts
 *)
EXTENDS FiniteSets

CONSTANTS
  Models,
  Hooked

VARIABLES
  model,
  pending,
  long,
  cached,
  free,
  owed,
  decided,
  byMod,
  costly,
  overtaken

vars == <<model, pending, long, cached, free, owed, decided, byMod, costly, overtaken>>

OptionalModels == Models \cup {""}

TypeOK ==
  /\ model \in Models
  /\ pending \in OptionalModels
  /\ long \in BOOLEAN
  /\ cached \in OptionalModels
  /\ free \in BOOLEAN
  /\ owed \in BOOLEAN
  /\ decided \in OptionalModels
  /\ byMod \in BOOLEAN
  /\ costly \in BOOLEAN
  /\ overtaken \in BOOLEAN

Init ==
  /\ model = "A"
  /\ pending = ""
  /\ long = FALSE
  /\ cached = ""
  /\ free = FALSE
  /\ owed = FALSE
  /\ decided = ""
  /\ byMod = FALSE
  /\ costly = FALSE
  /\ overtaken = FALSE

\* The owner queues a switch to a model other than the session's current model.
Queue(m) ==
  /\ m # model
  /\ pending' = m
  /\ UNCHANGED <<model, long, cached, free, owed, decided, byMod, costly, overtaken>>

Cancel ==
  /\ pending # ""
  /\ pending' = ""
  /\ owed' = FALSE
  /\ UNCHANGED <<model, long, cached, free, decided, byMod, costly, overtaken>>

\* Anyone selects a model directly: any queued switch is dropped with it.
Direct(m) ==
  /\ m # model
  /\ model' = m
  /\ pending' = ""
  /\ owed' = FALSE
  /\ byMod' = FALSE
  /\ UNCHANGED <<long, cached, free, decided, costly, overtaken>>

\* The idle session's cache runs out.
Expire ==
  /\ cached # ""
  /\ cached' = ""
  /\ free' = TRUE
  /\ UNCHANGED <<model, pending, long, owed, decided, byMod, costly, overtaken>>

\* The model the turn's request goes to: the queued one when the wake hook finds the cache expired, else the session's.
Woken ==
  IF pending = "" THEN model
  ELSE IF Hooked /\ free /\ long THEN pending
  ELSE model

\* A turn starts and its request goes out. The conversation grows long.
Request ==
  LET target == Woken
      writes == long /\ cached # target
  IN /\ costly' = (costly \/ (writes /\ ~free /\ (byMod \/ target # model)))
     /\ overtaken' = (overtaken \/ owed)
     /\ model' = target
     /\ pending' = IF target # model THEN "" ELSE pending
     /\ cached' = target
     /\ long' = TRUE
     /\ free' = FALSE
     /\ byMod' = FALSE
     /\ UNCHANGED <<owed, decided>>

\* A compaction completes: the outgoing model wrote the summary, the context is short.
Compacted ==
  /\ long
  /\ long' = FALSE
  /\ cached' = ""
  /\ free' = FALSE
  /\ IF pending = "" THEN
       /\ owed' = FALSE
       /\ UNCHANGED <<model, pending, byMod>>
     ELSE IF Hooked THEN
       /\ model' = pending
       /\ pending' = ""
       /\ owed' = FALSE
       /\ byMod' = TRUE
     ELSE
       /\ owed' = TRUE
       /\ UNCHANGED <<model, pending, byMod>>
  /\ UNCHANGED <<decided, costly, overtaken>>

\* The evented design's apply, some time after compaction ended.
Late ==
  /\ ~Hooked
  /\ owed
  /\ IF pending = "" THEN
       UNCHANGED <<model, pending, byMod>>
     ELSE
       /\ model' = pending
       /\ pending' = ""
       /\ byMod' = TRUE
  /\ owed' = FALSE
  /\ UNCHANGED <<long, cached, free, decided, costly, overtaken>>

\* The evented design's expiry timer fires and reads the session: expired, a switch queued.
Decide ==
  /\ ~Hooked
  /\ free
  /\ long
  /\ decided = ""
  /\ pending # ""
  /\ decided' = pending
  /\ UNCHANGED <<model, pending, long, cached, free, owed, byMod, costly, overtaken>>

\* The switch the timer decided on lands.
Land ==
  /\ decided # ""
  /\ decided # model
  /\ model' = decided
  /\ pending' = ""
  /\ byMod' = TRUE
  /\ decided' = ""
  /\ UNCHANGED <<long, cached, free, owed, costly, overtaken>>

\* A compaction fails or is interrupted: nothing changes, the switch stays queued.
Failed ==
  /\ long
  /\ UNCHANGED vars

\* The server restarts: what is not in the session's record is lost.
Restart ==
  /\ owed' = FALSE
  /\ decided' = ""
  /\ UNCHANGED <<model, pending, long, cached, free, byMod, costly, overtaken>>

Next ==
  \/ \E m \in Models : Queue(m) \/ Direct(m)
  \/ Cancel
  \/ Expire
  \/ Request
  \/ Compacted
  \/ Late
  \/ Decide
  \/ Land
  \/ Failed
  \/ Restart

Spec == Init /\ [][Next]_vars

\* The mod's switch never makes a request write a long context that request would not have written anyway.
Cheap == ~costly

\* No request goes out between a completed compaction and the switch it owed.
Prompt == ~overtaken

Safe == Cheap /\ Prompt

\* A queued switch is never for the session's own model.
Distinct == pending = "" \/ pending # model
================================================================================
