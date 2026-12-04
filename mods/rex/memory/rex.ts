// Rex in memory, for the model's tests: sessions of labeled blocks, ids that
// grow as Rex's UUIDv7 ids do, and a pause before each call's answer that the
// test chooses, so calls running at once interleave the way it wants.
import { Effect, Layer, Option, Ref } from "effect"
import { Rex, RexFailed } from "../service.ts"
import type { Block } from "../showcase.ts"

/** A block in memory: its id, label and session. */
export interface Held extends Block {
  readonly session: string
  /** The program a split started in it; none for a block the world began with. */
  readonly command?: ReadonlyArray<string>
  /** Whether its program has ended, the pane left open showing it exited. */
  readonly exited?: boolean
}

/** The memory Rex's state: every block, and the last id it gave. */
export interface World {
  readonly blocks: ReadonlyArray<Held>
  readonly last: number
}

/** A block id that sorts after every earlier one, like Rex's UUIDv7 ids. */
export const blockId = (n: number) => `block:${n.toString().padStart(8, "0")}`

/** A world with these blocks, numbered in order. */
export const world = (blocks: ReadonlyArray<Omit<Held, "id">>): World => ({
  blocks: blocks.map((block, at) => ({ ...block, id: blockId(at + 1) })),
  last: blocks.length,
})

/** The session `named` means in `now`: a held block's full id means that block's session, as Rex 1.0 resolves it; anything else is itself. */
const sessionOf = (now: World, named: string): string => Option.getOrElse(Option.map(Option.fromNullishOr(now.blocks.find((held) => held.id === named)), (held) => held.session), () => named)

/**
 * The Rex over `state`. `pause()` is how many times a call yields before it
 * reads or changes the world; a split beside a block that is not in the
 * session fails, as Rex refuses it; a block gone or exited runs nothing. A
 * session may be named by a held block's full id, as Rex 1.0 allows.
 */
export const layer = (state: Ref.Ref<World>, pause: () => number = () => 0) => {
  const wait = Effect.suspend(() => Effect.forEach(Array.from({ length: Math.max(0, pause()) }), () => Effect.yieldNow, { discard: true }))
  return Layer.succeed(
    Rex,
    Rex.of({
      blocks: Effect.fn("MemoryRex.blocks")(function* (session: string) {
        yield* wait
        const now = yield* Ref.get(state)
        const named = sessionOf(now, session)
        return now.blocks.filter((block) => block.session === named).map(({ id, label }) => ({ id, label }))
      }),
      split: Effect.fn("MemoryRex.split")(function* (split) {
        yield* wait
        const now = yield* Ref.get(state)
        const session = sessionOf(now, split.session)
        if (!now.blocks.some((block) => block.session === session && block.id === split.beside))
          return yield* new RexFailed({ command: "split", message: `no block ${split.beside} in ${split.session}` })
        const id = blockId(now.last + 1)
        yield* Ref.set(state, { blocks: [...now.blocks, { id, label: split.label, session, command: split.command }], last: now.last + 1 })
        return id
      }),
      close: Effect.fn("MemoryRex.close")(function* (session: string, block: string) {
        yield* wait
        yield* Ref.update(state, (now) => {
          const named = sessionOf(now, session)
          return { ...now, blocks: now.blocks.filter((held) => !(held.session === named && held.id === block)) }
        })
      }),
      running: Effect.fn("MemoryRex.running")(function* (session: string, block: string) {
        yield* wait
        const now = yield* Ref.get(state)
        const named = sessionOf(now, session)
        return now.blocks.some((held) => held.session === named && held.id === block && held.exited !== true)
      }),
    }),
  )
}
