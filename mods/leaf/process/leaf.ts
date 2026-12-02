// The Leaf binary and how a review runs it. The binary is the operator's
// configured path (absolute), never one a model names, and it must answer
// `leaf version` with a supported release (`SUPPORTED`): an unknown version is
// refused, not guessed at. A review runs it by argv, in a PTY the person's
// terminal owns: `leaf plan --result <outcome> --title <title> <plan>` or
// `leaf review --result <outcome> --patch <patch>`, never `--wait`, `--print`
// or `--reply-to`, so Leaf writes its result file and sends nothing to a pane.
// Its environment loses every terminal multiplexer's pane variable, so Leaf's
// own `@`/send path cannot find an agent pane, and its data root is the
// series' own.
import { Effect, Layer, Match, Option } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Kind } from "../review.ts"
import { Leaf, LeafUnavailable } from "../service.ts"
import { quoted } from "./source.ts"

/** The Leaf releases whose `--result` contract is known: 0.18 (verified against 0.18.0). */
export const SUPPORTED = /^leaf 0\.18\.\d+\s*$/

/** The variables that would route Leaf's `@` or send to some pane: dropped from its environment. */
export const PANE_VARIABLES = ["REX_SESSION", "REX_BLOCK", "TMUX", "TMUX_PANE", "HERDR_ENV", "HERDR_PANE_ID", "LEAF_AGENT_PANE"] as const

/** The files one review's Leaf reads and writes. */
export interface Files {
  readonly plan: string
  readonly patch: string
  readonly outcome: string
  readonly data: string
}

/** The argv one review runs. */
export const argvOf = (binary: string, kind: Kind, title: string, files: Files): ReadonlyArray<string> =>
  Match.value(kind).pipe(
    Match.when("plan", () => [binary, "plan", "--result", files.outcome, "--title", title, files.plan]),
    Match.orElse(() => [binary, "review", "--result", files.outcome, "--patch", files.patch]),
  )

/** The launcher's variables Leaf gets: what a terminal program needs, and nothing that names a pane. */
export const PASSED = ["HOME", "PATH", "TERM", "COLORTERM", "TERM_PROGRAM", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "NO_COLOR"] as const

/**
 * Leaf's whole environment (no `extendEnv`): each `PASSED` variable the launcher has, and the series' data root. A
 * pane variable (`PANE_VARIABLES`) is never among them.
 */
export const envOf = (read: (name: string) => Option.Option<string>, files: Files) =>
  Object.fromEntries([...PASSED.flatMap((name) => Option.toArray(Option.map(read(name), (value) => [name, value] as const))), ["XDG_DATA_HOME", files.data] as const])

/** The binary at `binary`, if it is an absolute path that answers a supported version. */
export const layer = (binary: string) =>
  Layer.effect(
    Leaf,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const unavailable = (message: string) => new LeafUnavailable({ message: `Leaf is unavailable on this host: ${message}` })
      const check = Effect.gen(function* () {
        if (!binary.startsWith("/")) return yield* unavailable(`the configured binary ${quoted(binary)} is not an absolute path`)
        const out = yield* spawner
          .string(ChildProcess.make(binary, ["version"], { stdin: "ignore", stderr: "ignore", forceKillAfter: "2 seconds" }))
          .pipe(Effect.timeout("5 seconds"), Effect.mapError(() => unavailable(`${binary} did not run; install Leaf 0.18 there or set the plugin's leaf option`)))
        return yield* Match.value(out).pipe(
          Match.when((text: string) => SUPPORTED.test(text), () => Effect.succeed(binary)),
          Match.orElse((text) => Effect.fail(unavailable(`${binary} answers ${quoted(text.trim().slice(0, 60))}, not a supported release (0.18)`))),
        )
      })
      return Leaf.of({ binary: check })
    }),
  )
