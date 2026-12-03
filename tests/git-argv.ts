// Git's argv as a reader of test code sees it: the global options before the
// subcommand. tests/git-repo.test.ts reads test code's git calls with it;
// tests/git-options.test.ts holds the tables against the installed git.
/**
 * Git's global options (`git [<option>…] <command>`), in two tables that together are every one
 * the installed git's manual lists; tests/git-options.test.ts checks both against that git,
 * running each option to see whether it takes the next word.
 *
 * The options that take the next word as their value; each long one also takes `--opt=value` as one word.
 */
export const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"])

/** The options that take no next word (some take `=value` in the same word: `--exec-path=`, `--list-cmds=`). */
export const GIT_BARE_OPTIONS: ReadonlySet<string> = new Set([
  "-v",
  "--version",
  "-h",
  "--help",
  "--exec-path",
  "--html-path",
  "--man-path",
  "--info-path",
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--list-cmds",
])

/**
 * A git command's argv read past its global options:
 * - `command`: its subcommand (`""` when no word follows the options) and the words after it;
 * - `unreadable`: an option before the subcommand in neither table. Whether it takes the next
 *   word is unknown, so is the subcommand, and a reader fails closed on it rather than guess.
 */
export type GitArgv =
  | { readonly kind: "command"; readonly name: string; readonly rest: ReadonlyArray<string> }
  | { readonly kind: "unreadable"; readonly option: string }

export const gitSubcommand = (args: ReadonlyArray<string>): GitArgv => {
  const [word = "", ...after] = args
  if (!word.startsWith("-")) return { kind: "command", name: word, rest: after }
  const option = word.replace(/=.*/s, "")
  if (GIT_VALUE_OPTIONS.has(option) && option === word) return gitSubcommand(after.slice(1))
  if (GIT_VALUE_OPTIONS.has(option) || GIT_BARE_OPTIONS.has(option)) return gitSubcommand(after)
  return { kind: "unreadable", option: word }
}
