// A scratch role for tests/cache-lifetime-restart.test.ts (testbeds/cache-role): the implementor agent, primary and the default, with its
// own cache lifetime (`request.settings.cacheTTL`) as cmd/orchestrate gives a role its five minutes, but short, so its
// cache mark is past its keep window within the test.
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

export default Plugin.define({
  id: "dotfiles-opencode.test-cache-role",
  effect: (ctx) =>
    ctx.agent.transform((editor) => {
      editor.update("implementor", (item) => {
        item.mode = "primary"
        item.request.settings.cacheTTL = "3s"
      })
      editor.default("implementor")
    }).pipe(Effect.asVoid),
})
