// OpenCode Go's refusals: the mapping every provider shares (provider/refusal.ts), and one of its own: a 403 whose
// error type is `RegionError` is the host's region, not the login's, so the model is unavailable from this host on
// every login and no login or wait changes it.
import { Option } from "effect"
import { Refusal } from "../quota.ts"
import { byStatus, presentRefusal, type WireAnswer } from "../provider/refusal.ts"

/** The error type Go answers a model it serves nowhere from this host's region with. */
export const REGION_ERROR = "RegionError"

export const refusal = (answer: WireAnswer): Refusal =>
  Option.match(Option.filter(answer.errorType, (type) => answer.status === 403 && type === REGION_ERROR), {
    onSome: () => Refusal.cases.Region.make({}),
    onNone: () => presentRefusal(byStatus)(answer),
  })
