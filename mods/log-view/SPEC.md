# log-view Specification

The session log is the sole source of truth for orchestrator state; a cross-session,
run-scoped kernel store is its rebuildable cache.

*(Note: `plan.md` §7 had not been written when this spec was authored, so items below
use brief part IDs `S1`–`S4`. This branch holds formal models and red-by-design tests
only—no product code or stubs—and is stacked on by implementor lanes rather than
landed directly to `main`.)*

## Invariants

| Part | Invariant (plain words) | Model / Test |
|---|---|---|
| **S1** | **No acknowledged write is lost** across interleaved concurrent writers, server crashes, and restarts. | `mods/kernel/shared-store.qnt` (`noLostAck`), `mods/kernel/SharedStore.tla` (`NoLostAck`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Blind writes are impossible by construction**: the `SharedStore` API exposes only compare-and-set (`setIf(expectedRev)`), never an unguarded `set`, and rejects stale revisions without mutating state. | `mods/kernel/shared-store.qnt` (`noBlindWrite`), `mods/kernel/SharedStore.tla` (`NoBlindWrite`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Model non-vacuity (negative check)**: replacing CAS with a blind write breaks `noLostAck` / `NoLostAck` and `NoBlindWrite`. | `mods/kernel/shared-store.qnt` (`stepBlind`, `blindWriteLosesAckTest`), `mods/kernel/SharedStore.mutant.cfg` (`expect: NoLostAck, NoBlindWrite`) |
| **S1** | **Revisions are strictly increasing** on every accepted write and unchanged on rejected conflicts. | `mods/kernel/shared-store.qnt` (`strictlyIncreasingRev`), `mods/kernel/SharedStore.tla` (`StrictlyIncreasingRev`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **A reader never sees a torn value**, and committed values survive worker kills, new sessions, and server restarts. | `mods/kernel/shared-store.qnt` (`noTornRead`), `mods/kernel/SharedStore.tla` (`NoTornRead`), `mods/kernel/opencode/shared.test.ts` |
| **S1** | **Project and run scoping**: `list` and `remove` stay strictly inside `(projectId, run)`. | `mods/kernel/opencode/shared.test.ts` |
| **S2** | **Structured call record round-trips encode/decode** for generated values matching `CallRecord` (`id`, `who.{session,parent?}`, `what.{tool,action}`, full `input`, full `result`, `when`). | `mods/log-view/record.test.ts` |
| **S2** | **Records are never truncated**: generated 50,000-character inputs and results round-trip byte-for-byte. | `mods/log-view/record.test.ts` |
| **S2** | **Idempotent identity**: two records of the same call have equal `id` and equal encoded form; distinct calls differ. | `mods/log-view/record.test.ts` |
| **S3** | **Deterministic fold**: identical record histories produce byte-identical canonical state. | `mods/log-view/fold.test.ts` |
| **S3** | **Incremental fold (cursor law)**: `fold(all) = resume(fold(prefix), rest)` for every split `0 <= k <= N`. | `mods/log-view/fold.test.ts` |
| **S3** | **Cross-session commutativity**: records from different sessions touching disjoint units commute across interleavings. | `mods/log-view/fold.test.ts` |
| **S3** | **Rebuild after cache deletion**: deleting the cache and re-folding from the record list produces byte-identical state. | `mods/log-view/fold.test.ts` |
| **S3** | **Mixed-version tolerance**: unknown record kinds are preserved in `state.unknown` and ignored by known projections, never fatal. | `mods/log-view/fold.test.ts` |
| **S3** | **Status-table parity**: `statusTables(fold(history))` matches today's pure `RunTable` oracle (`mods/status/ledger/run-tables.ts` `tablesFromRows` + `mods/status/run-table.ts` `RunTable`; `mods/orchestrate` supplies `QueryAnswer` / move rules while effectful `fromCalls`, `layer`, and SQLite `record.ts` cannot run purely). | `mods/log-view/fold.test.ts` |
| **S4** | **Unresolved losses** (removed session, 30-day retention sweep, non-tool facts, another harness) remain explicit `test.todo` questions until decided by the plan. | `mods/log-view/decisions.test.ts` |

## Checking Notes

- **Formal models**: `scripts/spec.ts` checks TLA+ specs (`*.tla` + `*.cfg`) via `everystate` in the gate's 5 s budget; `mods/kernel/SharedStore.tla` mirrors `mods/kernel/shared-store.qnt` so both `quint` and `bun scripts/spec.ts` verify all S1 invariants and the blind-write negative check.
- **Typecheck with red-by-design imports**: `mods/kernel/opencode/shared.test.ts`, `mods/log-view/record.test.ts`, and `mods/log-view/fold.test.ts` intentionally import missing product modules (`./shared.ts`, `./record.ts`, `./fold.ts`), producing only TS2307 errors until implementor lanes add those modules (no exemptions added).
