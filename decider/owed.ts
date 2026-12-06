// What the owner owes: an answer that work waits on. An ask is owed from the moment it is asked while anything waits on
// it (`blocks`, filled by the caller from the queue items and commitments that name it, never typed by the model); it
// comes due again REASK_MS after it was last put to the owner, is never due during the rest, and closes only by an
// answer or a withdrawal that says why: the cap, a dismissal and a later ask do not close it. A thing that waits on the
// owner and names no open ask is stranded. Pure: the clock and the rest come in as facts.

import { Order, Schema } from "effect"

/** How long an owed ask waits for an answer before it is put to the owner again. */
export const REASK_MS = 24 * 3_600_000

/** An open ask to the owner, as the questions plugin holds it, with what waits on it. Times are epoch ms. */
export interface Ask {
  readonly id: string
  readonly prompt: string
  /** What the asker goes on with meanwhile. */
  readonly assume: string
  /** When it was first asked; asking again keeps it. */
  readonly askedAt: number
  /** When it was last put to the owner. */
  readonly lastAskedAt: number
  /** How many times it has been put to the owner. */
  readonly asks: number
  /** The ids of the things that wait on it; none means its assumption lets the work go on. */
  readonly blocks: ReadonlyArray<string>
  /** Where it was asked: `<host>:<session>/<message>`. */
  readonly refs: ReadonlyArray<string>
}

/** An owed ask as the owner and the asker see it: since when, what it blocks, and whether it is due to be asked again. */
export interface Owed {
  readonly id: string
  readonly prompt: string
  readonly askedAt: number
  readonly asks: number
  readonly blocks: ReadonlyArray<string>
  readonly askAgainAt: number
  readonly due: boolean
}

/** How an ask would close: answered, withdrawn saying why, dropped past the cap, dismissed, or replaced by a later ask. */
export const Closing = Schema.Union([
  Schema.TaggedStruct("answered", { answer: Schema.String }),
  Schema.TaggedStruct("withdrawn", { why: Schema.String }),
  Schema.TaggedStruct("capped", {}),
  Schema.TaggedStruct("dismissed", {}),
  Schema.TaggedStruct("superseded", { by: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type Closing = typeof Closing.Type

/** A thing that waits on the owner, and the asks it names. */
export interface Waiting {
  readonly id: string
  readonly title: string
  readonly on: ReadonlyArray<string>
}

const byId = Order.mapInput(Order.String, (each: { readonly id: string }) => each.id)

/** Whether work waits on `ask`. */
const isOwed = (ask: Ask) => ask.blocks.length > 0

/**
 * Every open ask that work waits on, by id, the moment it is asked included: when it is next due (REASK_MS after it was
 * last put to the owner) and whether it is due now. During the rest each stays listed and none is due.
 */
export const owedOf = (asks: ReadonlyArray<Ask>, facts: { readonly now: number; readonly resting: boolean }): ReadonlyArray<Owed> =>
  asks
    .values()
    .filter(isOwed)
    .map((ask): Owed => {
      const askAgainAt = ask.lastAskedAt + REASK_MS
      return { id: ask.id, prompt: ask.prompt, askedAt: ask.askedAt, asks: ask.asks, blocks: ask.blocks, askAgainAt, due: !facts.resting && facts.now >= askAgainAt }
    })
    .toArray()
    .toSorted(byId)

/** `ask` put to the owner again at `now`: counted, next due from now; the first ask's time stays. */
export const reasked = (ask: Ask, now: number): Ask => ({ ...ask, lastAskedAt: now, asks: ask.asks + 1 })

/**
 * Whether `how` closes `ask`. An owed ask closes only by an answer or by a withdrawal that says why; an ask no work
 * waits on closes any way it does today.
 */
export const closes = (ask: Ask, how: Closing): boolean =>
  !isOwed(ask) ||
  Closing.match(how, {
    answered: () => true,
    withdrawn: (withdrawal) => withdrawal.why.trim() !== "",
    capped: () => false,
    dismissed: () => false,
    superseded: () => false,
  })

/** The things that wait on the owner and name no open ask among `asks`, by id. */
export const strandedOf = (waiting: ReadonlyArray<Waiting>, asks: ReadonlyArray<Ask>): ReadonlyArray<Waiting> => {
  const open = new Set(asks.map((ask) => ask.id))
  return waiting.filter((thing) => !thing.on.some((id) => open.has(id))).toSorted(byId)
}
