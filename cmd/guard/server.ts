/**
 * The guard as an OpenCode server plugin, the Claude Code hook
 * `claude/hooks/guard-destructive.ts` ported. The composition root: it
 * decodes the options, builds the model (`@dotfiles/opencode-guard/model`) on
 * the filesystem and OpenCode's sessions, and answers the tool registry's
 * `execute.before` hook with it.
 *
 * A shell call that loses work for good is refused before it runs, and the
 * model reads why: `rm -rf` of the root, the home, the directory it runs in or
 * a repository, `git reset --hard`, and a forced `git clean` with `-d`, `-x`
 * or `-X` (`@dotfiles/opencode-guard/verdict` has the rules). So is a kill
 * by pattern (`pkill`, `killall`, `kill $(pgrep …)`) whose pattern matches
 * this server or another OpenCode process running now, and `kill -1`
 * (`@dotfiles/opencode-guard/kill`); the process table is read with `ps` only
 * for such a call. A subagent's foreground call that opens by sleeping 30
 * seconds or more is refused too, naming a background shell and
 * `shell({ action: "wait", id, ms })` instead (`@dotfiles/opencode-guard/sleep`);
 * a root session's runs. So is `git worktree add` in a checkout a workspace can
 * copy (its file system clones, or a base has its origin): a worktree is a full
 * copy, and the refusal names the work tool's `create` or `workrift create
 * <branch>` (`@dotfiles/opencode-guard/worktree`); the checkout is read with
 * `git`, `df` and `mount` only for such a call. So is `work gc` while its base
 * has a workspace whose record still says creating and whose folder exists:
 * gc deletes such a folder outright, and a `work new` cut off before it
 * finished leaves one over a whole workspace (`@dotfiles/opencode-guard/work-gc`);
 * the registry is read with `work --json list` only for such a call. So is a
 * line that starts a Chrome with a DevTools port or headless and without
 * `--use-mock-keychain --password-store=basic`, or runs a script (`bun x.ts`,
 * `node x.mjs`, `bun -e`) whose text does: such a Chrome puts a keychain
 * dialog on the owner's screen, and the refusal points to Playwright or browse
 * (`@dotfiles/opencode-guard/chrome`); the script is read from disk only for
 * a line that runs one. Everything else runs untouched, and every command
 * OpenCode spawns runs as written: the guard registers no shell hook, so no
 * launcher, `nice`, systemd scope or host lease stands between a call and
 * its process (the host's admission gate was removed, 2026-11-26).
 *
 * The hook is the registry's, so it sees every call the registry runs: a
 * direct call, a call from code mode's `execute`, and a kernel cell's
 * `tools.shell(...)` while the kernel is the agent's runtime (its calls go
 * through `runtime.call`, which runs these hooks). The kernel without
 * `codeOnly` runs a cell's tools directly, skipping the hooks; it leaves the
 * shell out of a cell for that reason (mods/kernel/tools.ts, HOOKED_TOOLS).
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `home`: the directory `~` and `$HOME` name; default the user's home.
 * An older config's `heavy`, `nice`, `memoryMax`, `cpuWeight` and `launchers` are extra keys, ignored as any is.
 */
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Option, Schema } from "effect"
import * as FilesystemRepoRoots from "@dotfiles/opencode-guard/filesystem/repo-roots"
import * as Model from "@dotfiles/opencode-guard/model"
import * as PsProcesses from "@dotfiles/opencode-guard/process/processes"
import * as OpenCodeSessionDirectories from "@dotfiles/opencode-guard/opencode/session-directories"
import * as OpenCodeSubagents from "@dotfiles/opencode-guard/opencode/subagents"
import * as ProcessCheckouts from "@dotfiles/opencode-guard/process/checkouts"
import * as WorkReservations from "@dotfiles/opencode-guard/process/reservations"
import type { Checkouts, Processes, RepoRoots, Reservations, ScriptFiles, SessionDirectories, Subagents } from "@dotfiles/opencode-guard/service"
import { type KeychainPrompt, keychainMessage } from "@dotfiles/opencode-guard/chrome"
import { type CannotTell, type CommandForm, renderForm, renderUnknown } from "@dotfiles/opencode-guard/message"
import * as FilesystemScriptFiles from "@dotfiles/opencode-guard/filesystem/script-files"
import { type Idle, idleMessage } from "@dotfiles/opencode-guard/sleep"
import { type Destructive, message } from "@dotfiles/opencode-guard/verdict"
import { type FullCopy, worktreeMessage } from "@dotfiles/opencode-guard/worktree"
import { GUARD, Judge, type Judged } from "@dotfiles/opencode-guard/judge"

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

export const Options = Schema.Struct({
  home: Schema.String.pipe(withDefault(TuiDirs.dirs().home)),
})
export type Options = typeof Options.Type

/** The tools that run their `command` in a shell: the fork's `shell`, and `bash`, the name a model carries over, before the input-repair hook renames it. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell", "bash"])

/** What the guard reads of a shell call's input. */
// `background` is read loosely: a malformed one must not take the call out of the destructive rule's reach.
const ShellInput = Schema.Struct({ command: Schema.String, workdir: Schema.optional(Schema.String), background: Schema.optional(Schema.Unknown) })
const decodeInput = Schema.decodeUnknownOption(ShellInput)
/** The input as a JSON string, as a model sometimes sends it and the input-repair hook may not have parsed yet. */
const decodeInputText = Schema.decodeUnknownOption(Schema.fromJsonString(ShellInput))

/** What the model reads of a refusal, each rule in its own words. */
const wordsOf = (outcome: Destructive | FullCopy | KeychainPrompt | Idle | CommandForm | CannotTell): string => {
  if (outcome._tag === "CommandForm") return renderForm(outcome)
  if (outcome._tag === "CannotTell") return renderUnknown(outcome)
  if (outcome._tag === "Idle") return idleMessage(outcome.reason)
  if (outcome._tag === "FullCopy") return worktreeMessage(outcome.reason)
  if (outcome._tag === "KeychainPrompt") return keychainMessage(outcome.reason)
  return message(outcome.reason)
}

/** The outside systems the model runs on. */
export type Externals = Checkouts | Processes | RepoRoots | Reservations | ScriptFiles | SessionDirectories | Subagents

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

/** Where a session runs and whether it is a subagent, as OpenCode's sessions say: the same on any host. */
export const sessionsOf = (ctx: Plugin.Context): Layer.Layer<SessionDirectories | Subagents> => {
  const get = (sessionID: string) => ctx.session.get({ sessionID: sessionID as SessionID })
  return Layer.mergeAll(
    OpenCodeSessionDirectories.layer((sessionID) => get(sessionID).pipe(Effect.map((session) => session.location.directory))),
    OpenCodeSubagents.layer((sessionID) => get(sessionID).pipe(Effect.map((session) => session.parentID))),
  )
}

/** The outside systems as the filesystem and OpenCode provide them. */
export const live = (ctx: Plugin.Context): Layer.Layer<Externals> =>
  Layer.mergeAll(
    FilesystemRepoRoots.layer,
    ProcessCheckouts.layer(),
    WorkReservations.layer(),
    FilesystemScriptFiles.layer,
    PsProcesses.layer(),
    sessionsOf(ctx),
  )

/** The plugin on `externals`: the live systems in OpenCode, memory layers in the seam test. */
export const make = (externals: (ctx: Plugin.Context) => Layer.Layer<Externals>) =>
  Plugin.define({
    id: "dotfiles-opencode.guard",
    effect: Effect.fn("Guard.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.guard: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      const services = yield* Layer.build(Model.layer({ home: options.home, server: process.pid }).pipe(Layer.provide(externals(ctx))))
      const guard = Context.get(services, Model.Guard)

      const judge = (event: { readonly tool: string; readonly sessionID: string; readonly input: unknown }) => {
        if (!SHELL_TOOLS.has(event.tool)) return Effect.void
        // An input that is not a shell call's is left to the tool, which refuses it itself.
        const input = Option.orElse(decodeInput(event.input), () => decodeInputText(event.input))
        if (Option.isNone(input)) return Effect.void
        const { command, workdir, background } = input.value
        return guard
          .judge({
            sessionID: event.sessionID,
            command,
            ...(workdir === undefined ? {} : { workdir }),
            ...(background === true ? { background } : {}),
          })
          .pipe(
            Effect.mapError((refusal) => new Tool.Error({ message: wordsOf(refusal), error: refusal })),
          )
      }

      yield* ctx.tool.hook("execute.before", judge)

      // A call the host's hooks do not see (an agy worker's cell) is judged the same way, over RPC.
      yield* ctx.rpc.register(GUARD, {
        judge: (asked) =>
          Schema.decodeUnknownEffect(Judge)(asked).pipe(
            Effect.flatMap(judge),
            Effect.match({ onFailure: (refused): Judged => ({ refused: refused.message }), onSuccess: (): Judged => ({}) }),
          ),
      }).pipe(Effect.orDie)
    }),
  })

export default make(live)
