// A host tool with no limit of its own, for a scenario or a test only: its call stays open until the page it is given
// answers, so what the kernel does with a held call never rests on which of the host's own tools happens to hang.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

export default Plugin.define({
  id: "fixture.held-call",
  effect: (ctx) =>
    ctx.tool.transform((editor) => {
      editor.add({
        name: "held_call",
        description: "Answers once `page` does.",
        input: Schema.Struct({ page: Schema.String }),
        execute: ({ page }) =>
          HttpClient.get(page).pipe(
            Effect.flatMap((response) => response.text),
            Effect.map((text) => ({ content: [{ type: "text" as const, text }] })),
            Effect.mapError((error) => new Tool.Error({ message: String(error) })),
            Effect.provide(FetchHttpClient.layer),
          ),
      })
    }),
})
