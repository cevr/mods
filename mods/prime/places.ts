// Where each message of a transcript stands, kept until the transcript gains, loses or moves one: a row that asks for
// its own message's place walks no list.
import { Option } from "effect"
import { keepOf, kept } from "./keep.ts"

type Placed = { readonly id: string }

/** Each message's place by its id. Newest first, so of two with one id the first is set last, as a search from the start finds it. */
export const placesAmong = (messages: ReadonlyArray<Placed>): ReadonlyMap<string, number> => new Map(messages.map((message, at) => [message.id, at] as const).toReversed())
const placesIn = kept(placesAmong)

/** Finds a message's place among `messages`, as `findIndex` gives it: -1 when they do not hold it. */
export const placesOf = (messages: ReadonlyArray<Placed>) => {
  const places = placesIn(messages, keepOf(messages))
  return (messageID: string): number => Option.getOrElse(Option.fromUndefinedOr(places.get(messageID)), () => -1)
}

/** The place of message `messageID` among `messages` (`placesOf`). */
export const placeOf = (messages: ReadonlyArray<Placed>, messageID: string): number => placesOf(messages)(messageID)
