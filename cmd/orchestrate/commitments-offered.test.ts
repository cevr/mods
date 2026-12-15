// The law: an install changes no byte of what a running session is offered. commitments and follow_up are offered
// (name, description, input JSON Schema as the host builds it) byte for byte as mods 6d5f9bce offered them
// (commitments-offered-6d5f9bce.fixture.json). Tool definitions open the cached prefix, so a change here rewrites every
// live session's cache at its first request after an install: change one only on purpose, and refresh the fixture with it.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { COMMITMENTS, COMMITMENTS_DESCRIPTION, CommitmentsInput, FOLLOW_UP, FOLLOW_UP_DESCRIPTION, FollowUpInput } from "@dotfiles/opencode-orchestrate/commitments-tool"
import INSTALLED from "./commitments-offered-6d5f9bce.fixture.json"

const def = (name: string, description: string, input: Schema.Top) => ({ name, description, input: Schema.toJsonSchemaDocument(input, { onExcessProperty: "error" }) })
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

describe("what a running session is offered", () => {
  test("commitments and follow_up are byte-identical to 6d5f9bce's", () => {
    const now = [def(COMMITMENTS, COMMITMENTS_DESCRIPTION, CommitmentsInput), def(FOLLOW_UP, FOLLOW_UP_DESCRIPTION, FollowUpInput)]
    for (const [at, offered] of now.entries()) expect(text(offered)).toBe(text(INSTALLED.tools[at]))
  })
})
