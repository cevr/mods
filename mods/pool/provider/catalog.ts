// Every provider's data in one place: the provider list, the host's defaults,
// and the wire's tables. It is the one provider data a core file may import
// (core-law.ts holds that): its path names no provider, and it carries only
// what the domain's shapes say. Each provider's part is its own folder's
// data.ts; this file only joins them, and the code that runs in the pool's
// Layer reads the bound providers (service.ts `Providers`) instead.
import type { Defaults } from "./domain.ts"
import * as anthropic from "../anthropic/data.ts"
import * as antigravity from "../antigravity/data.ts"
import * as chatgpt from "../chatgpt/data.ts"
import * as go from "../go/data.ts"

/** Every provider this build knows, in the order it was added. */
export const PROVIDERS = [anthropic.PROVIDER, chatgpt.PROVIDER, antigravity.PROVIDER, go.PROVIDER]

/** What the host's configuration holds beyond the bindings. */
export const DEFAULTS: Defaults = {
  integration: "anthropic",
  spill: [{ from: anthropic.PROVIDER.id, to: chatgpt.PROVIDER.id }],
}

/** The status method of each reporting provider, under its id. */
export const REPORT_METHODS = { [antigravity.PROVIDER.id]: antigravity.REPORT }

/** The fleet report's field of each reporting provider, under its id. */
export const REPORT_FIELDS = { [antigravity.PROVIDER.id]: antigravity.FIELD }

/** The owner's own options of each provider that has them, under its id. */
export const OPTION_FIELDS = { [antigravity.PROVIDER.id]: antigravity.OPTION }
