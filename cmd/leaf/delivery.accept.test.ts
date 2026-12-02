import { expect } from "bun:test"
import { Effect, Option } from "effect"
import * as Seed from "../../sim/seed.ts"
import { play } from "./drive.ts"

// The spec's delivery oracle (leaf-plugin/delivery.accept.test.ts), kept beside the plugin's
// seam: `drive` (drive.ts) runs the real plugin on the simulated host over the machine in
// memory, and a server outage is the world going down and up on the same stores. The
// reference and the histories are the oracle's, unchanged.
type Verdict = "approve" | "approve_with_notes" | "request_changes" | "closed"
type Action =
  | { type: "submit"; request: 0 | 1; session: "A" | "B" }
  | { type: "leaf"; request: 0 | 1; verdict: Verdict }
  | { type: "online"; on: boolean }
  | { type: "focus"; session: "A" | "B" }
  | { type: "sync" }
type Delivery = { request: 0 | 1; session: "A" | "B"; verdict: Verdict }
type Surface = { receipts: number[]; deliveries: Delivery[] }

// Reference observes only user-visible tool acceptance and inbox notices. A result
// file written while the server is down is not itself a delivered notice.
const reference = (history: Action[]): Surface => {
  let online = true
  const receipts = new Map<number, "A" | "B">()
  const results = new Map<0 | 1, Verdict>()
  const deliveries = new Map<number, Delivery>()
  for (const action of history) {
    if (action.type === "online") online = action.on
    if (action.type === "submit" && online && !receipts.has(action.request)) receipts.set(action.request, action.session)
    if (action.type === "leaf" && receipts.has(action.request) && !results.has(action.request)) results.set(action.request, action.verdict)
    if (action.type === "sync" && online) {
      for (const [request, verdict] of results) {
        Option.map(Option.filter(Option.fromUndefinedOr(receipts.get(request)), () => !deliveries.has(request)), (session) => deliveries.set(request, { request, verdict, session }))
      }
    }
  }
  return { receipts: [...receipts.keys()].sort(), deliveries: [...deliveries.values()].sort((a, b) => a.request - b.request) }
}

// The session that is not the one finishing first, and the request that finishes second.
const OTHER = { 0: "B", 1: "A" } as const
const LATER = { 0: 1, 1: 0 } as const

const histories = function* (): Generator<Action[]> {
  const verdicts: Verdict[] = ["approve", "approve_with_notes", "request_changes", "closed"]
  for (const first of verdicts) for (const second of verdicts) for (const firstToFinish of [0, 1] as const) {
    const submit: Action[] = [{ type: "submit", request: 0, session: "A" }, { type: "submit", request: 1, session: "B" }]
    const results = [{ type: "leaf", request: 0, verdict: first }, { type: "leaf", request: 1, verdict: second }] as const
    for (const offline of [false, true]) {
      yield [
        ...submit, { type: "focus", session: OTHER[firstToFinish] }, { type: "online", on: !offline },
        results[firstToFinish], { type: "sync" }, { type: "online", on: true }, { type: "sync" },
        results[LATER[firstToFinish]], { type: "sync" }, { type: "sync" },
      ]
    }
  }
}

Seed.simulationTest(
  "64 review histories reach the requesting sessions, once, across outages and focus changes",
  Effect.forEach([...histories()], (history) => Effect.map(play(history), (surface) => expect(surface).toEqual(reference(history))), { discard: true }),
)
