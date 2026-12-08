// The update notice. An install builds a new OpenCode and restarts the
// service onto it, while a TUI already open keeps the build it started with:
// it then runs an older build than its service, the newest installed one.
// The notice says so, in a corner (the right end of the line above the
// composer, the home footer),
// until the TUI is restarted; it never shows while the two builds match.
// Beside it, how far upstream OpenCode has moved past the installed build,
// as `bun run daily` last counted it, and whether its merge is blocked.
import { Option, Schema } from "effect"

/** What the notice says: an update waits, and restarting the TUI loads it. */
export const UPDATE_LEAD = "update available"
export const UPDATE_REST = " · restart to update"

/**
 * Whether the TUI on build `own` runs an older build than its service on
 * `served`: the service's build differs. A version names the fork commit and
 * the dotfiles commit (`<base>-prime.<fork 8>.<dotfiles 8>`, mods/update
 * `versionOf`), so plugins alone updated count as a build of their own. A service not read yet (`undefined`)
 * or one that does not know its version (`"unknown"`, as `/api/info` answers
 * then) shows nothing.
 */
export function updateAvailable(own: string, served: string | undefined) {
  return served !== undefined && served !== "unknown" && served !== own
}

/**
 * Upstream OpenCode against the installed build, as `bun run daily` wrote it
 * (`~/.local/state/opencode-daily/upstream.json`, scripts/upstream.ts
 * `upstreamReading`): the commits of `upstream/dev` the build does not carry,
 * and whether the last merge of them stopped (a conflict, a red check, or a
 * merge that could not land).
 */
export const UpstreamReading = Schema.Struct({
  commits: Schema.Int,
  blocked: Schema.Boolean,
  upstream: Schema.String,
  build: Schema.String,
  at: Schema.String,
  /**
   * The host's last update failed after its restart: the plugin and the cause, and whether it
   * rolled back. The update's handoff writes it (mods/update), so the owner sees a failed plugin
   * without that plugin; a proven build or the next install clears it.
   */
  failed: Schema.optionalKey(Schema.String),
})
export type UpstreamReading = typeof UpstreamReading.Type

/**
 * Where daily writes the reading, and the TUI reads it: under `state` (the
 * XDG state dir, `XDG_STATE_HOME`) when set, else `home`'s `.local/state`.
 * A harness that gives OpenCode a scratch state dir (opencode-drive does)
 * so never sees the host's own reading. The caller passes the state dir
 * (filestore/upstream.ts reads it through decider/tui-dirs.ts), so a test
 * never reads the ambient one.
 */
export const upstreamFile = (home: string, state: string | undefined) =>
  `${state || `${home}/.local/state`}/opencode-daily/upstream.json`

const decodeReading = Schema.decodeUnknownOption(Schema.fromJsonString(UpstreamReading))

/** The reading in a file's text; nothing for text that is not one. */
export function parseUpstream(text: string): UpstreamReading | undefined {
  return Option.getOrUndefined(decodeReading(text))
}

/** A build's version and its fork: `-prime.<fork 8>` on (`versionOf`). */
const VERSION_FORK = /-prime\.([0-9a-f]{8,40})/u

/**
 * The fork commit a build's version names, 8 to 40 hex: the first group of
 * `<base>-prime.<fork 8>.<dotfiles 8>.tree` (the update's `versionOf`), or of
 * the older `<base>-prime.<fork 8>`. None for a version that names no fork:
 * a service not read yet, one that does not know its version (`unknown`), or
 * one run from source (the fork's own `local`).
 */
export function forkOfVersion(version: string): Option.Option<string> {
  return Option.flatMap(Option.fromNullishOr(VERSION_FORK.exec(version)), (named) => Option.fromNullishOr(named[1]))
}

/** Whether a reading's `build` is the fork `fork`: the same commit, in full or as the 8 a version names it by. */
export function namesBuild(build: string, fork: string): boolean {
  return build !== "" && (build.startsWith(fork) || fork.startsWith(build))
}

/**
 * Whether `reading` counts build `version`'s fork: the version names the fork
 * the reading was written for, or names none at all (a run from source, where
 * the reading is the only account of upstream there is); a version that does
 * not know itself (`unknown`) counts nothing.
 */
export function countsVersion(reading: UpstreamReading, version: string): boolean {
  return Option.match(forkOfVersion(version), { onNone: () => version !== "unknown", onSome: (fork) => namesBuild(reading.build, fork) })
}

/**
 * The upstream part of the notice: `upstream +12`, and ` · merge blocked`
 * while the merge is stopped. Nothing while the build carries every
 * upstream commit, or with no reading.
 *
 * The count is about one build, the one daily wrote it for, so it shows only
 * when that build is the one `installed` names (the service's version: the
 * build an install last restarted onto): a count its reading names another
 * fork for is no count of the installed build at all, and an install that
 * changes the fork (which no daily step writes a fresh reading for) leaves
 * one behind. A service that names no fork (a run from source, `local`) can
 * vouch for none, and its reading is the one there is; one not read yet
 * (`undefined`) or one that does not know its version (`unknown`) shows no
 * count, so a stale count never stands in the first moment of a restart. The
 * failure stays either way: it is the host's last update, not a count.
 */
export function upstreamNotice(reading: UpstreamReading | undefined, installed: Option.Option<string>): { readonly lead: string; readonly rest: string } | undefined {
  if (reading?.failed) return { lead: "update failed", rest: ` · ${reading.failed}` }
  if (reading === undefined || reading.commits <= 0 || !Option.exists(installed, (version) => countsVersion(reading, version))) return undefined
  return { lead: `upstream +${reading.commits}`, rest: reading.blocked ? " · merge blocked" : "" }
}
