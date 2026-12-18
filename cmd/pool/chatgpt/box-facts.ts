// The facts of a local Codex request that the home's preparing of a box's request mirrors (box.ts), each beside the fork
// text that states it in packages/core/src/plugin/provider/openai.ts. Nothing imported: tests/pool-box-codex-shape.test.ts
// reads them beside the linked fork without type-checking the pool.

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
