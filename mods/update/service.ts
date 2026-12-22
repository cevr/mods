import { Context, Data, Effect, type Option, Schema } from "effect"
import type { Reading } from "./health.ts"
import type { Placement } from "./placement.ts"
import type { Record } from "./record.ts"
import type { Target } from "./target.ts"
import type { Rejected, Running } from "./update.ts"

/** A step of an update failed: which, and what its command said. */
export class UpdateFailed extends Schema.TaggedError<UpdateFailed>()("UpdateFailed", {
  step: Schema.String,
  message: Schema.String,
}) {}

/**
 * The live dotfiles checkout, and the verified target on its origin. The checkout is only an object
 * store (`trees.ts`): `fetch` brings a commit into it, and no update moves it.
 */
export class Source extends Context.Service<
  Source,
  {
    /** Fetches the verified target; none while the origin names none. */
    readonly verified: Effect.Effect<Option.Option<Target>, UpdateFailed>
    /** Brings `commit` into the checkout's object store, when it lacks it; never moves the checkout. */
    readonly fetch: (commit: string) => Effect.Effect<void, UpdateFailed>
    /**
     * Runs the host's commands script (`git/source.ts` `binScript`), with no move: the workbox's from the
     * installed build's tree (`current.plugins/workbox/`, failing when the tree has none), the Mac's from
     * the checkout as it stands. A handoff runs it once proven. None when the host has no script.
     */
    readonly commands: Effect.Effect<void, UpdateFailed>
  }
>()("dotfiles-opencode/update/Source") {}

/** A target's build, made ahead of the restart beside its own plugin tree: nothing running loads from it. */
export class Builder extends Context.Service<
  Builder,
  {
    /**
     * The version the target builds as with its own tree (`process/pin.ts` `versionOf`, ending `.tree`),
     * read from the fork checkout's object store at the target's fork commit, which it fetches when it
     * lacks it: the name its tree is made under before the build, never the name of a build without one.
     */
    readonly version: (target: Target) => Effect.Effect<string, UpdateFailed>
    /**
     * Builds the target ahead of the restart (`daily.ts --stage --from-tree`), from the build's own tree
     * `tree` (its build logic is the target's): the fork at the target's commit, the binary, and the staged
     * record naming the target's commits. It touches no checkout, writes no config and restarts nothing.
     */
    readonly stage: (target: Target, tree: string) => Effect.Effect<void, UpdateFailed>
  }
>()("dotfiles-opencode/update/Builder") {}

/**
 * Hands the restart to a process of its own, which outlives the service it restarts: it restarts
 * the service, checks its health and recovers (`health.ts`).
 */
export class Handoff extends Context.Service<
  Handoff,
  {
    readonly start: (reason: string) => Effect.Effect<void, UpdateFailed>
  }
>()("dotfiles-opencode/update/Handoff") {}

/**
 * The running handoff's mark (`update.ts` `Running`): the handoff holds it while it runs, and
 * every check reads it, with whether its process lives, before it plans. An unsafe mark is a refusal,
 * not evidence that another handoff is absent.
 */
export class HandoffMark extends Context.Service<
  HandoffMark,
  {
    /** Marks this process as the running handoff, from now. */
    readonly hold: Effect.Effect<void, UpdateFailed>
    /** Drops the mark, when it is this process's. */
    readonly release: Effect.Effect<void, UpdateFailed>
    readonly read: Effect.Effect<Option.Option<Running>, UpdateFailed>
    /** Whether process `pid` lives (read with `ps`, never a signal). */
    readonly alive: (pid: number) => Effect.Effect<boolean>
  }
>()("dotfiles-opencode/update/HandoffMark") {}

/** A build file a prune deleted, and how many bytes it held. */
export interface Pruned {
  readonly name: string
  readonly bytes: number
}

/**
 * The builds in the share directory (`~/.local/share/opencode-prime`, `opencode-<version>`), each
 * about 225 MB. A prune deletes the ones `builds.ts` `prunable` names: none of the record's builds
 * a TUI or a rollback needs, none a process runs, none changed lately, and nothing when the running
 * executables do not read. It holds the builds lock (`settings.ts` `buildsLock`) that daily's stage
 * holds too, so the record it reads names every build in the directory it lists.
 */
export class Builds extends Context.Service<
  Builds,
  {
    /**
     * Under the builds lock, reads the record with `read` and deletes the builds it no longer needs,
     * answering each; with no record, none. Fails, deleting none, when the lock stays held or what
     * runs does not read.
     */
    readonly prune: (read: Effect.Effect<Option.Option<Record>, UpdateFailed>) => Effect.Effect<ReadonlyArray<Pruned>, UpdateFailed>
  }
>()("dotfiles-opencode/update/Builds") {}

/**
 * A tree a make answers: `Made`, made by that make, which is the only tree a stage owns and may remove
 * when it fails; or `Stood`, there before the make (the installed, good, staged or a previous build's,
 * or another stage's), which no stage removes or writes. Decided by the make, under the builds lock.
 */
export type Tree = Data.TaggedEnum<{
  Made: { readonly path: string; readonly version: string }
  Stood: { readonly path: string }
}>
export const Tree = Data.taggedEnum<Tree>()

/**
 * The builds' plugin trees (`trees.ts`): `opencode-<version>.plugins` beside each build in the share
 * directory, which the build's every process loads its plugins from. A tree is made once, checked and
 * sealed, and never written after; a prune deletes it with its build (`Builds`).
 */
export class Trees extends Context.Service<
  Trees,
  {
    /**
     * Makes the tree of build `version` from dotfiles commit `commit`, out of the checkout's object
     * store (never a checkout): `Made`. A tree already there is answered as it is, `Stood`. The tree
     * appears by one rename once installed, written, checked and sealed: a make stopped at any step
     * leaves nothing that reads as a tree.
     */
    readonly make: (version: string, commit: string) => Effect.Effect<Tree, UpdateFailed>
    /** Fails, naming each, when a process of the tree at `tree` would import something its install lacks. */
    readonly check: (tree: string) => Effect.Effect<void, UpdateFailed>
    /** Whether build `version` has its tree beside it (its overlay there): the handoff installs no build without one. */
    readonly has: (version: string) => Effect.Effect<boolean>
    /**
     * Deletes a tree its make made (`Made`), once the stage on it failed: nothing will run that build,
     * so nothing is left that a later start could bind. A tree that stood takes no `remove`. Never
     * fails; a tree it could not delete the next prune takes, since no record names its build.
     */
    readonly remove: (tree: Data.TaggedEnum.Value<Tree, "Made">) => Effect.Effect<void>
  }
>()("dotfiles-opencode/update/Trees") {}

/**
 * The tree of build `version` made from dotfiles commit `commit`, then `stage` run on it: the updater's
 * build and daily by hand's alike. A stage that fails takes the tree with it only when this make made
 * it; a tree that stood (a recorded build's, which processes run and `current.plugins` names) stays
 * whole. A run killed between the make and the stage leaves its tree, which the next make answers as
 * standing and the prune takes once no record names it. Answers the tree's path.
 */
export const stageInTree = <E, R>(trees: Trees["Service"], version: string, commit: string, stage: (tree: string) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const tree = yield* trees.make(version, commit)
    yield* stage(tree.path).pipe(Effect.tapError(() => Tree.$match(tree, { Made: (made) => trees.remove(made), Stood: () => Effect.void })))
    return tree.path
  })

/** The installed record (`record.ts`); a write points the launcher at the build it installs (`filestore/launcher.ts`). */
export class Records extends Context.Service<
  Records,
  {
    /** None when there is no record, or it does not read. */
    readonly read: Effect.Effect<Option.Option<Record>, UpdateFailed>
    readonly write: (record: Record) => Effect.Effect<void, UpdateFailed>
  }
>()("dotfiles-opencode/update/Records") {}

/**
 * The target this host failed on (`update.ts` `Rejected`), in the update's own directory: a failed
 * build, a refusal, or a restart that did not prove healthy. Writing never fails the run: a lost
 * rejection costs one more try of that target.
 */
export class Rejections extends Context.Service<
  Rejections,
  {
    /** None when nothing failed, or the file does not read. */
    readonly read: Effect.Effect<Option.Option<Rejected>>
    readonly write: (rejected: Rejected) => Effect.Effect<void>
  }
>()("dotfiles-opencode/update/Rejections") {}

/** The update's own log: one line per step, never a notification. */
export class Log extends Context.Service<
  Log,
  {
    readonly line: (text: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/update/Log") {}

/**
 * When the updater last ran a check: a stamp in the update's own directory, which every copy of
 * the plugin reads. A stamp that does not write or read is none: the watchdog then counts from
 * its own start.
 */
export class Heartbeat extends Context.Service<
  Heartbeat,
  {
    /** Stamps a check, now. */
    readonly beat: Effect.Effect<void>
    /** The last check's stamp (epoch ms); none before the first. */
    readonly last: Effect.Effect<Option.Option<number>>
  }
>()("dotfiles-opencode/update/Heartbeat") {}

/**
 * The service's resident location, the one whose copy of the plugin updates. A service a TUI
 * started (its `service ensure`) loads only the TUI's location; `load` asks it for the resident
 * location too, as the launcher does after `service start`.
 */
export class Resident extends Context.Service<
  Resident,
  {
    readonly load: Effect.Effect<void, UpdateFailed>
  }
>()("dotfiles-opencode/update/Resident") {}

/** Where the service process runs (`placement.ts`), as the plugin inside it places and reads it. */
export class Placer extends Context.Service<
  Placer,
  {
    /** Asks the user manager for the service's own scope unless it runs there already; answers where it runs then. */
    readonly place: Effect.Effect<Placement>
    /** Where the service runs now. */
    readonly observe: Effect.Effect<Placement>
  }
>()("dotfiles-opencode/update/Placer") {}

/** The background service, as the handoff restarts and reads it from outside. */
export class Service extends Context.Service<
  Service,
  {
    /** Restarts the service onto the installed build, and loads its resident location. */
    readonly restart: Effect.Effect<void, UpdateFailed>
    /** What the running service says of its plugins, its pool and its logins. */
    readonly read: Effect.Effect<Reading, UpdateFailed>
    /**
     * The providers the running service has a usable login for (`Reading.logins`), read before the
     * restart, so the health after it can tell a lost login from one the host never had.
     */
    readonly logins: Effect.Effect<ReadonlyArray<string>, UpdateFailed>
    /**
     * The digest page's health line (`digest ok …` or `digest sick …`), none when it does not answer. The handoff
     * logs it and warns on a sick or silent digest; it never counts toward the build's health.
     */
    readonly digest: Effect.Effect<Option.Option<string>>
    /** The address `digest` asks, for the warning about a silent page. */
    readonly digestPage: string
    /**
     * The session environment the restart gives the service (`session-env.ts` `sessionHeal`): the
     * line that says which names it added, or why not. The handoff logs it before the restart.
     */
    readonly environment: string
    /**
     * How the running service's own environment stands on Linux (`ok`, or the session names it lacks),
     * read from its `/proc/<pid>/environ`; none elsewhere or when it does not read. The handoff logs it.
     */
    readonly session: Effect.Effect<Option.Option<string>>
  }
>()("dotfiles-opencode/update/Service") {}

/** A server config that lists plugin entries of ours: the file, and the checkout's `opencode/` whose entries it names. */
export interface ListedOurs {
  readonly file: string
  readonly under: string
}

/**
 * The global configs (`~/.config/opencode`). No update writes them: a build's plugins come from its
 * tree. The handoff only reads whether the server config still lists entries of ours, and refuses then.
 */
export class Configs extends Context.Service<
  Configs,
  {
    /** The server config, when it lists plugin entries of ours (by the old writer's ownership rule); none when it lists none. */
    readonly ours: Effect.Effect<Option.Option<ListedOurs>, UpdateFailed>
  }
>()("dotfiles-opencode/update/Configs") {}

/**
 * What the owner sees of a failed update without the plugin that failed: a line in the TUI's
 * corner, which no server plugin draws.
 */
export class Notice extends Context.Service<
  Notice,
  {
    readonly show: (text: string) => Effect.Effect<void>
    readonly clear: Effect.Effect<void>
  }
>()("dotfiles-opencode/update/Notice") {}
