// Law (wait-without-polling r2): a kernel call whose cell met a second look ends the turn: its result answers the
// cell's text marked `turnEnds: true`, the one value the host ends a turn on, even when the cell threw; any other
// call's result is as before.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { TURN_ENDS, TURN_ENDS_KEY, turnMark } from "@dotfiles/opencode-kernel/second-look"
import { resultOf } from "./server.ts"

const reply = (ok: boolean, text: string) => ({ ok, text, images: [] })
const ended = () => {
  const mark = turnMark()
  mark.ended = true
  return mark
}

describe("the kernel call's result", () => {
  it.effect("a cell that met a second look answers its text marked turnEnds: true, thrown or not", () =>
    Effect.gen(function* () {
      const thrown = yield* resultOf(reply(false, `Error: ${TURN_ENDS}`), { dropped: 1 }, ended())
      expect(thrown.content).toEqual([{ type: "text", text: `Error: ${TURN_ENDS}` }])
      expect(thrown.metadata).toEqual({ dropped: 1, [TURN_ENDS_KEY]: true })
      const caught = yield* resultOf(reply(true, "caught it"), {}, ended())
      expect(caught.metadata).toEqual({ [TURN_ENDS_KEY]: true })
    }),
  )

  it.effect("any other cell answers as before: its text, or its failure as an error", () =>
    Effect.gen(function* () {
      const ok = yield* resultOf(reply(true, "ok"), { dropped: 1 }, turnMark())
      expect(ok.content).toEqual([{ type: "text", text: "ok" }])
      expect(ok.metadata).toEqual({ dropped: 1 })
      const failed = yield* Effect.flip(resultOf(reply(false, "boom"), {}, turnMark()))
      expect(failed.message).toBe("boom")
    }),
  )
})
