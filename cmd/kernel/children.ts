// A session's running subagents as the kernel's status names them (mods/kernel/status.ts `RunningChild`): the host's
// children of the session that still run, by their current observation (one waiting on its own shell runs), each with
// what it waits on and how long since its execution started.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Layer, Option } from "effect"
import { Children } from "@dotfiles/opencode-kernel/service"
import { stateOf, waitsOf } from "@dotfiles/opencode-kernel/subagents"
import { hostOf } from "@dotfiles/opencode-kernel/opencode/subagents"
import type { ChildLifecycle } from "@dotfiles/opencode-kernel/opencode/child-lifecycle"

export const fromHost = (ctx: Plugin.Context, lifecycle: ChildLifecycle) => {
  const host = hostOf(ctx, lifecycle)
  return Layer.succeed(
    Children,
    Children.of({
      running: (session, now) =>
        host.children(session).pipe(
          Effect.map((children) =>
            children
              .filter((child) => stateOf(child) === "running")
              .map((child) => ({ id: child.id, name: child.description, waits: waitsOf(child), ranMs: now - Option.getOrElse(child.busy, () => now) })),
          ),
        ),
    }),
  )
}
