// The composition root's host list is the catalog's: each provider once, in its
// order, with a sign-in exactly where its data says one (service.ts `hostFlaws`).
import { expect, test } from "bun:test"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { hostFlaws } from "@dotfiles/opencode-pool/provider/service"
import type { Ctx, Line, Prompter, ToolSpec } from "./host.ts"
import { HOSTS } from "./hosts.ts"

test("the host list is the catalog's providers, each once and in order, signing in where its data says", () => {
  expect(hostFlaws<Ctx, ToolSpec, Line, Prompter, never, unknown>(HOSTS, PROVIDERS)).toEqual([])
})
