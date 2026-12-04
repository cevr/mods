// Why a Claude response refused a request: the reader of the account's own
// rejected window, moved here so the core names no provider (quota.ts). Row 3
// makes this the one refusal reader.
import { Match, Option } from "effect"
import type { RefusalScope } from "../quota.ts"

/** The account windows a plan refusal names (`anthropic-ratelimit-unified-representative-claim`), by their header name. */
const ACCOUNT_CLAIMS = new Map([["five_hour", "5h"], ["seven_day", "7d"]])

/**
 * What a refused response holds, from its status and headers (`header`: one by name, none when absent): a 401 the
 * login; a 429 that reports the account's status (Anthropic's unified headers) the login only when that status is
 * `rejected` on the account's own window (its claim the five-hour or weekly window, that window not read under 100%
 * in the same headers); any other such 429 (a per-model or per-minute limit, a model's own window) the request's model
 * on that login alone, and so does a 429 with no account status at all, whatever other headers it carries: only the
 * account's own rejected window holds the login (workbox, 2026-11-29). A plan limit the headers miss still holds the
 * login through the account's reading, which the pool takes before the refusal.
 */
export const refusalScope = (status: number, header: (name: string) => Option.Option<string>): RefusalScope => {
  const unified = header("anthropic-ratelimit-unified-status")
  if (status !== 429) return "account"
  if (!Option.contains(unified, "rejected")) return "model"
  const window = Option.flatMap(header("anthropic-ratelimit-unified-representative-claim"), (claim) => Option.fromUndefinedOr(ACCOUNT_CLAIMS.get(claim)))
  if (Option.isNone(window)) return "model"
  const room = Option.exists(header(`anthropic-ratelimit-unified-${window.value}-utilization`), (text) => Number.isFinite(Number(text)) && Number(text) < 1)
  return Match.value(room).pipe(Match.when(true, (): RefusalScope => "model"), Match.orElse((): RefusalScope => "account"))
}
