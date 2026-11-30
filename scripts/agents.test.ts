// The agents.json this repo ships (written by scripts/agents.ts from the orchestrate skill, which lives in dotfiles)
// decodes with the schema the plugin loads it by.
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Generated } from "../mods/orchestrate/role.ts"
import written from "../mods/orchestrate/agents.json"

test("the shipped agents.json decodes", () => {
  expect(() => Schema.decodeUnknownSync(Generated)(written)).not.toThrow()
})
