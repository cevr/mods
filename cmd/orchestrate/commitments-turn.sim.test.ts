// The commitment record's turn reader as the server wires it (seam S1 of the memory-compaction run): on the simulated
// host the plugin reads the caller's session through `session.context`, so an owner's add cites his user turn and keeps
// its words, never the call's quote, and a drop of his commitment needs a later user turn of his.
import { Effect, Option } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { WORK } from "./orch-tools-world.ts"
import { COMMITMENTS, onRecord } from "./commitments.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/commitments-turn.sim.test.ts")

seeded("an owner's add cites the turn the server reads, not the call's words; his drop needs his later turn", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      const userTurn = (text: string) =>
        Effect.gen(function* () {
          yield* run.world.prompt(root, text)
          yield* run.world.until(() => run.idle(root), 60_000)
          const found = run.world.messages(root).findLast((message) => message.type === "user" && "text" in message && message.text === text)
          return Option.getOrElse(Option.map(Option.fromUndefinedOr(found), (message) => `${root}/${message.id}`), () => "none")
        })
      const asked = yield* userTurn("ship the dock row today")
      const added = yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "owner-ask", source_ref: "chat", quote: "words the model typed", ref: asked, parts: [{ id: "dock", title: "the dock row" }] })
      expect([added.error, added.text]).toEqual([false, "commitments: added dock. Unowned until assigned: dock."])
      const listed = yield* run.probe(root, COMMITMENTS, { action: "list" })
      expect(listed.text).toContain(`(owner-ask ${asked};`)
      const history = yield* run.probe(root, COMMITMENTS, { action: "history", id: "dock" })
      expect(history.text).not.toContain("words the model typed")
      // A drop's word: the server reads which turn the ref names, and whether it is his and later than the row's.
      const decide = (ref: string) => run.probe(root, COMMITMENTS, { action: "decide", id: "dock", why: "he dropped it", reason_class: "guarantee", referent: { kind: "invariant", id: "never-declared" }, ref })
      const early = yield* decide(asked)
      const later = yield* decide(yield* userTurn("drop the dock row"))
      // His first turn is not later than the row's own word: refused for that. His later turn passes the turn check, and the
      // decide goes on to its guarantee (an undeclared invariant here, refused for that alone).
      expect(early.text).toContain("not later than dock's own: a drop cites his later word")
      expect(later.text).not.toContain("not later than")
      expect(later.text).toContain("the invariant never-declared is not declared")
    }),
  ),
)
