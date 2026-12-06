// What waits on the owner's questions, read from the queue plugin's RPC: each open item's ask, as a ref; a host with no
// queue plugin names nothing; a queue that fails is a named source that did not answer, never an empty one.
import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { simulationTest } from "../../../sim/seed.ts"
import { queueNamed, refIn } from "./waits.ts"

const QUEUES = new Map([
  [
    "ses_root",
    {
    revision: 3,
    items: [
      { id: "go", text: "Start units 2-7", state: "needs-you", ask: "q1" },
      { id: "flag", text: "Keep the flag", state: "waiting", ask: "ses_child:q2" },
      { id: "old", text: "Shipped", state: "done", ask: "q3" },
      { id: "plain", text: "No ask", state: "doing" },
    ],
    },
  ],
  ["ses_child", { revision: 1, items: [{ id: "probe", text: "Probe", state: "needs-you", ask: " q4 " }] }],
])

simulationTest(
  "an open item's ask is named as a ref in its session's queue; a done item and an item with no ask name nothing",
  Effect.gen(function* () {
    const named = yield* queueNamed((input) => Effect.succeed(QUEUES.get(input.sessionID)))(["ses_root", "ses_child"])
    expect(named).toEqual([
      { thing: "queue ses_root/go", ask: "ses_root:q1" },
      { thing: "queue ses_root/flag", ask: "ses_child:q2" },
      { thing: "queue ses_child/probe", ask: "ses_child:q4" },
    ])
    expect(refIn("q7", "ses_a")).toBe("ses_a:q7")
  }),
)

simulationTest(
  "a host with no queue plugin names nothing; a queue that fails is the queue that did not answer",
  Effect.gen(function* () {
    expect(yield* queueNamed(() => Effect.fail({ type: "rpc.unavailable", message: "no plugin" }))(["ses_root"])).toEqual([])
    expect(yield* queueNamed(() => Effect.fail({ type: "rpc.method_not_found", message: "no get" }))(["ses_root"])).toEqual([])
    const failed = yield* Effect.exit(queueNamed(() => Effect.fail({ type: "rpc.timeout", message: "slow" }))(["ses_root"]))
    expect(Exit.isFailure(failed)).toBe(true)
    const malformed = yield* Effect.flip(queueNamed(() => Effect.succeed({ items: "none" }))(["ses_root"]))
    expect(malformed.source).toBe("the queue")
  }),
)
