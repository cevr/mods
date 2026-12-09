// Each provider's refusal reader on the host seam (host.ts `refusal`): its wire answers in the pool's terms. Every
// provider keeps the mapping it had before the seam; only OpenCode Go reads a region refusal (403 `RegionError`).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Refusal } from "@dotfiles/opencode-pool/quota"
import { HOSTS } from "./hosts.ts"

const none = () => "none"
const answer = (status: number, errorType = Option.none<string>(), headers: Record<string, string> = {}) => ({
  status,
  errorType,
  header: (name: string) => Option.fromUndefinedOr(headers[name]),
})
const tags = (side: (typeof HOSTS)[number]) =>
  [
    answer(401),
    answer(429),
    answer(403),
    answer(400, Option.some("permission_error")),
    answer(400, Option.some("invalid_request_error")),
    answer(404),
    answer(403, Option.some("RegionError")),
  ].map((each) => side.refusal(each))

describe("each provider's refusal reader", () => {
  test("Claude, ChatGPT and Antigravity map as before the seam: a sign-in, a limit, the login's refusal of the model, else unrecognised", () => {
    for (const side of HOSTS.filter((each) => each.provider.id !== "go"))
      expect([side.provider.id, tags(side).map((refusal) => refusal._tag)]).toEqual([
        side.provider.id, ["SignIn", "Limit", "Forbidden", "Forbidden", "Unrecognised", "Unrecognised", "Forbidden"],
      ])
  })

  test("OpenCode Go reads its 403 RegionError as the host's region, and the rest as before", () => {
    const go = HOSTS.filter((each) => each.provider.id === "go")
    expect(go.map((side) => tags(side).map((refusal) => refusal._tag))).toEqual([["SignIn", "Limit", "Forbidden", "Forbidden", "Unrecognised", "Unrecognised", "Region"]])
  })

  test("a limit's reach: Claude reads its unified headers; the others hold the model alone on a 429", () => {
    const reach = (side: (typeof HOSTS)[number], headers: Record<string, string>) =>
      Refusal.match(side.refusal(answer(429, Option.none(), headers)), {
        Limit: ({ scope }) => scope, SignIn: none, Forbidden: none, Region: none, Unrecognised: none,
      })
    const rejected = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-utilization": "1" }
    expect(HOSTS.map((side) => [side.provider.id, reach(side, {}), reach(side, rejected)])).toEqual(
      [["anthropic", "model", "account"], ["chatgpt", "model", "model"], ["antigravity", "model", "model"], ["go", "model", "model"]],
    )
  })
})
