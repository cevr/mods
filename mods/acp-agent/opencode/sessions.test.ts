// The host's own session messages, as a turn reads them: a user's task and a notice carry their own text, and a reply
// carries its text parts, which is the worker's answer a turn resumed after a restart answers with (model.ts
// decideIn). The host's context is the only part of it a turn reads here.
import { LETTER_SOURCE } from "@dotfiles/opencode-wake/handle"
import { describe, expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { effectTest, platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { RESTART_NOTICE, Sessions } from "../service.ts"
import * as OpenCodeSessions from "./sessions.ts"

/** The host with only `context` (answering `messages`): what its own session store says, as far as a turn reads it. */
const host = <E>(context: Effect.Effect<ReadonlyArray<unknown>, E>): Plugin.Context => {
  const session = Object.assign(Object.create(null), { context: () => context })
  return Object.assign(Object.create(null), { session })
}

/** A session's messages as the adapter reads them, through the layer over that host. */
const read = <E>(context: Effect.Effect<ReadonlyArray<unknown>, E>) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(OpenCodeSessions.layer(host(context)))
    return yield* Context.get(services, Sessions).messages("ses_kid")
  }).pipe(Effect.scoped)

/** A host message as the API's context answers it: its kind, and either its own text or a reply's content parts. */
type Parts = ReadonlyArray<{ readonly type: string; readonly text?: string }>
const message = (type: string, extra: { readonly text?: string; readonly content?: Parts; readonly finish?: string; readonly metadata?: { readonly notice?: unknown; readonly source?: unknown } } = {}) => ({ id: "msg_x", type, ...extra })

describe("the host's session messages as a turn reads them", () => {
  effectTest(
    "a reply carries its text parts (the answer a restart keeps) and its finish when its step ended, a user's task and a notice carry their own text, a host notice its kind, the handle registry's letter that it is one, and a kind with none carries none",
    Effect.gen(function* () {
      const messages = yield* read(
        Effect.succeed([
          message("user", { text: "fix the failing test" }),
          message("model-switched"),
          message("assistant", { content: [{ type: "reasoning", text: "The cell will do it; run it." }, { type: "tool" }, { type: "text", text: "cell said: KEPT_7" }, { type: "text", text: "and done" }], finish: "stop" }),
          message("user", { text: "and the next" }),
          message("assistant", { content: [{ type: "text", text: "cut after these words" }] }),
          message("synthetic", { text: '<background-result kind="shell" id="sh_1" state="completed">ok</background-result>' }),
          message("synthetic", { text: "The server restarted while you were working.", metadata: { notice: "restart" } }),
          message("synthetic", { text: "odd", metadata: { notice: 7, source: 7 } }),
          message("synthetic", { text: "1 handle settled.", metadata: { source: LETTER_SOURCE } }),
          message("idle"),
        ]),
      )
      expect(Option.getOrElse(messages, () => [])).toEqual([
        { type: "user", text: "fix the failing test" },
        { type: "model-switched" },
        { type: "assistant", text: "cell said: KEPT_7\nand done", finish: "stop" },
        { type: "user", text: "and the next" },
        { type: "assistant", text: "cut after these words" },
        { type: "synthetic", text: '<background-result kind="shell" id="sh_1" state="completed">ok</background-result>' },
        { type: "synthetic", text: "The server restarted while you were working.", notice: "restart" },
        { type: "synthetic", text: "odd" },
        { type: "synthetic", text: "1 handle settled.", ended: true },
        { type: "idle" },
      ])
    }),
    hangGuard("in-memory"),
  )

  effectTest(
    "a host that does not answer its context leaves the turn to its prompt",
    Effect.gen(function* () {
      expect(yield* read(Effect.fail("no context here"))).toEqual(Option.none())
    }),
    hangGuard("in-memory"),
  )

  // The restart notice's kind is the fork's own: its restart.ts publishes the notice with that metadata. Read from the
  // fork checkout OPENCODE_DEV names (the lanes' and the land's); registered only with one.
  Option.map(Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV), (fork) =>
      platformTest(
        "RESTART_NOTICE is the kind the fork's restart notice carries (OPENCODE_DEV)",
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const source = yield* fs.readFileString(fork + "/packages/core/src/session/execution/restart.ts")
          expect(source).toContain("The server restarted while you were working.")
          expect(source).toContain('metadata: { notice: "' + RESTART_NOTICE + '" }')
        }),
        hangGuard("in-memory"),
      ),
  )
})
