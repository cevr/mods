// The runner on a host whose tasks run under a wrapper (`systemd-run --user --scope` on Linux): the wrapper gets the
// caller's runtime-dir and bus variables it needs, from a replicate's bare environment, and the command under it does
// not see them; and a server that exits before it answers fails the replicate at once, quoting its own error line,
// instead of a bare two-minute timeout. A fake wrapper stands in for systemd-run: it fails as systemd-run does
// without XDG_RUNTIME_DIR. And an input whose plugin folder is gone (the guard plugin left mods) is refused up front.
import { describe, expect } from "bun:test"
import { Duration, Effect, FileSystem, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { platformTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { exec, startServer, wrapperArgv } from "./run.ts"
import type { Input } from "./spec.ts"
import { missingPlugins } from "./steps.ts"

const BUS_ERROR = "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined"
const FAKE_SYSTEMD_RUN = `#!/bin/sh\n[ -n "${"$"}{XDG_RUNTIME_DIR:-}" ] || { echo '${BUS_ERROR}' >&2; exit 1; }\nwhile [ "${"$"}{1#-}" != "$1" ]; do shift; done\nexec "$@"\n`

describe("the runner under a wrapper", () => {
  platformTest(
    "the wrapper gets the caller's runtime dir and the command under it does not; a server that exits at once fails at once with its own error",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "text-eval-linux-" }))
      const wrapper = `${root}/systemd-run`
      yield* fs.writeFileString(wrapper, FAKE_SYSTEMD_RUN)
      yield* fs.chmod(wrapper, 0o755)
      const bare = { PATH: Option.getOrElse(Option.fromUndefinedOr(import.meta.env.PATH), () => "/usr/bin:/bin"), HOME: `${root}/home` }
      const caller = { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }

      const inner = "echo inner runtime=[${XDG_RUNTIME_DIR:-}] bus=[${DBUS_SESSION_BUS_ADDRESS:-}]"
      const ran = yield* exec([...wrapperArgv([wrapper, "--user", "--scope", "-q"], caller), "/bin/sh", "-c", inner], root, bare, Duration.minutes(1))
      expect(ran.output.trim()).toBe("inner runtime=[] bus=[]")
      expect(ran.exit).toBe(0)
      expect(wrapperArgv([], caller)).toEqual([])

      // A server whose wrapper fails at once: the replicate fails in seconds, quoting the server's own line.
      const started = yield* startServer(
        [...wrapperArgv([wrapper, "--user", "--scope", "-q"], {}), "/bin/sh", "-c", "sleep 600"],
        root,
        bare,
        `${root}/server.log`,
        "http://127.0.0.1:9",
        "Basic x",
      ).pipe(Effect.scoped, Effect.timeout("20 seconds"), Effect.flip)
      const message = started.message
      expect(message).toContain("the server exited with 1 before it answered")
      expect(message).toContain("Failed to connect to user scope bus")
      expect(yield* fs.readFileString(`${root}/server.log`)).toContain(BUS_ERROR)

      // An input that loads a plugin folder this host does not have is named before any replicate runs.
      yield* fs.makeDirectory(`${root}/mods/cmd/mail`, { recursive: true })
      const input: Input = {
        repository: root, fork: root, model: "sim/sim-model", relay: { provider: "sim", upstream: "http://127.0.0.1:9/v1" }, replicates: 1, out: `${root}/out`, tasks: [],
        plugins: [`${root}/mods/cmd/mail`, `${root}/mods/cmd/guard`, { package: `${root}/mods/cmd/gone`, options: {} }, "some-npm-plugin"],
      }
      expect(yield* missingPlugins(input)).toEqual([`${root}/mods/cmd/guard`, `${root}/mods/cmd/gone`])
    }).pipe(Effect.provide(FetchHttpClient.layer)),
    hangGuard("process-fixture"),
  )
})
