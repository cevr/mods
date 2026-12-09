// Claude's refusals in the pool's terms: the mapping every provider shares (provider/refusal.ts), a limit's reach read
// from Anthropic's unified headers (limit.ts `refusalScope`). Claude answers no region refusal the pool knows.
import { presentRefusal } from "../provider/refusal.ts"
import { refusalScope } from "./limit.ts"

export const refusal = presentRefusal(refusalScope)
