// The work in and out of a box (Carry, supervisor.ts), over the instabox seam's streamed exec and git/tar at home;
// no remote and no credential in the box. In: the home branch as a git bundle streamed into the box and cloned at
// BOX_WORKSPACE with the home's git name (or, when the start names `repo`, the box's existing clone of the repository:
// only the commits it lacks are bundled and fetched into it, and the branch head is checked out in BOX_WORKSPACE),
// the unit's files streamed under BOX_UNIT, and the optional setup command run once in the workspace. Out, before the
// box is removed: the commits since the head the box got, as a bundle streamed home into refs/box/<box> and
// fast-forwarded onto the branch, and the unit's files streamed home and unpacked over the home unit directory; each is
// checked at home (the box's head is in the home branch, every unit file's checksum matches) or the carry fails and the
// supervisor keeps the box, marked failed, for the next pass. Nothing of unbounded size is held whole: bytes stream
// from one process to the other, and a carry in larger than CARRY_CAP_BYTES fails with a named reason before the box's
// workspace is used. Uncommitted changes in the box do not come home: a boxed subagent commits its work.
import { Effect, Option, Stream } from "effect"
import type { BoxName, BoxStreamIo, BoxStreamResult, ExecResult, Instabox, InstaboxFailure } from "./instabox.ts"
import { BOX_UNIT, BOX_WORKSPACE } from "./place.ts"
import type { Ran, Run } from "./process/run.ts"
import type { BoxWorkspace, RecordedConfig } from "./record.ts"
import { BoxFailed } from "./service.ts"
import type { Carry } from "./supervisor.ts"

/** The most a carry in sends: past it the start fails before the box's workspace is used. */
export const CARRY_CAP_MIB = 256
export const CARRY_CAP_BYTES = CARRY_CAP_MIB * 1024 * 1024

/** How long the setup command may run in the box by default, and the most a caller may ask for (seconds). */
export const SETUP_TIMEOUT_SECONDS = 300
export const SETUP_TIMEOUT_MAX_SECONDS = 3600

/** The setup command's time limit: the caller's setupTimeoutSeconds in 1..3600, or the default; refused otherwise. */
export const setupTimeoutOf = (seconds?: number): Effect.Effect<number, BoxFailed> => {
  const limit = Option.getOrElse(Option.fromUndefinedOr(seconds), () => SETUP_TIMEOUT_SECONDS)
  if (Number.isInteger(limit) && limit >= 1 && limit <= SETUP_TIMEOUT_MAX_SECONDS) return Effect.succeed(limit)
  return Effect.fail(new BoxFailed({ reason: `setupTimeoutSeconds must be an integer from 1 to ${SETUP_TIMEOUT_MAX_SECONDS} (got ${limit})` }))
}
/** How many of the setup log's last lines the failure reason carries. */
const SETUP_TAIL_LINES = 20

/** Write streamed stdin to a relative path in the box. */
const PUT = 'mkdir -p .box && cat > "$1"'
const SEED = `set -e
if [ -d ${BOX_WORKSPACE}/.git ]; then exit 0; fi
rm -rf .box/seed
git clone -q -b "$1" .box/carry.bundle .box/seed
git -C .box/seed config user.name "$2"
git -C .box/seed config user.email "$3"
mv .box/seed ${BOX_WORKSPACE}`
const BOX_REFS = `set -e
git -C "$1" for-each-ref --format='%(objectname)' refs/heads refs/tags refs/remotes
git -C "$1" rev-parse --verify -q HEAD || true`
const HAS = 'git -C "$1" cat-file -e "$2^{commit}"'
const CHECKOUT = `set -e
repo="$1"; branch="$2"; name="$3"; email="$4"; bundle="$5"; tip="$6"
if [ -n "$bundle" ]; then
  git -C "$repo" fetch -q "$PWD/$bundle" "+refs/heads/$branch:refs/box/incoming"
else
  git -C "$repo" update-ref refs/box/incoming "$tip"
fi
repoAbs="$(cd "$repo" && pwd -P)"
if [ ! -d ${BOX_WORKSPACE}/.git ]; then git clone -q --no-checkout "$repoAbs" ${BOX_WORKSPACE}; fi
wsAbs="$(cd ${BOX_WORKSPACE} && pwd -P)"
if [ "$repoAbs" != "$wsAbs" ]; then git -C ${BOX_WORKSPACE} fetch -q "$repoAbs" "+refs/box/incoming:refs/box/incoming"; fi
git -C ${BOX_WORKSPACE} checkout -q -f -B "$branch" refs/box/incoming
git -C ${BOX_WORKSPACE} config user.name "$name"
git -C ${BOX_WORKSPACE} config user.email "$email"`
const UNIT_UNPACK = `set -e; mkdir -p ${BOX_UNIT}; tar -xf .box/carry.tar -C ${BOX_UNIT}`
const SETUP = `log="$PWD/.box/setup.log"
mkdir -p .box || exit 1
if [ -d ${BOX_WORKSPACE} ]; then cd ${BOX_WORKSPACE} || exit 1; fi
sh -c "$1" > "$log" 2>&1 &
pid=$!
( n=0; while [ "$n" -lt "$2" ] && kill -0 "$pid" 2>/dev/null; do sleep 1; n=$((n+1)); done; if kill -0 "$pid" 2>/dev/null; then touch "$log.timed"; kill -TERM "$pid" 2>/dev/null; sleep 1; kill -KILL "$pid" 2>/dev/null; fi ) >/dev/null 2>&1 &
watch=$!
wait "$pid"; code=$?
kill "$watch" 2>/dev/null || true
wait "$watch" 2>/dev/null || true
if [ -f "$log.timed" ]; then rm -f "$log.timed"; exit 124; fi
exit $code`
const TAIL = `tail -n ${SETUP_TAIL_LINES} .box/setup.log 2>/dev/null || true`
const HEAD = `if [ -d ${BOX_WORKSPACE}/.git ]; then git -C ${BOX_WORKSPACE} rev-parse HEAD; else echo none; fi`
const BUNDLE_OUT = `git -C ${BOX_WORKSPACE} bundle create - "$1..HEAD"`
const UNIT_OUT = `tar -cf - -C ${BOX_UNIT} .`
const SUMS = 'cd "$1" && find . -type f -exec cksum {} + | sort'
const FETCH = 'f=$(mktemp) && cat > "$f" && git fetch -q "$f" "+HEAD:$1"; s=$?; rm -f "$f"; exit $s'

/** A git name for the box's commits when the home has none. */
const FALLBACK_NAME = "opencode-box"
const FALLBACK_EMAIL = "box@localhost"

const text = (ran: Ran) => new TextDecoder().decode(ran.stdout).trim()
const tooLarge = (what: string) =>
  new BoxFailed({ reason: `the carry in is larger than ${CARRY_CAP_MIB} MiB (${what}); name a snapshot clone of the repository in box.repo so only the missing commits are sent` })

const ok = <A extends { readonly exitCode: number; readonly stderr: string }>(what: string) => (ran: A): Effect.Effect<A, BoxFailed> => {
  if (ran.exitCode === 0) return Effect.succeed(ran)
  return Effect.fail(new BoxFailed({ reason: `${what}: exit ${ran.exitCode} ${ran.stderr.trim()}` }))
}

const toBox = (error: InstaboxFailure | BoxFailed, what: string): BoxFailed => {
  if (error._tag === "BoxFailed") return error
  const said = Option.match(Option.fromUndefinedOr(error.message), { onNone: () => "", onSome: (message) => `: ${message}` })
  return new BoxFailed({ reason: `${what}: ${error.kind}${said}` })
}

/** The carry over `instabox` (the box side) and `home` (git and tar at home). */
export const carry = (instabox: Instabox, home: Run): Carry => {
  const inBox = (box: BoxName, what: string, argv: ReadonlyArray<string>, stdin?: string): Effect.Effect<ExecResult, BoxFailed> =>
    instabox.exec(box, argv, stdin).pipe(
      Effect.mapError((error) => new BoxFailed({ reason: `${what}: ${error.kind}` })),
      Effect.flatMap(ok(what)),
    )
  const execIn = (box: BoxName, what: string, argv: ReadonlyArray<string>): Effect.Effect<ExecResult, BoxFailed> =>
    instabox.exec(box, argv).pipe(Effect.mapError((error) => new BoxFailed({ reason: `${what}: ${error.kind}` })))
  const atHome = (cwd: string, what: string, argv: ReadonlyArray<string>, stdin?: Uint8Array) => Effect.flatMap(home(cwd, argv, stdin), ok(what))
  const runStream = <A, R>(
    box: BoxName,
    what: string,
    argv: ReadonlyArray<string>,
    io: BoxStreamIo<A, BoxFailed, R>,
  ): Effect.Effect<BoxStreamResult<A>, BoxFailed, R> => {
    const stream = Option.fromUndefinedOr(instabox.stream)
    if (Option.isNone(stream)) return Effect.fail(new BoxFailed({ reason: `${what}: this instabox seam cannot stream a carry` }))
    return stream.value(box, argv, io).pipe(Effect.mapError((error) => toBox(error, what)))
  }
  const atHomeText = (cwd: string, what: string, argv: ReadonlyArray<string>) => Effect.map(atHome(cwd, what, argv), text)
  /** Which of `objects` are commits home's repository at `cwd` has: one git cat-file over them all. */
  const homeHas = (cwd: string, objects: ReadonlyArray<string>) =>
    Option.match(Option.liftPredicate(objects, (asked) => asked.length > 0), {
      onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
      onSome: (asked) =>
        Effect.map(
          atHome(cwd, "ask home which of the box clone's commits it has", ["git", "cat-file", "--batch-check=%(objectname) %(objecttype)"], new TextEncoder().encode(asked.join("\n") + "\n")),
          (ran): ReadonlyArray<string> =>
            text(ran)
              .split("\n")
              .map((line) => line.trim().split(" "))
              .filter(([, kind]) => kind === "commit")
              .map(([object = ""]) => object),
        ),
    })
  const gitConfig = (directory: string, key: string, fallback: string) =>
    Effect.map(home(directory, ["git", "config", key]), (ran) => Option.getOrElse(Option.liftPredicate(text(ran), (value) => ran.exitCode === 0 && value !== ""), () => fallback))

  /** Stream a home process's stdout into a box command's stdin; past `cap` bytes it stops and fails, nothing held whole. */
  const feed = (box: BoxName, what: string, cwd: string, homeArgv: ReadonlyArray<string>, boxArgv: ReadonlyArray<string>, cap: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* home.spawn(cwd, homeArgv)
        let sent = 0
        let over = false
        const limited = source.stdout.pipe(
          Stream.tap((chunk) =>
            Effect.sync(() => {
              sent += chunk.byteLength
              if (sent > cap) over = true
            }),
          ),
          Stream.takeUntil(() => over),
        )
        const boxRan = yield* runStream(box, what, boxArgv, {
          stdin: limited,
          stdout: (out) => Stream.mkString(Stream.decodeText(out.pipe(Stream.mapError((error) => new BoxFailed({ reason: `${what} in the box: ${error.message}` }))))),
        })
        // Past the cap the home process is stopped here (its scope closes) before it is awaited: never let a large
        // stream keep writing into a pipe nobody reads.
        if (over) return yield* tooLarge(what)
        const [sourceErr, sourceCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(source.stderr.pipe(Stream.mapError((error) => new BoxFailed({ reason: `${what}: ${error.message}` }))))),
            source.exitCode.pipe(Effect.mapError((error) => new BoxFailed({ reason: `${what}: ${error.message}` }))),
          ],
          { concurrency: 2 },
        )
        if (sourceCode !== 0) return yield* new BoxFailed({ reason: `${what}: exit ${sourceCode} ${sourceErr.trim()}` })
        if (boxRan.exitCode !== 0) return yield* new BoxFailed({ reason: `${what} in the box: exit ${boxRan.exitCode} ${boxRan.stderr.trim()}` })
      }),
    )

  /** Stream a box command's stdout into a home process's stdin. */
  const receive = (box: BoxName, what: string, cwd: string, boxArgv: ReadonlyArray<string>, homeArgv: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const boxRan = yield* runStream(box, what, boxArgv, {
          stdout: (out) =>
            Effect.gen(function* () {
              const sink = yield* home.spawn(cwd, homeArgv, out)
              const [err, code] = yield* Effect.all(
                [
                  Stream.mkString(Stream.decodeText(sink.stderr.pipe(Stream.mapError((error) => new BoxFailed({ reason: `${what}: ${error.message}` }))))),
                  sink.exitCode.pipe(Effect.mapError((error) => new BoxFailed({ reason: `${what}: ${error.message}` }))),
                ],
                { concurrency: 2 },
              )
              if (code !== 0) return yield* new BoxFailed({ reason: `${what}: exit ${code} ${err.trim()}` })
              return true as const
            }),
        })
        if (boxRan.exitCode !== 0) return yield* new BoxFailed({ reason: `${what} in the box: exit ${boxRan.exitCode} ${boxRan.stderr.trim()}` })
      }),
    )

  const setupIn = (box: BoxName, command: string, limit: number) =>
    Effect.gen(function* () {
      const ran = yield* execIn(box, "run setup in the box", ["sh", "-c", SETUP, "sh", command, String(limit)])
      if (ran.exitCode === 0) return
      const tail = yield* Effect.match(execIn(box, "read the setup log", ["sh", "-c", TAIL]), {
        onFailure: () => "",
        onSuccess: (read) => read.stdout.trim().slice(-4000),
      })
      let how = `exit ${ran.exitCode}`
      if (ran.exitCode === 124) how = `timed out after ${limit}s`
      const said = Option.match(Option.liftPredicate(tail, (text) => text !== ""), { onNone: () => "", onSome: (text) => `: ${text}` })
      return yield* new BoxFailed({ reason: `setup failed: ${how}${said}` })
    })

  const into = (box: BoxName, config: RecordedConfig) =>
    Effect.gen(function* () {
      for (const workspace of Option.toArray(Option.fromUndefinedOr(config.workspace))) {
        const name = yield* gitConfig(workspace.directory, "user.name", FALLBACK_NAME)
        const email = yield* gitConfig(workspace.directory, "user.email", FALLBACK_EMAIL)
        const tip = yield* atHomeText(workspace.directory, "read the branch head at home", ["git", "rev-parse", "--verify", `refs/heads/${workspace.branch}^{commit}`])
        yield* Option.match(Option.fromUndefinedOr(config.repo), {
          onNone: () =>
            Effect.gen(function* () {
              yield* feed(box, "bundle the branch at home", workspace.directory, ["git", "bundle", "create", "-", workspace.branch], ["sh", "-c", PUT, "sh", ".box/carry.bundle"], CARRY_CAP_BYTES)
              yield* inBox(box, "clone the branch in the box", ["sh", "-c", SEED, "sh", workspace.branch, name, email])
            }),
          onSome: (repo) =>
            Effect.gen(function* () {
              const refs = yield* inBox(box, "read the box clone's refs", ["sh", "-c", BOX_REFS, "sh", repo])
              const tips = [...new Set(refs.stdout.split("\n").map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/.test(line)))]
              // Only the box's tips home HAS count as haves: a ref the box has and home lacks (a newer main in the
              // snapshot, a tag, a remote branch) would stop git bundle with "bad object". One call at home asks for
              // all of them; with none in common the bundle is the whole branch, under the cap.
              const haves = yield* homeHas(workspace.directory, tips)
              const hasTip = (yield* execIn(box, "check the box clone for the branch head", ["sh", "-c", HAS, "sh", repo, tip])).exitCode === 0
              if (hasTip) {
                yield* inBox(box, "check out the branch head in the box workspace", ["sh", "-c", CHECKOUT, "sh", repo, workspace.branch, name, email, "", tip])
              } else {
                yield* feed(
                  box,
                  "bundle the branch at home",
                  workspace.directory,
                  ["git", "bundle", "create", "-", workspace.branch, ...haves.map((have) => `^${have}`)],
                  ["sh", "-c", PUT, "sh", ".box/carry.bundle"],
                  CARRY_CAP_BYTES,
                )
                yield* inBox(box, "check out the branch head in the box workspace", ["sh", "-c", CHECKOUT, "sh", repo, workspace.branch, name, email, ".box/carry.bundle", tip])
              }
            }),
        })
        for (const unit of Option.toArray(Option.fromUndefinedOr(workspace.unit))) {
          yield* feed(box, "pack the unit's files at home", unit, ["env", "COPYFILE_DISABLE=1", "tar", "-cf", "-", "."], ["sh", "-c", PUT, "sh", ".box/carry.tar"], CARRY_CAP_BYTES)
          yield* inBox(box, "unpack the unit's files in the box", ["sh", "-c", UNIT_UNPACK])
        }
      }
      const setup = Option.fromUndefinedOr(config.setup)
      if (Option.isSome(setup)) {
        const limit = yield* setupTimeoutOf(config.setupTimeoutSeconds)
        yield* setupIn(box, setup.value, limit)
      }
    })

  const branchHome = (box: BoxName, workspace: BoxWorkspace, head: string) =>
    Effect.gen(function* () {
      if (head === "none") return
      if (head !== workspace.head) {
        const ref = `refs/box/${box}`
        yield* receive(box, "fetch the box's commits home", workspace.directory, ["sh", "-c", BUNDLE_OUT, "sh", workspace.head], ["sh", "-c", FETCH, "sh", ref])
        const current = text(yield* home(workspace.directory, ["git", "symbolic-ref", "--short", "-q", "HEAD"]))
        if (current === workspace.branch) yield* atHome(workspace.directory, "fast-forward the branch at home", ["git", "merge", "--ff-only", "-q", ref])
        else yield* atHome(workspace.directory, "fast-forward the branch at home", ["git", "fetch", "-q", ".", `${ref}:refs/heads/${workspace.branch}`])
      }
      yield* atHome(workspace.directory, `check the box's head ${head} is in ${workspace.branch} at home`, ["git", "merge-base", "--is-ancestor", head, `refs/heads/${workspace.branch}`])
    })

  const unitHome = (box: BoxName, unit: string) =>
    Effect.gen(function* () {
      const exists = yield* execIn(box, "check the unit directory in the box", ["sh", "-c", `test -d ${BOX_UNIT}`])
      if (exists.exitCode !== 0) return
      yield* receive(box, "unpack the unit's files at home", unit, ["sh", "-c", UNIT_OUT], ["tar", "-xf", "-"])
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

  return { into, out: withWorkspace(out) }
}
