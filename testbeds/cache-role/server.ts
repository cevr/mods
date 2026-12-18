// A scratch role for tests/cache-lifetime-restart.test.ts (testbeds/cache-role): the implementor agent, primary and
// the default, with its own cache lifetime (`request.settings.cacheTTL`) as cmd/orchestrate gives a role its five
// minutes, but 1 ms, so its cache mark is past its keep window by the time the server restarts. The plugin is the
// object `Plugin.define` returns (it returns its input), typed here as far as it is used: this folder does not
// compile against OpenCode's sources.
import type { Effect } from "effect"

interface RoleItem {
  mode: string
  readonly request: { readonly settings: { cacheTTL?: string } }
}
interface Editor {
  readonly update: (agentID: string, edit: (item: RoleItem) => void) => void
  readonly default: (agentID: string) => void
}
interface Context {
  readonly agent: { readonly transform: (transform: (editor: Editor) => void) => Effect.Effect<unknown> }
}

export default {
  id: "dotfiles-opencode.test-cache-role",
  effect: (ctx: Context) =>
    ctx.agent.transform((editor) => {
      editor.update("implementor", (item) => {
        item.mode = "primary"
        item.request.settings.cacheTTL = "1ms"
      })
      editor.default("implementor")
    }),
}
