// How a Claude grant's reset kind is told, by Claude Code's rule: the provider's
// own reading of a grant, moved here so the core names no provider (quota.ts).
import type { ResetKind } from "../provider/domain.ts"

/** A Claude grant's kind by Claude Code's rule: `fable` when it gives back to the weekly window, else its `type`, else by what it clears. */
export const grantKind = (grant: { readonly clears: ReadonlyArray<string>; readonly type?: unknown; readonly givesBack: boolean }): ResetKind => {
  if (grant.givesBack) return "fable"
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") return grant.type
  const session = grant.clears.includes("five_hour")
  const other = grant.clears.some((name) => name !== "five_hour")
  if (session && !other) return "session"
  if (other && !session) return "weekly"
  return "full"
}
