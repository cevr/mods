/**
 * The end of a hold a plugin put a child's turn under: a plugin that runs the child's turns itself (an external agent,
 * the acp-agent mod's agy worker) holds its Step through the host's hold, which the host shows as the Step held
 * (`session.retry.scheduled`, route.deferred) and ends only when it starts the Step's next attempt. An external
 * agent's turn has no next attempt: once its hold ends (early, on a wake, or at its until) the plugin leaves the time
 * it ended in the session's metadata under `HOLD_ENDED_KEY`, and the child's observation reads the hold as over
 * (kernel child-lifecycle `markEndsHold`).
 */
import { Option, Schema } from "effect"

export const HOLD_ENDED_KEY = "childHoldEnded"

const Marked = Schema.Struct({ [HOLD_ENDED_KEY]: Schema.Finite })
const decodeMarked = Schema.decodeUnknownOption(Marked)

/** When the plugin's last hold of the child ended, as the session's metadata holds it. */
export const holdEndedOf = (metadata?: { readonly [HOLD_ENDED_KEY]?: Schema.Json }): Option.Option<number> => Option.map(decodeMarked(metadata), (marked) => marked[HOLD_ENDED_KEY])
