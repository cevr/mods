// How a box's Codex request is prepared at home (cmd/pool/server.ts boxPath, host.ts `BoxPrepare`), before the pool places
// it on one of its ChatGPT logins and signs it there (host.ts `sign`: the login's bearer and `chatgpt-account-id`,
// the code a local request's `http.request` hook runs).
//
// A local Codex request is prepared by the fork's core OpenAI plugin (packages/core/src/plugin/provider/openai.ts), on
// OpenCode's own session request and provider settings, which a box's wire request never passes through: so the wire
// equivalent is kept here, each fact beside the fork text it mirrors (box-facts.ts `MIRRORED`). tests/pool-box-codex-shape.test.ts
// reads the linked fork and turns red when one of those texts changes, naming the fact to mirror again. The copy goes
// when the fork exports a wire-level preparer (state.md follow-up).
//
// Known differences from a local request: a box's comes over HTTP server-sent events, a local one over the WebSocket
// (openai.ts:406), and uncompressed, a local one zstd (openai.ts:409): a body past the backend's uncompressed limit is
// refused here by name, never sent.
import { Option, Schema } from "effect"
import type { BoxPrepare } from "../host.ts"
import { BETA_FEATURES, BODY_LIMIT, ORIGINATOR, OUTPUT_LIMIT, SESSION_HEADER } from "./box-facts.ts"

const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const decodeBody = Schema.decodeUnknownOption(Body)
const encodeBody = Schema.encodeSync(Body)

/** A box's Responses request as a local one leaves for ChatGPT, but its login and its transport. */
export const boxPrepare: BoxPrepare = ({ session, headers, body }) => {
  headers.set("originator", ORIGINATOR)
  headers.set(BETA_FEATURES.header, BETA_FEATURES.value)
  headers.set(SESSION_HEADER, session)
  const prepared = Option.match(Option.filter(decodeBody(new TextDecoder().decode(body)), (read) => Object.hasOwn(read, OUTPUT_LIMIT)), {
    onNone: () => body,
    onSome: (read) => new TextEncoder().encode(encodeBody(Object.fromEntries(Object.entries(read).filter(([key]) => key !== OUTPUT_LIMIT)))),
  })
  if (prepared.byteLength > BODY_LIMIT)
    return {
      kind: "refused",
      status: 413,
      type: "request_too_large",
      message: `the request body is ${prepared.byteLength} bytes; ChatGPT takes at most ${BODY_LIMIT} uncompressed, and the home endpoint sends a box's request uncompressed`,
    }
  return { kind: "prepared", body: prepared }
}
