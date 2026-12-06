// The composition root's host list is the catalog's: each provider once, in its
// order, with a sign-in exactly where its data says one (service.ts `hostFlaws`).
import { expect, test } from "bun:test"
import { Integration } from "@opencode/plugin/effect"
import { Array as Arr, Option } from "effect"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { hostFlaws } from "@dotfiles/opencode-pool/provider/service"
import type { Ctx, Line, Prompter, ToolSpec } from "./host.ts"
import { HOSTS } from "./hosts.ts"

test("the host list is the catalog's providers, each once and in order, signing in where its data says", () => {
  expect(hostFlaws<Ctx, ToolSpec, Line, Prompter, never, unknown>(HOSTS, PROVIDERS)).toEqual([])
})

test("a key-signing host writes the chosen key in place onto bearer, x-api-key, and x-goog-api-key headers", () => {
  const goSide = Arr.findFirst(HOSTS, (side) => side.provider.login === "key")
  expect(Option.exists(goSide, (side) => "sign" in side)).toBe(true)
  if (Option.isNone(goSide) || !("sign" in goSide.value)) return
  const sign = goSide.value.sign

  const keyCred = { type: "key", key: "synthetic-key-b" } as const
  const bearer = new Request("http://127.0.0.1:1/v1/chat/completions", { headers: { authorization: "Bearer synthetic-key-a" } })
  expect(sign(bearer, keyCred)).toBe(true)
  expect(bearer.headers.get("authorization")).toBe("Bearer synthetic-key-b")

  const xApiKey = new Request("http://127.0.0.1:1/v1/messages", { headers: { "x-api-key": "synthetic-key-a" } })
  expect(sign(xApiKey, keyCred)).toBe(true)
  expect(xApiKey.headers.get("x-api-key")).toBe("synthetic-key-b")
  expect(xApiKey.headers.get("authorization")).toBeNull()

  const xGoogKey = new Request("http://127.0.0.1:1/v1/models", { headers: { "x-goog-api-key": "synthetic-key-a" } })
  expect(sign(xGoogKey, keyCred)).toBe(true)
  expect(xGoogKey.headers.get("x-goog-api-key")).toBe("synthetic-key-b")
  expect(xGoogKey.headers.get("authorization")).toBeNull()

  const oauthCred = { type: "oauth", methodID: Integration.MethodID.make("m"), access: "tok", refresh: "ref", expires: 1 } as const
  expect(sign(bearer, oauthCred)).toBe(false)
})
