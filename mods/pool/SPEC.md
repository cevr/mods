# pool Specification: one pool law for every provider

Owner: "I thought we had made an effort to kind of centralize all the pool and provide a domain logic so that
any new provider that we add, whether it be anti-gravity, anthropic, codex, or OpenCode Go, would just use the
same core set of domain logic." And: "This should also be the same for anti-gravity, right? Like the pooling.
Right now we only have one account, but in the future".

This file, the model and the tests it names are the formal statement only: no product code, no stubs. An
implementor stacks on the branch and does not edit them. A provider that cannot pass a clause is a red test
naming the seam it bypasses; there is no exemption list.

## The law

Stated once in `cmd/pool/pool-law.fixture.ts` and run against every provider's adapter with TWO fake accounts
(`a` and `b`), 20 seeds each. The law reads only the `Bench` an adapter builds (a start and what it got, what
each account received, the pool's own launch decision, `pool_available`'s line, the meters, the log lines), so
it names no provider.

| Clause | Law name | A provider's pool owes |
|---|---|---|
| (a) | `placed` | Over a run of starts with both accounts usable, each account serves some: neither starves while usable. |
| (b) | `skipped` | An account at a hold line serves nothing; the other serves every start. The hold line is the pool's own (`mods/pool/pace.ts` `SHORT_5H`, `eligibleFor`), the same for every provider. |
| (c) | `refused` | An account that refuses the model (a 4xx that is neither 401 nor 429, saying this account may not use it) fails over: the start is served on the other account, never ended in the provider's error, and the refusal is remembered for that (account, model): no later start tries it first. |
| (c) | `refused-kept` | A refusal of one model holds that model on that account, never the account: it serves another model before and after. With the other account at its hold line, a start of the refused model is held until that account opens, not ended in error. |
| (c) | `refused-logged` | A 4xx on a model request that the pool does not classify is logged with its status and error type, the account as `acct:<12-hex>` only: no body text, no login label, no token. |
| (d) | `held-wake` | Every account held: the start is held until the EARLIEST opening time, sends nothing before it, and is woken exactly once then (within `WAKE_WITHIN_MS`, 3 minutes: the pool's slack and the host's turn). |
| (e) | `added` | An account added while the server runs serves a start with no restart. |
| (f) | `available` | `pool_available`'s line for a model says what the next start gets: "runs" and it is served; "held until <time>: <reason>" and it is held, the same time, the start's own reason. Asked again right after a held start, it never says "runs". |
| (f) | `available-fresh` | Readings 2, 6 or 31 minutes old, then every account passes a line of its own (its month line from its own reset on odd seeds where the provider has a month; else its hold line). A start is made; asked in the same minute, `pool_available` says what the next start's own decision says: held, that time and reason; never an older reading's "runs", never "unknown: a start reads the meters first". |

## The faults the law states

| Fault | Statement | Where |
|---|---|---|
| F1 | A key whose account refuses a model ends the start in error instead of failing over. | `refused`, `refused-kept`, `refused-logged`, every provider |
| F2 | OpenAI: a second login is counted but never placed. | all nine laws on `cmd/pool/pool-law-openai.sim.test.ts`; the websocket seam is a `test.todo` there |
| F3 | Antigravity was never run with two accounts. | `cmd/pool/pool-law-antigravity.test.ts`: the nine laws on two agy logins |
| F4 | `pool_available` says "runs" in the same minute a start is held on an account's own month line (`pace.ts` `monthBinding`). | `available-fresh` (and `available`), every provider |
| F5 | On a host where the acp-agent plugin does not answer, the tool says "agy: unknown". | `mods/pool/antigravity/available-law.test.ts`; see "The agy line" below |
| F6 | A held start is woken once at its time, on every provider. | `held-wake`, every provider |

## The seam each provider goes through

The shared seam is the pool's placement: `mods/pool/model.ts` `Pool.place` for a request, `reserveLaunch` for a
start's decision, `available` for the tool's answer, over `mods/pool/pace.ts` `eligibleFor`.

| Provider | Test file | How a start reaches an account in the bench | What it bypasses at base `a60a3276` (measured by the law's run) |
|---|---|---|---|
| opencode-go | `cmd/pool/pool-law-go.sim.test.ts` | sim world; a child session's first turn; the key that signs the request | nothing for (a) (b) (d) (e) (f `available`); (c) a refusal is not a class the pool knows: a 400 ends the start in the provider's error, a 403 holds the whole account "for every model (unauthorized)" |
| anthropic | `cmd/pool/pool-law-anthropic.sim.test.ts` | sim world; the login whose token signs the request | as opencode-go for (c): a 403 holds the whole account |
| openai | `cmd/pool/pool-law-openai.sim.test.ts` | sim world; the pool-signed bearer, else the host's active login | `Pool.place`: a request goes on the host's active login (`Pool.admitActive`), so the second login is counted by `reserveLaunch` and `available` and never sent on |
| antigravity | `cmd/pool/pool-law-antigravity.test.ts` | in process: the real `mods/acp-agent` workers, the pool's `AgyLogins.widthsOf`, `AgyWiring.availableLine` | the whole seam: agy places by its own `mods/acp-agent/admission.ts` `admit` on its own line (`mods/pool/antigravity/logins.ts`, 100% of the 5-hour window, not `SHORT_5H`), stays on its first login, and re-checks every `WIDTH_RECHECK_MS` (60 s) instead of holding until the earliest opening |

## Refusal shapes

Only one was sighted; the rest are assumed, not observed, and the law does not depend on their text.

| Provider | Fake answer | Evidence |
|---|---|---|
| opencode-go | 403 and 400, `permission_error`, message "model is hosted outside Europe and the United States. Select Global" | Sighted: a DeepSeek start on the second OpenCode Go key ended in error with a message beginning so. Its status and body were NOT recorded, so the law runs for both statuses. |
| anthropic | 403 `permission_error` | Assumed, not observed. |
| openai | 403 `invalid_request_error`, code `model_not_found` | Assumed, not observed. |
| antigravity | a turn that fails with "403 permission_error: This account may not use <model>." | Assumed, not observed. |
| every provider, unclassified | 422 `law_unclassified_error`, body text `law-body-text-7c1a` | Made up: a 4xx no classifier names. |

## The agy line (F5)

`mods/pool/antigravity/available-law.test.ts`, on `wiring.ts` `availableLine` and `wire`:

- The acp-agent plugin does not answer and the pool's own gate admits: the line starts "agy (gemini): runs" and
  carries the note "the acp-agent plugin did not answer". Never "unknown".
- The plugin does not answer and the gate holds: "agy (gemini): held until <time>: <the gate's reason>" with the
  note, the time among the answer's `ends`, and no login label.
- "agy: unknown" is said only when the pool's own quota source did not answer either.
- By when: a plugin that never answers costs nothing past the side's existing 750 ms bound
  (`cmd/pool/server.ts`): the gate's verdict is said inside it (the test reads it at 749 ms), so the tool's whole
  answer stays under 1 s (inferred from the two 750 ms bounds, `POOL_AVAILABLE_BOUND` and the side's, running
  side by side; not measured here).
- After a server restart, before any usage read: the line says "usage not read yet", not "held until" for a
  reason of its own (`cmd/pool/pool-law-antigravity.test.ts`). Today it says "held until <time>: ... its usage
  was never read ...".

## The model

`mods/pool/PoolLaw.tla` (`bun scripts/spec.ts mods/pool/PoolLaw.tla`): placement of up to four starts on two
accounts sampled as a host finds them (usable, part used, at its hold line, refusing the model; never both
refusing), with a clock, each account's opening time, a hold and its wake.

| Invariant | Clause |
|---|---|
| `OnUsable` | (b) (c) a start is never placed on an account at its hold line or known to refuse the model |
| `RefusedOnce` | (c) a refusal is remembered: an account refuses a model once |
| `NoStarve` | (a) the account the law prefers (least use; on a tie, not served last) is passed over at most once |
| `HeldUntilEarliest` | (d) a start is held only while no account is usable |
| `WokenOnce` | (d) woken at its time: not never, not twice |

`PoolLaw.mutant.cfg` (`Sticky = TRUE`): placement on the host's active account whenever it is usable. Caught by
`NoStarve`. That is OpenAI's and Antigravity's fault today. The model does not cover (e) and (f): the tests do.

## Questions left open (`test.todo`)

- `cmd/pool/pool-law-openai.sim.test.ts`: over a websocket, which seam places the login, when the socket's auth
  is bound at its handshake, before `experimental.ws.send`? (The sim world's socket carries no login to assert on.)
- `cmd/pool/pool-law-anthropic.sim.test.ts`: how old may a usage reading be for a start to be placed on it, one
  bound for every provider? Measured: an anthropic start is served on a reading 2 or 6 minutes old while the
  account's own meter has passed its hold line; an opencode-go start on the same ages is held. `available-fresh`
  therefore holds the tool to the start's own decision at each age and does not fix the age.

## Checking notes

- One file per provider, all nine laws, inside the simulation runner's 5 s CPU budget for a file
  (`sim/seed.ts`); the Antigravity file runs on the test clock in process and is not a `.sim.test.ts`.
- The benches use fake accounts, fake endpoints and made-up labels only.
- Measured on two agy logins at 100% spent (a probe, not a test): one spent login is skipped; both spent, the
  start is held until now + 60 s, not the earliest opening, and is woken once at the opening; the held reason
  names login labels.