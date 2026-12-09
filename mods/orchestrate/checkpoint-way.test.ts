import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { answerOf, checkpointWay, type Named, wayFor } from "./checkpoint-way.ts"
import { ORCHESTRATOR } from "./role.ts"

// The compaction hook decides by `wayFor`, the rpc answers by `answerOf` (its `handlers` succeed with it): for every kind of agent the option tells
// apart, both say what `checkpointWay` says, so idle compaction never prices a checkpoint the hook does not write.
describe("the checkpoint's way: the hook's decision and the rpc's answer agree", () => {
  const options: ReadonlyArray<Option.Option<Named>> = [
    Option.none(),
    Option.some({}),
    Option.some({ build: "derived" }),
    Option.some({ [ORCHESTRATOR]: "summary", worker: "derived" }),
  ]
  const agents = [ORCHESTRATOR, "build", "worker", "plan"]

  test("for every agent, under every option", () => {
    for (const option of options)
      for (const agent of agents) {
        const hook = wayFor(option)(agent)
        expect({ agent, rpc: answerOf(option)({ agent }).way }).toEqual({ agent, rpc: hook })
        expect(hook).toBe(checkpointWay(option, agent, ORCHESTRATOR))
      }
  })

  test("with no option, the orchestrator's is derived and every other agent's a model summary", () => {
    expect(agents.map(wayFor(Option.none()))).toEqual(["derived", "summary", "summary", "summary"])
    expect(agents.map(wayFor(Option.some({ [ORCHESTRATOR]: "summary", worker: "derived" })))).toEqual(["summary", "summary", "derived", "summary"])
  })
})
