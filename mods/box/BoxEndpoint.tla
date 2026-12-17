------------------------------ MODULE BoxEndpoint ------------------------------
(*
 * A box reaches models through its HOME host's pool: an ordinary provider
 * request to http://127.0.0.1:<port>/v1 in the box, carried by a reverse ssh
 * forward of that box's own connection to a home loopback listener, and
 * answered by the home pool (every account, paced, counted). The box's only
 * credential is a per-box token the home minted at box start.
 *
 * A request names the connection it came in on (via: the box whose forward
 * carried it) and the token it presented (claim): its own, another box's
 * (leaked), one this home never minted ("x"), or none. The home serves it only
 * when the claim is the via box's own live token; a held pool answers a
 * retryable 429 with the hold's end; an admitted request is counted by the
 * pool's one counter (counted) as it is spent (spent). A client abort leaves
 * no upstream open: the upstream shares its signal. A home restart drops every forward, every
 * in-flight upstream and every token: the box sees connection refused and its
 * runner retries; Reattach mints a new token on a new forward.
 *
 * Faults (HomeDown, RemoveBox, Abort, Hold) are always enabled in Next.
 * Mutant = "none" is the design. Each other value takes one guard away:
 * - "noTokenCheck": serve any request (RefusedWithoutToken, UnknownSessionRefused, TokenBindsToBox).
 * - "anyLiveToken": serve any live token, not the via box's own (TokenBindsToBox).
 * - "keepToken": removing a box leaves its token live (TokenBindsToBox).
 * - "bypassPool": the endpoint spends upstream without the pool's counter (PoolCountsBoxSpend).
 * - "parkOnHold": a held pool parks the request instead of a 429 (PoolCountsBoxSpend).
 * - "noCancel": a client abort never cancels the upstream (StreamsPassThrough).
 * - "fallback": with home down a waiting request is served by another path (EndpointDiesWithHome).
 *
 * Check: bun scripts/spec.ts mods/box/BoxEndpoint.tla
 *
 * @reads mods/pool/box-endpoint.ts
 *)
EXTENDS Integers, FiniteSets

CONSTANTS Mutant, MaxSpend

Sessions == {"s1", "s2"}
Claims == Sessions \cup {"x", "none"}
States == {"idle", "waiting", "streaming", "done", "retry", "refused", "unreachable", "parked"}

VARIABLES box, tok, home, fwd, pool, req, up, spent, counted, answers
vars == <<box, tok, home, fwd, pool, req, up, spent, counted, answers>>

TypeOK ==
  /\ box \in [Sessions -> {"absent", "running", "removed"}]
  /\ tok \in [Sessions -> {"none", "live", "revoked"}]
  /\ home \in {"up", "down"}
  /\ fwd \in [Sessions -> BOOLEAN]
  /\ pool \in {"open", "held"}
  /\ req \in [Sessions -> [st : States, claim : Claims, client : BOOLEAN]]
  /\ up \subseteq Sessions
  /\ spent \in 0..MaxSpend /\ counted \in 0..MaxSpend
  /\ answers \subseteq [via : Sessions, claim : Claims, by : {"pool", "other"}]

Init ==
  /\ box = [s \in Sessions |-> "absent"]
  /\ tok = [s \in Sessions |-> "none"]
  /\ home = "up"
  /\ fwd = [s \in Sessions |-> FALSE]
  /\ pool = "open"
  /\ req = [s \in Sessions |-> [st |-> "idle", claim |-> "none", client |-> FALSE]]
  /\ up = {}
  /\ spent = 0 /\ counted = 0
  /\ answers = {}

StartBox(s) ==
  /\ home = "up" /\ box[s] = "absent"
  /\ box' = [box EXCEPT ![s] = "running"]
  /\ tok' = [tok EXCEPT ![s] = "live"]
  /\ fwd' = [fwd EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<home, pool, req, up, spent, counted, answers>>

RemoveBox(s) ==
  /\ box[s] = "running"
  /\ box' = [box EXCEPT ![s] = "removed"]
  /\ tok' = IF Mutant = "keepToken" THEN tok ELSE [tok EXCEPT ![s] = IF tok[s] = "none" THEN "none" ELSE "revoked"]
  /\ fwd' = [fwd EXCEPT ![s] = FALSE]
  /\ up' = up \ {s}
  /\ req' = [req EXCEPT ![s].client = FALSE]
  /\ UNCHANGED <<home, pool, spent, counted, answers>>

Send(s, c) ==
  /\ box[s] = "running" /\ fwd[s]
  /\ req[s].st \in {"idle", "done", "retry", "refused", "unreachable"}
  /\ req' = [req EXCEPT ![s] = [st |-> "waiting", claim |-> c, client |-> TRUE]]
  /\ UNCHANGED <<box, tok, home, fwd, pool, up, spent, counted, answers>>

TokenOk(s, c) ==
  CASE Mutant = "noTokenCheck" -> TRUE
    [] Mutant = "anyLiveToken" -> c \in Sessions /\ tok[c] = "live"
    [] OTHER -> c = s /\ tok[s] = "live"

Admit(s) ==
  /\ home = "up" /\ fwd[s] /\ req[s].st = "waiting"
  /\ LET c == req[s].claim IN
     IF ~TokenOk(s, c)
     THEN /\ req' = [req EXCEPT ![s].st = "refused"]
          /\ UNCHANGED <<up, spent, counted, answers>>
     ELSE IF pool = "held"
     THEN /\ req' = [req EXCEPT ![s].st = IF Mutant = "parkOnHold" THEN "parked" ELSE "retry"]
          /\ UNCHANGED <<up, spent, counted, answers>>
     ELSE /\ spent < MaxSpend
          /\ req' = [req EXCEPT ![s].st = "streaming"]
          /\ up' = up \cup {s}
          /\ spent' = spent + 1
          /\ counted' = IF Mutant = "bypassPool" THEN counted ELSE counted + 1
          /\ answers' = answers \cup {[via |-> s, claim |-> c, by |-> "pool"]}
  /\ UNCHANGED <<box, tok, home, fwd, pool>>

Finish(s) ==
  /\ s \in up /\ req[s].st = "streaming" /\ req[s].client
  /\ up' = up \ {s}
  /\ req' = [req EXCEPT ![s].st = "done"]
  /\ UNCHANGED <<box, tok, home, fwd, pool, spent, counted, answers>>

\* The upstream request shares the client's abort signal: the abort cancels it in the same step.
Abort(s) ==
  /\ req[s].st = "streaming" /\ req[s].client
  /\ req' = [req EXCEPT ![s] = [@ EXCEPT !.st = "idle", !.client = FALSE]]
  /\ up' = IF Mutant = "noCancel" THEN up ELSE up \ {s}
  /\ UNCHANGED <<box, tok, home, fwd, pool, spent, counted, answers>>

Hold == pool = "open" /\ pool' = "held" /\ UNCHANGED <<box, tok, home, fwd, req, up, spent, counted, answers>>
Open == pool = "held" /\ pool' = "open" /\ UNCHANGED <<box, tok, home, fwd, req, up, spent, counted, answers>>

HomeDown ==
  /\ home = "up"
  /\ home' = "down"
  /\ fwd' = [s \in Sessions |-> FALSE]
  /\ tok' = [s \in Sessions |-> IF tok[s] = "live" THEN "revoked" ELSE tok[s]]
  /\ up' = {}
  /\ IF Mutant = "fallback"
     THEN LET w == {s \in Sessions : req[s].st = "waiting"} IN
          /\ spent + Cardinality(w) <= MaxSpend
          /\ spent' = spent + Cardinality(w)
          /\ answers' = answers \cup {[via |-> s, claim |-> req[s].claim, by |-> "other"] : s \in w}
          /\ req' = [s \in Sessions |-> IF s \in w THEN [req[s] EXCEPT !.st = "done"]
                                        ELSE IF req[s].st = "streaming" THEN [req[s] EXCEPT !.st = "unreachable"] ELSE req[s]]
     ELSE /\ req' = [s \in Sessions |-> IF req[s].st \in {"waiting", "streaming"} THEN [req[s] EXCEPT !.st = "unreachable"] ELSE req[s]]
          /\ UNCHANGED <<spent, answers>>
  /\ UNCHANGED <<box, pool, counted>>

HomeUp == home = "down" /\ home' = "up" /\ UNCHANGED <<box, tok, fwd, pool, req, up, spent, counted, answers>>

Reattach(s) ==
  /\ home = "up" /\ box[s] = "running" /\ ~fwd[s]
  /\ fwd' = [fwd EXCEPT ![s] = TRUE]
  /\ tok' = [tok EXCEPT ![s] = "live"]
  /\ UNCHANGED <<box, home, pool, req, up, spent, counted, answers>>

Next ==
  \/ \E s \in Sessions : StartBox(s) \/ RemoveBox(s) \/ Admit(s) \/ Finish(s) \/ Abort(s) \/ Reattach(s)
  \/ \E s \in Sessions, c \in Claims : Send(s, c)
  \/ Hold \/ Open \/ HomeDown \/ HomeUp

Spec == Init /\ [][Next]_vars

\* A request without a token is never served.
RefusedWithoutToken == \A a \in answers : a.claim # "none"
\* A token this home never minted (a session it did not start) is never served.
UnknownSessionRefused == \A a \in answers : a.claim # "x"
\* A token answers only on its own box's connection, and never once that box is removed.
TokenBindsToBox ==
  /\ \A a \in answers : a.by = "pool" => a.claim = a.via
  /\ \A s \in Sessions : box[s] = "removed" => tok[s] # "live"
\* Every upstream spend went through the pool's one counter; a held pool answers 429, never parks.
PoolCountsBoxSpend ==
  /\ counted = spent
  /\ \A s \in Sessions : req[s].st # "parked"
\* Only the home pool answers; with home down nothing is forwarded or in flight.
EndpointDiesWithHome ==
  /\ \A a \in answers : a.by = "pool"
  /\ home = "down" => (up = {} /\ \A s \in Sessions : ~fwd[s])
\* No upstream request outlives its client: an abort cancels it.
StreamsPassThrough == \A s \in Sessions : s \in up => req[s].client
=============================================================================
