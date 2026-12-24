// A stand-in for the `queue` tool, whose calls the kernel takes as routine by its name (mods/kernel/routine.ts): it answers
// once the page it is given does, so a test holds a cell on a routine call for as long as it needs.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

export default Plugin.define({
  id: "fixture.held-queue",
  effect: (ctx) =>
    ctx.tool.transform((editor) => {
      editor.add({
        name: "queue",
        description: "Answers once `page` does.",
        input: Schema.Struct({ page: Schema.String }),
        options: { codemode: false },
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
