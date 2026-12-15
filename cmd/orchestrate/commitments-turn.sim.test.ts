// The commitment record's turn reader as the server wires it (seam S1 of the memory-compaction run): on the simulated
// host the plugin reads the caller's session through `session.context`, so an owner's add cites his user turn and keeps
// its words, never the call's quote, and a drop of his commitment needs a later user turn of his. An owner-answer add
// quotes his answer through the questions plugin: it cites the answer when the plugin holds one, and is refused, with
// nothing stored, when the plugin does not answer.
import { Effect, Option } from "effect"
import { textsOf } from "../../sim/canary.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"
import { boot, type Run, WORK } from "./orch-tools-world.ts"
import { COMMITMENTS, onRecord } from "./commitments.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/commitments-turn.sim.test.ts")

/** As onRecord, with the record's file named to the body, so it can read what the record keeps. */
const onRecordAt = <A, E, R>(seed: number, body: (run: Run, record: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("commitments-turn-sim-")),
    (dir) => Effect.flatMap(boot(seed, true, { record: `${dir.path}/record.db` }), (run) => body(run, `${dir.path}/record.db`)),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

/** The questions plugin's RPC id. */
const QUESTIONS = "dotfiles-opencode.questions"
/** An owner-answer add citing the root's question q1, with words the model typed. */
const answerAdd = { action: "add", source_kind: "owner-answer", source_ref: "q1", quote: "words the model typed", parts: [{ id: "deploy", title: "deploy friday" }] }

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

seeded("an owner-answer add cites his answer as the questions plugin holds it, never the call's words", ({ seed, expect }) =>
  onRecordAt(seed, (run, record) =>
    Effect.gen(function* () {
      yield* run.world.load(Plugins.questions, { directory: WORK })
      const root = yield* run.world.session(WORK)
      yield* run.world.tool(root, "ask_user_async", { questions: [{ question: "Deploy on Friday?", assume: "no" }] })
      yield* run.world.rpc(QUESTIONS, "answer", { sessionID: root, answers: [{ id: "q1", answer: "yes, deploy friday" }] })
      const added = yield* run.probe(root, COMMITMENTS, answerAdd)
      expect([added.error, added.text]).toEqual([false, "commitments: added deploy. Unowned until assigned: deploy."])
      expect((yield* run.probe(root, COMMITMENTS, { action: "list" })).text).toContain(`(owner-answer ${root}:q1;`)
      // The quote the record keeps is his answer: the record's file (and its log) holds his words, never the call's.
      const stored = yield* textsOf([record, `${record}-wal`])
      expect(stored.join("")).toContain("yes, deploy friday")
      expect(stored.join("")).not.toContain("words the model typed")
    }),
  ),
)

seeded("an owner-answer add is refused, and nothing stored, when the questions plugin does not answer", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      const root = yield* run.world.session(WORK)
      const added = yield* run.probe(root, COMMITMENTS, answerAdd)
      expect(added.error).toBe(true)
      expect(added.text).toContain("the questions plugin did not answer")
      expect((yield* run.probe(root, COMMITMENTS, { action: "list" })).text).not.toContain("deploy")
    }),
  ),
)

seeded("a refused decide offers the decide citing the owner's answered question about it, read from the questions plugin, and it passes", ({ seed, expect }) =>
  onRecord(seed, (run) =>
    Effect.gen(function* () {
      yield* run.world.load(Plugins.questions, { directory: WORK })
      const root = yield* run.world.session(WORK)
      const plan = yield* run.probe(root, COMMITMENTS, { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] })
      expect(plan.error).toBe(false)
      // The drop ask in the tool's words; his "no" to it, then his pick of its approving option.
      const ask = { question: "May I drop p3: three?", options: [{ label: "Yes, drop p3" }, { label: "No, keep p3" }], assume: "No, keep p3" }
      yield* run.world.tool(root, "ask_user_async", { questions: [ask] })
      yield* run.world.rpc(QUESTIONS, "answer", { sessionID: root, answers: [{ id: "q1", answer: "no, keep it" }] })
      const kept = yield* run.probe(root, COMMITMENTS, { action: "decide", id: "p3", why: "the owner said drop it", referent: { kind: "owner-question", id: "q1" } })
      expect([kept.error, kept.text]).toEqual([true, expect.stringContaining(`the owner did not approve dropping p3: he answered ${root}:q1 "no, keep it"`)])
      expect(kept.text).toContain('First: ask_user_async({ questions: [{ question: "May I drop p3: three?", options: [{ label: "Yes, drop p3" }, { label: "No, keep p3" }], assume: "No, keep p3" }] })')
      yield* run.world.tool(root, "ask_user_async", { questions: [ask] })
      yield* run.world.rpc(QUESTIONS, "answer", { sessionID: root, answers: [{ id: "q2", answer: "Yes, drop p3" }] })
      const refused = yield* run.probe(root, COMMITMENTS, { action: "decide", id: "p3", why: "the owner said drop it" })
      expect(refused.error).toBe(true)
      expect(refused.text).toContain('A call that passes: commitments({ action: "decide", id: "p3", why: "the owner said drop it", referent: { kind: "owner-question", id: "q2" } })')
      const pasted = yield* run.probe(root, COMMITMENTS, { action: "decide", id: "p3", why: "the owner said drop it", referent: { kind: "owner-question", id: "q2" } })
      expect([pasted.error, pasted.text]).toEqual([false, expect.stringContaining("commitments: p3 closed by decision")])
    }),
  ),
)
