// The box endpoint command's line: what it takes and refuses (the server's side is the box endpoint's laws).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { Args, argsOf } from "./box-endpoint.ts"
import { boxTokenOf } from "./box-endpoint/listen.ts"

describe("cmd/pool/box-endpoint.ts", () => {
  test("open, close and list read; a grant names its providers; anything else is a usage error", () => {
    expect(argsOf(["open", "row-1", "--session", "ses_a"])).toEqual(Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a" })))
    expect(argsOf(["open", "row-1", "--session", "ses_a", "--provider", "opencode-go"])).toEqual(
      Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a", providers: ["opencode-go"] })),
    )
    expect(argsOf(["open", "row-1", "--session", "ses_a", "--providers", "opencode-go,anthropic"])).toEqual(
      Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a", providers: ["opencode-go", "anthropic"] })),
    )
    expect(argsOf(["close", "row-1"])).toEqual(Option.some(Args.cases.Close.make({ box: "row-1" })))
    expect(argsOf(["list"])).toEqual(Option.some(Args.cases.List.make({})))
    for (const line of [[], ["open", "row-1"], ["open", "--session", "ses_a"], ["open", "row-1", "--session", "ses_a", "--providers", ","], ["open", "row-1", "--session", "ses_a", "--provider", "a", "--providers", "b"], ["close"], ["close", "a", "b"], ["list", "x"], ["lift"]])
      expect(argsOf(line)).toEqual(Option.none())
  })

  test("the box token rides each wire's own key header: Authorization Bearer, else Anthropic's x-api-key", () => {
    expect(boxTokenOf({ authorization: "Bearer bxt_a" })).toEqual(Option.some("Bearer bxt_a"))
    expect(boxTokenOf({ "x-api-key": "bxt_b" })).toEqual(Option.some("Bearer bxt_b"))
    expect(boxTokenOf({ authorization: "Bearer bxt_a", "x-api-key": "bxt_b" })).toEqual(Option.some("Bearer bxt_a"))
    expect(boxTokenOf({})).toEqual(Option.none())
  })
})
