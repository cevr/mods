// Law: whatever a caller hands the host's own search tool, the search it runs names the classes that caller's reads show,
// and a later page (asked with `offset` alone, as a model asks) runs over the rows its own first page ran over.
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { it } from "effect-bun-test"
import { Agent, Tool } from "@opencode/plugin/effect"
import * as Recall from "@dotfiles/opencode-memory/recall"
import { narrowed } from "./recall.ts"

type Execute = Parameters<typeof narrowed>[0]["execute"]
const SessionID = Schema.String.pipe(Schema.brand("SessionID"))
const MessageID = Schema.String.pipe(Schema.brand("Session.Message.ID"))
const contextOf = (sessionID: string): Tool.Context => ({
  sessionID: SessionID.make(sessionID),
  agent: Agent.ID.make("test"),
  messageID: MessageID.make("msg_test"),
  id: Tool.CallID.make("call_test"),
  progress: () => Effect.void,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: name })) },
})

const Asked = Schema.Struct({ classes: Schema.Unknown, extra: Schema.Unknown, among: Schema.optional(Schema.Number) })

/** A host search that keeps what it was asked and gives a second page over `among` rows. */
const host = (rows: { value: number }) => {
  const asked: Array<typeof Asked.Type> = []
  const execute: Execute = (input) => {
    asked.push(Schema.decodeUnknownSync(Asked)(input))
    return Effect.succeed({ output: { next: 3, among: rows.value } })
  }
  return { asked, execute }
}

it.effect("no input widens the classes or the family of a caller", () =>
  Effect.gen(function* () {
    const { asked, execute } = host({ value: 1 })
    const search = narrowed({ execute })
    const wide = { classes: ["said", "full"], extra: [{ under: ["ses_other"], classes: ["full"] }], among: 9 }
    for (const input of [{ query: "x" }, { query: "x", ...wide }, { query: "x", scope: "all", ...wide }, {}, 1, "x"]) yield* search(input, contextOf("ses_kid"))
    for (const each of asked) {
      expect({ classes: each.classes, extra: each.extra }).toEqual({ ...Recall.narrowingOf("ses_kid") })
      expect("among" in each).toBe(false)
    }
    expect(asked).toHaveLength(6)
  }),
)

it.effect("a page asked with offset alone runs over the rows of its own first page", () =>
  Effect.gen(function* () {
    const rows = { value: 7 }
    const { asked, execute } = host(rows)
    const search = narrowed({ execute })
    yield* search({ query: "x", scope: "all", limit: 3 }, contextOf("ses_a"))
    rows.value = 8
    yield* search({ query: "y" }, contextOf("ses_a"))
    yield* search({ scope: "all", query: "x", offset: 3 }, contextOf("ses_a"))
    yield* search({ query: "x", scope: "all", offset: 3 }, contextOf("ses_b"))
    yield* search({ query: "x", scope: "project", offset: 3 }, contextOf("ses_a"))
    expect(asked.map((each) => each.among ?? "none")).toEqual(["none", "none", 7, "none", "none"])
  }),
)
