// The work in and out of a box (Carry, supervisor.ts), over the instabox seam's exec and git at home; no remote and no
// credential in the box. In: the home branch as a git bundle, cloned in the box at BOX_WORKSPACE with the home's git
// name, and the unit's files under BOX_UNIT. Out, before the box is removed: the commits since the head the box got,
// as a bundle fetched home into refs/box/<box> and fast-forwarded onto the branch, and the unit's files unpacked over
// the home unit directory; each is checked at home (the box's head is in the home branch, every unit file's checksum
// matches) or the carry fails and the supervisor keeps the box, marked failed, for the next pass. Uncommitted changes
// in the box do not come home: a boxed subagent commits its work.
import { Effect, Option } from "effect"
import type { BoxName, Instabox } from "./instabox.ts"
import { BOX_UNIT, BOX_WORKSPACE } from "./place.ts"
import type { Ran, Run } from "./process/run.ts"
import type { BoxWorkspace, RecordedConfig } from "./record.ts"
import { BoxFailed } from "./service.ts"
import type { Carry } from "./supervisor.ts"

const SEED = `set -e
if [ -d ${BOX_WORKSPACE}/.git ]; then exit 0; fi
mkdir -p .box
base64 -d > .box/seed.bundle
rm -rf .box/seed
git clone -q -b "$1" .box/seed.bundle .box/seed
git -C .box/seed config user.name "$2"
git -C .box/seed config user.email "$3"
mv .box/seed ${BOX_WORKSPACE}`
const UNIT_IN = `set -e; mkdir -p ${BOX_UNIT}; base64 -d | tar -xf - -C ${BOX_UNIT}`
const HEAD = `if [ -d ${BOX_WORKSPACE}/.git ]; then git -C ${BOX_WORKSPACE} rev-parse HEAD; else echo none; fi`
const BUNDLE_OUT = `git -C ${BOX_WORKSPACE} bundle create - "$1..HEAD" | base64`
const UNIT_OUT = `if [ -d ${BOX_UNIT} ]; then tar -cf - -C ${BOX_UNIT} . | base64; fi`
const SUMS = 'cd "$1" && find . -type f -exec cksum {} + | sort'
const FETCH = 'f=$(mktemp) && cat > "$f" && git fetch -q "$f" "+HEAD:$1"; s=$?; rm -f "$f"; exit $s'

/** A git name for the box's commits when the home has none. */
const FALLBACK_NAME = "opencode-box"
const FALLBACK_EMAIL = "box@localhost"

const text = (ran: Ran) => new TextDecoder().decode(ran.stdout).trim()
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const unbase64 = (text: string) => Uint8Array.from(Buffer.from(text, "base64"))

const ok = <A extends { readonly exitCode: number; readonly stderr: string }>(what: string) => (ran: A): Effect.Effect<A, BoxFailed> => {
  if (ran.exitCode === 0) return Effect.succeed(ran)
  return Effect.fail(new BoxFailed({ reason: `${what}: exit ${ran.exitCode} ${ran.stderr.trim()}` }))
}

/** The carry over `instabox` (the box side) and `home` (git and tar at home). */
export const carry = (instabox: Instabox, home: Run): Carry => {
  const inBox = (box: BoxName, what: string, argv: ReadonlyArray<string>, stdin?: string) =>
    instabox.exec(box, argv, stdin).pipe(
      Effect.mapError((error) => new BoxFailed({ reason: `${what}: ${error.kind}` })),
      Effect.flatMap(ok(what)),
    )
  const atHome = (cwd: string, what: string, argv: ReadonlyArray<string>, stdin?: Uint8Array) => Effect.flatMap(home(cwd, argv, stdin), ok(what))
  const gitConfig = (directory: string, key: string, fallback: string) =>
    Effect.map(home(directory, ["git", "config", key]), (ran) => Option.getOrElse(Option.liftPredicate(text(ran), (value) => ran.exitCode === 0 && value !== ""), () => fallback))

  const into = (box: BoxName, workspace: BoxWorkspace) =>
    Effect.gen(function* () {
      const bundle = yield* atHome(workspace.directory, "bundle the branch at home", ["git", "bundle", "create", "-", workspace.branch])
      const name = yield* gitConfig(workspace.directory, "user.name", FALLBACK_NAME)
      const email = yield* gitConfig(workspace.directory, "user.email", FALLBACK_EMAIL)
      yield* inBox(box, "clone the branch in the box", ["sh", "-c", SEED, "sh", workspace.branch, name, email], base64(bundle.stdout))
      for (const unit of Option.toArray(Option.fromUndefinedOr(workspace.unit))) {
        const tar = yield* atHome(unit, "pack the unit's files at home", ["env", "COPYFILE_DISABLE=1", "tar", "-cf", "-", "."])
        yield* inBox(box, "unpack the unit's files in the box", ["sh", "-c", UNIT_IN], base64(tar.stdout))
      }
    })

  const branchHome = (box: BoxName, workspace: BoxWorkspace, head: string) =>
    Effect.gen(function* () {
      if (head === "none") return
      if (head !== workspace.head) {
        const bundle = yield* inBox(box, "bundle the box's commits", ["sh", "-c", BUNDLE_OUT, "sh", workspace.head])
        const ref = `refs/box/${box}`
        yield* atHome(workspace.directory, "fetch the box's commits home", ["sh", "-c", FETCH, "sh", ref], unbase64(bundle.stdout))
        const current = text(yield* home(workspace.directory, ["git", "symbolic-ref", "--short", "-q", "HEAD"]))
        if (current === workspace.branch) yield* atHome(workspace.directory, "fast-forward the branch at home", ["git", "merge", "--ff-only", "-q", ref])
        else yield* atHome(workspace.directory, "fast-forward the branch at home", ["git", "fetch", "-q", ".", `${ref}:refs/heads/${workspace.branch}`])
      }
      yield* atHome(workspace.directory, `check the box's head ${head} is in ${workspace.branch} at home`, ["git", "merge-base", "--is-ancestor", head, `refs/heads/${workspace.branch}`])
    })

  const unitHome = (box: BoxName, unit: string) =>
    Effect.gen(function* () {
      const tar = yield* inBox(box, "pack the unit's files in the box", ["sh", "-c", UNIT_OUT])
      if (tar.stdout.trim() === "") return
      yield* atHome(unit, "unpack the unit's files at home", ["tar", "-xf", "-"], unbase64(tar.stdout))
      const inTheBox = (yield* inBox(box, "checksum the unit's files in the box", ["sh", "-c", SUMS, "sh", BOX_UNIT])).stdout.split("\n").filter((line) => line !== "")
      const atHomeNow = new Set(text(yield* atHome(unit, "checksum the unit's files at home", ["sh", "-c", SUMS, "sh", "."])).split("\n"))
      const missing = inTheBox.filter((line) => !atHomeNow.has(line))
      if (missing.length > 0) return yield* new BoxFailed({ reason: `the unit's files did not all come home: ${missing.join(", ")}` })
    })

  const out = (box: BoxName, workspace: BoxWorkspace) =>
    Effect.gen(function* () {
      const head = (yield* inBox(box, "read the box's head", ["sh", "-c", HEAD])).stdout.trim()
      yield* branchHome(box, workspace, head)
      for (const unit of Option.toArray(Option.fromUndefinedOr(workspace.unit))) yield* unitHome(box, unit)
    })

  const withWorkspace = (go: (box: BoxName, workspace: BoxWorkspace) => Effect.Effect<void, BoxFailed>) => (box: BoxName, config: RecordedConfig) =>
    Option.match(Option.fromUndefinedOr(config.workspace), { onNone: () => Effect.void, onSome: (workspace) => go(box, workspace) })

  return { into: withWorkspace(into), out: withWorkspace(out) }
}
