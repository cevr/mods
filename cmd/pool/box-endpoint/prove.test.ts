// The live prove's own reading (cmd/pool/box-endpoint/prove.ts): what a box's curl saw, the in-box leak scan, and the
// verdict a run of PASS/FAIL lines gives. The prove itself runs against a real box (not here); these are its readings.
import { describe, expect, test } from "bun:test"
import { boxAsk, leakScan, leaksOf, MARKER, readSeen, verdict } from "./prove-read.ts"

describe("cmd/pool/box-endpoint/prove-read.ts", () => {
  test("a curl the box ran: status, headers by lower-case name, body", () => {
    const out = "429\nHTTP/1.1 429 Too Many Requests\r\nRetry-After: 12\r\ncontent-type: application/json\r\n\r\n--body--\n{\"error\":{\"message\":\"held\"}}"
    expect(readSeen(0, out)).toEqual({ kind: "http", status: 429, headers: { "retry-after": "12", "content-type": "application/json" }, body: "{\"error\":{\"message\":\"held\"}}" })
  })
  test("nothing listening is the box's port answering nothing", () => {
    expect(readSeen(7, "000\n\n--body--\n")).toEqual({ kind: "nothing" })
    expect(readSeen(0, "000\n\n--body--\n")).toEqual({ kind: "nothing" })
  })
  test("an answer that never ends within the request's limit is a timeout, not an answer", () => {
    expect(readSeen(28, "200\nHTTP/1.1 200 OK\r\n\r\n--body--\nevent: message_start")).toEqual({ kind: "timeout" })
    expect(boxAsk({ url: "http://127.0.0.1:18080/v1/messages", key: { kind: "stdin" }, body: "{}" })).toContain("--max-time ")
  })
  test("the request script reads the token in the box and never carries one in its argv", () => {
    const own = boxAsk({ url: "http://127.0.0.1:18080/v1/anthropic/messages", key: { kind: "own", header: "x-api-key", file: "~/.config/opencode-box/token" }, body: "{}" })
    expect(own).toContain("$(cat ")
    expect(own).not.toMatch(/bxt_[0-9a-f]/)
    const given = boxAsk({ url: "http://127.0.0.1:18080/v1/openai/responses", key: { kind: "stdin" }, body: "{}" })
    expect(given).toContain("-H @-")
    const bearer = boxAsk({ url: "http://127.0.0.1:18080/v1/responses", key: { kind: "own", header: "authorization", file: "~/.config/opencode-box/token", scheme: "Bearer " }, body: "{}" })
    expect(bearer).toContain("'authorization' 'Bearer ' \"$(cat ~/.config/opencode-box/token)\"")
  })
  test("the leak scan never names the marker as itself, so it cannot find its own command", () => {
    const script = leakScan(MARKER)
    expect(script.includes(MARKER)).toBe(false)
    expect(leaksOf("env 0\nhome 0\nps 0\n")).toEqual({ env: 0, home: 0, ps: 0 })
    expect(leaksOf("env 1\nhome 2\nps 0\n")).toEqual({ env: 1, home: 2, ps: 0 })
  })
  test("the verdict: one line per item, non-zero on any FAIL or on no item at all", () => {
    expect(verdict([{ item: "1", pass: true, detail: "ok" }, { item: "2", pass: true, detail: "ok" }])).toEqual({ lines: ["PASS 1 ok", "PASS 2 ok"], code: 0 })
    expect(verdict([{ item: "1", pass: true, detail: "ok" }, { item: "2", pass: false, detail: "seen 200" }]).code).toBe(1)
    expect(verdict([]).code).toBe(1)
  })
})
