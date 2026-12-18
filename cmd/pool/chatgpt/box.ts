// How a box's Codex request is shaped at home (cmd/pool/server.ts boxPath, host.ts `BoxShape`), before the pool places
// it on one of its ChatGPT logins and signs it there (host.ts `sign`: the login's bearer and `chatgpt-account-id`,
// the code a local request's `http.request` hook runs).
//
// A local Codex request is shaped by the fork's core OpenAI plugin (packages/core/src/plugin/provider/openai.ts), on
// OpenCode's own session request and provider settings, which a box's wire request never passes through: so the wire
// equivalent is kept here, each fact beside the fork text it mirrors (`MIRRORED`). tests/pool-box-codex-shape.test.ts
// reads the linked fork and turns red when one of those texts changes, naming the fact to mirror again. The copy goes
// when the fork exports a wire-level shaper (state.md follow-up).
//
// Known differences from a local request: a box's comes over HTTP server-sent events, a local one over the WebSocket
// (openai.ts:406), and uncompressed, a local one zstd (openai.ts:409): a body past the backend's uncompressed limit is
// refused here by name, never sent.
import { Option, Schema } from "effect"
import type { BoxShape } from "../host.ts"

/** The client a request names itself as (openai.ts:413, :479). */
export const ORIGINATOR = "opencode"
/** The beta features a local request asks for (openai.ts:414). */
export const BETA_FEATURES = { header: "x-codex-beta-features", value: "remote_compaction_v2" } as const
/** ChatGPT routes its prompt cache by this header: a session's affinity, so a box shares its home session's (openai.ts:481). */
export const SESSION_HEADER = "session-id"
/** The output limit a box's client asks for: the backend rejects one, so a local request never carries it (openai.ts:506-512). */
export const OUTPUT_LIMIT = "max_output_tokens"
/** The backend rejects an uncompressed body over about 1 MiB (openai.ts:408); a local request is zstd, a box's is not. */
export const BODY_LIMIT = 1_048_576

/** Each mirrored fact: the fork text that states it, in packages/core/src/plugin/provider/openai.ts. */
export const MIRRORED: ReadonlyArray<{ readonly fact: string; readonly forkText: string }> = [
  { fact: "originator", forkText: `originator: "${ORIGINATOR}"` },
  { fact: "originator on each request", forkText: `evt.headers.originator = "${ORIGINATOR}"` },
  { fact: "beta features", forkText: `"${BETA_FEATURES.header}": "${BETA_FEATURES.value}"` },
  { fact: "session-id is the session's affinity", forkText: `evt.headers["${SESSION_HEADER}"] = session ? SessionAffinity.get(session) : evt.sessionID` },
  { fact: "no output limit", forkText: "delete evt.options.maxTokens" },
  { fact: "the uncompressed body limit", forkText: "The ChatGPT backend rejects uncompressed bodies over ~1 MiB" },
]

const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const decodeBody = Schema.decodeUnknownOption(Body)
const encodeBody = Schema.encodeSync(Body)

/** A box's Responses request as a local one leaves for ChatGPT, but its login and its transport. */
export const boxShape: BoxShape = ({ session, headers, body }) => {
  headers.set("originator", ORIGINATOR)
  headers.set(BETA_FEATURES.header, BETA_FEATURES.value)
  headers.set(SESSION_HEADER, session)
  const shaped = Option.match(Option.filter(decodeBody(new TextDecoder().decode(body)), (read) => Object.hasOwn(read, OUTPUT_LIMIT)), {
    onNone: () => body,
    onSome: (read) => new TextEncoder().encode(encodeBody(Object.fromEntries(Object.entries(read).filter(([key]) => key !== OUTPUT_LIMIT)))),
  })
  if (shaped.byteLength > BODY_LIMIT)
    return {
      kind: "refused",
      status: 413,
      type: "request_too_large",
      message: `the request body is ${shaped.byteLength} bytes; ChatGPT takes at most ${BODY_LIMIT} uncompressed, and the home endpoint sends a box's request uncompressed`,
    }
  return { kind: "shaped", body: shaped }
}
