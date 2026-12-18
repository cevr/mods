// A box's Codex request shaped at home as a local one leaves (box.ts): the client name, the beta features, the session
// header ChatGPT routes its prompt cache by, no output limit; a body past the backend's uncompressed limit refused by
// name. The fork facts it mirrors are held by tests/pool-box-codex-shape.test.ts.
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { BETA_FEATURES, BODY_LIMIT, boxShape, ORIGINATOR, OUTPUT_LIMIT, SESSION_HEADER } from "./box.ts"

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const read = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const bytes = (value: Schema.Json) => new TextEncoder().encode(json(value))

describe("cmd/pool/chatgpt/box.ts", () => {
  test("headers a local request carries beside its login; the box's session routes the cache; no output limit", () => {
    const headers = new Headers({ accept: "text/event-stream" })
    const shaped = boxShape({ session: "ses_home", headers, body: bytes({ model: "gpt-6.1-sol", stream: true, [OUTPUT_LIMIT]: 32_000, input: [] }) })
    if (shaped.kind !== "shaped") throw new Error(`refused: ${shaped.message}`)
    expect(headers.get("originator")).toBe(ORIGINATOR)
    expect(headers.get(BETA_FEATURES.header)).toBe(BETA_FEATURES.value)
    expect(headers.get(SESSION_HEADER)).toBe("ses_home")
    expect(headers.get("accept")).toBe("text/event-stream")
    expect(headers.has("authorization")).toBe(false)
    expect(read(new TextDecoder().decode(shaped.body))).toEqual({ model: "gpt-6.1-sol", stream: true, input: [] })
  })
  test("a body without an output limit passes as the box sent it, byte for byte", () => {
    const body = new TextEncoder().encode('{"model":"gpt-6.1-sol",  "input":[]}')
    expect(boxShape({ session: "ses_home", headers: new Headers(), body })).toEqual({ kind: "shaped", body })
  })
  test("a body past the uncompressed limit is refused, naming the limit, and nothing is sent", () => {
    const shaped = boxShape({ session: "ses_home", headers: new Headers(), body: bytes({ model: "gpt-6.1-sol", input: [{ role: "user", content: "x".repeat(BODY_LIMIT) }] }) })
    expect(shaped).toMatchObject({ kind: "refused", status: 413, type: "request_too_large" })
    if (shaped.kind === "refused") expect(shaped.message).toContain(String(BODY_LIMIT))
  })
})
