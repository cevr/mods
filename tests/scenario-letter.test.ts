// A scenario follows a cell past its hold by the handle letter that says it settled. Two results that come together
// reach the session as one digest, each letter inside its `results`: read only at the top, the cell had ended and the
// scenario waited its whole bound for it (psycho-shell-wait, 2026-12-31).
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { lettered } from "../scenarios/runner/drive.ts"

const letter = (id: string) => ({ source: "handles", handles: [{ id }] })
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const session = (metadata: Schema.Json) => encode({ data: [{ id: "msg_1", type: "synthetic", text: "", metadata }] })

test("a handle letter is read alone and inside a digest, and tells no other handle", () => {
  const alone = session(letter("cont_a"))
  const digest = session({ digest: ["cont_a", "cont_b"], results: [{ metadata: letter("cont_a") }, { metadata: letter("cont_b") }, {}] })
  expect([lettered(alone, "cont_a"), lettered(digest, "cont_a"), lettered(digest, "cont_b")]).toEqual([true, true, true])
  expect([lettered(alone, "cont_b"), lettered(digest, "cont_c")]).toEqual([false, false])
})
