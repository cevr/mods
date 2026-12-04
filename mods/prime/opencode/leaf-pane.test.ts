// LeafPane on the memory Rex (mods/rex/memory/rex.ts), never a real one: in a
// Rex pane it splits a pane beside the TUI's block running `leaf <argv>`;
// outside one it refuses with NoPane and splits nothing; a split Rex refuses
// is OpenFailed with Rex's words. And which messages the open-link list reads.
import { expect, test } from "bun:test"
import * as MemoryRex from "@dotfiles/opencode-rex/memory/rex"
import { Effect, Layer, Option, Ref, Result } from "effect"
import * as Seed from "../../../sim/seed.ts"
import { LeafPane, layer } from "./leaf-pane.ts"
import { visibleMessages } from "./links.ts"

const env = (vars: Readonly<Record<string, string>>) => (name: string) => Option.fromNullishOr(vars[name])

/** A press's open on a memory Rex holding one shell block, under the TUI variables `vars`: how it ended, and the blocks after. */
const opened = (vars: Readonly<Record<string, string>>) => {
  const state = Ref.makeUnsafe(MemoryRex.world([{ session: "s", label: "shell" }]))
  return Effect.gen(function* () {
    const pane = yield* LeafPane
    const result = yield* Effect.result(pane.open(["open", "/w/a.md"], "/w"))
    const ended = Result.match(result, { onSuccess: () => "opened", onFailure: (failure) => failure._tag })
    return { ended, blocks: (yield* Ref.get(state)).blocks.map((block) => [block.label, Option.getOrElse(Option.fromNullishOr(block.command), () => [])]) }
  }).pipe(Effect.provide(layer(env(vars)).pipe(Layer.provide(MemoryRex.layer(state)))))
}

Seed.simulationTest(
  "in a Rex pane, Leaf opens in a pane split off beside it; outside one, nothing opens; a refused split says Rex's words",
  Effect.gen(function* () {
    expect(yield* opened({ REX_SESSION: "s", REX_BLOCK: MemoryRex.blockId(1) })).toEqual({ ended: "opened", blocks: [["shell", []], ["leaf", ["leaf", "open", "/w/a.md"]]] })
    expect(yield* opened({})).toEqual({ ended: "NoPane", blocks: [["shell", []]] })
    expect(yield* opened({ REX_SESSION: "s", REX_BLOCK: "block:gone" })).toEqual({ ended: "OpenFailed", blocks: [["shell", []]] })
  }),
)

test("the messages on screen: the one the top row is in, and those starting below it within the height", () => {
  const rows = [
    { messageID: "a", row: -30 },
    { messageID: "b", row: -4 },
    { messageID: "c", row: 10 },
    { messageID: "d", row: 50 },
  ]
  expect(visibleMessages(rows, 40)).toEqual(["b", "c"])
  expect(visibleMessages([], 40)).toEqual([])
})
