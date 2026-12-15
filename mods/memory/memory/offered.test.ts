// The law: an install changes no byte of what a running session is offered. memory_save, memory_search, memory_forget
// and sessions_read are offered (name, description, input JSON Schema as the host builds it) byte for byte as the
// installed build 6fecc6b4 offered them (../sqlite/tools-6fecc6b4.fixture.json). Tool definitions open the cached
// prefix, so a change here rewrites every live session's cache at its first request after an install: change one only
// on purpose, and refresh the fixture with it.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { FORGET, FORGET_DESCRIPTION, ForgetInput, SAVE, SAVE_DESCRIPTION, SaveInput, SEARCH, SEARCH_DESCRIPTION, SearchInput } from "../notebook.ts"
import { READ_DESCRIPTION, ReadInput, SESSIONS_READ } from "../recall.ts"
import INSTALLED from "../sqlite/tools-6fecc6b4.fixture.json"

const def = (name: string, description: string, input: Schema.Top) => ({ name, description, input: Schema.toJsonSchemaDocument(input, { onExcessProperty: "error" }) })
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

describe("what a running session is offered", () => {
  test("the memory tools and sessions_read are byte-identical to the installed build's", () => {
    const now = [def(SAVE, SAVE_DESCRIPTION, SaveInput), def(SEARCH, SEARCH_DESCRIPTION, SearchInput), def(FORGET, FORGET_DESCRIPTION, ForgetInput), def(SESSIONS_READ, READ_DESCRIPTION, ReadInput)]
    for (const [at, offered] of now.entries()) expect(text(offered)).toBe(text(INSTALLED.tools[at]))
  })
})
