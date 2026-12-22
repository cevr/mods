// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The commitment record through the plugin on the simulated host (orch-tools-world.ts): the real orchestrate plugin
// with its `commitments` and `follow_up` tools, on the SQLite record in a scratch file (`options.record`), so a restart
// reopens the same file. Every answer is read from the record at the call; the plugin keeps nothing of a run.
// Split with commitments.sim.test.ts so each file keeps its CPU budget (their shared setup: commitments.fixture.ts).
import { EVIDENCE_ROOT } from "@dotfiles/opencode-orchestrate/reasons"
import { Effect } from "effect"
import { FOLLOW_UP, PARENT_REFUSAL } from "@dotfiles/opencode-orchestrate/commitments-tool"
import { simulationRunner } from "../../sim/seed.ts"
import { ORCHESTRATE, WORK } from "./orch-tools-world.ts"
import { COMMITMENTS, onRecord, sectionIn, three } from "./commitments.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/commitments-callers.sim.test.ts")

seeded("a subagent's commitments call is refused, and its follow_up makes one unowned commitment", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      const child = yield* run.world.session(WORK, { parentID: root })
      const refused = yield* run.probe(child, COMMITMENTS, three)
      expect([refused.error, refused.text]).toEqual([true, expect.stringContaining(PARENT_REFUSAL)])
      yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "base", title: "the base part" }] })
      const waits = { reason_class: "dependency", referent: { kind: "commitment", id: "base" } }
      const filed = yield* run.probe(child, FOLLOW_UP, { id: "f1", title: "a missing test", suggest_owner: "a", ...waits })
      expect([filed.error, filed.text]).toEqual([false, "follow_up: filed f1, unowned, waiting on dependency commitment/base; the root owns or decides it."])
      // A retry with the same key files nothing again; its key on another finding is refused.
      const keyed = { title: "a missing test", key: "finding-1", ...waits }
      const once = yield* run.probe(child, FOLLOW_UP, { id: "f2", ...keyed })
      const again = yield* run.probe(child, FOLLOW_UP, { id: "f2", ...keyed })
      const other = yield* run.probe(child, FOLLOW_UP, { id: "f3", ...keyed })
      const changed = yield* run.probe(child, FOLLOW_UP, { id: "f2", ...keyed, title: "another missing test" })
      const otherKey = yield* run.probe(child, FOLLOW_UP, { id: "f2", ...keyed, key: "finding-2" })
      expect([changed.error, changed.text.replace(/^Error: /, ""), otherKey.error, otherKey.text.replace(/^Error: /, "")]).toEqual([
        true,
        "commitments: this idempotency key filed this follow-up already, saying something else: a retry repeats its filing exactly; a new finding takes a new key",
        true,
        "commitments: the id f2 is taken",
      ])
      expect([once.error, again.text, other.error, other.text]).toEqual([false, "follow_up: f2 is filed already by this key; nothing filed again.", true, expect.stringContaining("this idempotency key filed another follow-up already")])
      const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
      expect(sectionIn(status.text)).toContain("- unowned: base, f1, f2")
    }),
  ),
)

// The reasons at the plugin's tools (moved from an earlier unit's public-red probes): no reason, no filing and no close; a
// reason the plugin cannot check is refused by name. This host's evidence reader reads nothing (the simulated record),
// so a receipt and a declaration are refused here; record-cli.test.ts proves them on real files.
seeded("a worker cannot file a follow-up without a checked reason, nor the root close by prose alone", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      const child = yield* run.world.session(WORK, { parentID: root })
      const bare = yield* run.probe(child, FOLLOW_UP, { id: "spare", title: "Retain status" })
      expect([bare.error, bare.text.includes("reason")]).toEqual([true, true])
      expect((yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "plan-part", source_ref: "plan-a", parts: [{ id: "delayed-piece", title: "Retain a result for retry", rank: "D" }] })).error).toBe(false)
      const prose = yield* run.probe(root, COMMITMENTS, { action: "decide", id: "delayed-piece", why: "skip a check" })
      expect([prose.error, prose.text.replace(/^Error: /, "")]).toEqual([true, expect.stringContaining("commitments: decide needs referent.")])
      const outcomes = yield* Effect.forEach(
        [
          [child, FOLLOW_UP, { id: "s1", title: "t", reason_class: "dependency", referent: { kind: "unit", id: "u1" } }],
          [child, FOLLOW_UP, { id: "s2", title: "t", reason_class: "dependency", referent: { kind: "commitment", id: "nothing" } }],
          [child, FOLLOW_UP, { id: "s3", title: "t", reason_class: "measured", referent: { kind: "receipt", path: `${EVIDENCE_ROOT}/r1/x.json` } }],
          [child, FOLLOW_UP, { id: "s4", title: "t", reason_class: "dependency", referent: { kind: "commitment", id: "delayed-piece" }, validated: true }],
          [root, COMMITMENTS, { action: "decide", id: "delayed-piece", why: "no longer needed here", reason_class: "measured", referent: { kind: "receipt", path: `${EVIDENCE_ROOT}/r1/x.json` } }],
          [root, COMMITMENTS, { action: "decide", id: "delayed-piece", why: "no longer needed here", reason_class: "guarantee", referent: { kind: "invariant", id: "never-declared" } }],
          [root, COMMITMENTS, { action: "decide", id: "delayed-piece", why: "no longer needed here", reason_class: "guarantee", referent: { kind: "spec-item", id: "s1" } }],
          [root, COMMITMENTS, { action: "defer", id: "delayed-piece", reason_class: "dependency", referent: { kind: "commitment", id: "delayed-piece" } }],
          [root, COMMITMENTS, { action: "invariant", id: "one-writer", doc_path: "docs/record.md", anchor: "one-writer" }],
          [child, COMMITMENTS, { action: "decide", id: "delayed-piece", why: "no longer needed here", reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } }],
        ] as const,
        ([session, tool, input]) => Effect.map(run.probe(session, tool, input), (probe) => [probe.error, probe.text.replace(/^Error: /, "")] as const),
      )
      expect(outcomes).toEqual([
        [true, "commitments: u1 is not a unit of run default (no lane of it owns a commitment of that run or handed one back)"],
        [true, 'commitments: the dependency "nothing" is no commitment of this repository\'s record'],
        [true, "follow_up: this host reads no receipts"],
        [true, expect.stringContaining("takes no key at position 5 of its 5 (1 refused); a key's text is not repeated")],
        [true, expect.stringContaining("commitments: a measurement orders work, it never closes it: decide takes a guarantee; defer takes a measurement")],
        [true, expect.stringContaining("the invariant never-declared is not declared")],
        [true, expect.stringContaining("commitments: a spec-item referent is not available yet: it ships with spec-items (unit C)")],
        [true, expect.stringContaining("commitments: delayed-piece cannot wait on itself")],
        [true, expect.stringContaining("commitments: this host reads no documents")],
        [true, expect.stringContaining(PARENT_REFUSAL)],
      ])
      // Nothing of it was written: the row is open with no reason.
      const listed = yield* run.probe(root, COMMITMENTS, { action: "list" })
      expect(listed.text).toContain("delayed-piece [unowned] -: Retain a result for retry (plan-part plan-a; default)")
      expect(listed.text).not.toContain("waits on")
    }),
  ),
)

// Only the root closes the owner's commitment: a subagent at any depth is refused by the commitment's name and told to
// hand it to its orchestrator, and nothing is written; the root's decide on evidence closes it.
seeded("a subagent at any depth cannot close the owner's commitment: it hands it to its orchestrator", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      const child = yield* run.world.session(WORK, { parentID: root })
      const grandchild = yield* run.world.session(WORK, { parentID: child })
      yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "owner-ask", source_ref: "plan.md:9", parts: [{ id: "dock", title: "the dock row" }] })
      yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "base", title: "the base part" }] })
      const decide = { action: "decide", id: "dock", why: "the dock row shipped with the last land", referent: { kind: "commitment", id: "base" } }
      for (const session of [child, grandchild]) {
        const refused = yield* run.probe(session, COMMITMENTS, decide)
        expect([refused.error, refused.text]).toEqual([true, expect.stringContaining("dock is the owner's: only the root orchestrator closes it. Hand it to your orchestrator")])
      }
      expect((yield* run.probe(root, COMMITMENTS, { action: "list" })).text).toContain("dock [unowned]")
      const closed = yield* run.probe(root, COMMITMENTS, decide)
      expect([closed.error, closed.text]).toEqual([false, expect.stringContaining("dock closed by decision")])
    }),
  ),
)

seeded("after a restart, status answers the same: the record is the file, not the plugin's memory", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      yield* run.probe(root, COMMITMENTS, three)
      yield* run.probe(root, COMMITMENTS, { action: "assign", id: "p2", owner_lane: "root", review_by: "2026-11-30T00:00:00.000Z" })
      const before = sectionIn((yield* run.probe(root, ORCHESTRATE, { action: "status" })).text)
      yield* run.world.restart
      const next = yield* run.world.session(WORK)
      const after = sectionIn((yield* run.probe(next, ORCHESTRATE, { action: "status" })).text)
      expect(after).toEqual(before)
      expect(before).toContain("- unowned: p1, p3")
    }),
  ),
)
