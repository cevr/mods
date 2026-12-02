// The bytes a review shows, captured before the review exists. A plan is a
// regular Markdown file inside the session's worktree (its git top level, else
// its directory), read by its real path, so `..`, a symlink out of the tree, a
// directory or a device is refused, not followed. A diff is git's, run by the
// trusted binary in the session's directory with refs resolved to commits
// first (`rev-parse --verify --end-of-options`), `--no-ext-diff --no-textconv`,
// and `--` at the diff boundary: no shell, no external diff driver. A patch
// file is read as a plan is. Every capture is bounded (1 MiB for a plan, 8 MiB
// for a diff) and refused, never truncated, past it.
import { Effect, FileSystem, Layer, Match, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { parsePatch } from "../patch.ts"
import { type Captured, type ChangeSource, SourceRefused, Sources } from "../service.ts"

export const PLAN_MAX_BYTES = 1024 * 1024
export const PATCH_MAX_BYTES = 8 * 1024 * 1024

/** A word as JSON shows it, quoted. */
export const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String))

const invalid = (message: string) => new SourceRefused({ code: "invalid_source", message })

/** A capture that is a diff Leaf can show, or refused before any review exists. */
const unified = (captured: Captured): Effect.Effect<Captured, SourceRefused> =>
  Match.valueTags(parsePatch(new TextDecoder().decode(captured.bytes)), {
    Patch: () => Effect.succeed(captured),
    NotPatch: (not) => Effect.fail(invalid(`${captured.label} is not a unified diff Leaf can show (${not.reason})`)),
  })

/** A path or ref as a caller gave it: no control characters, nothing a program could read as a flag. */
export const plainWord = (word: string) =>
  Match.value(word).pipe(
    Match.when((text) => text.trim() === "", () => Effect.fail(invalid("it is empty"))),
    Match.when((text) => text.startsWith("-"), () => Effect.fail(invalid(`${quoted(word)} looks like a flag`))),
    Match.when((text) => /\p{Cc}/u.test(text), () => Effect.fail(invalid(`${quoted(word)} holds a control character`))),
    Match.orElse((text) => Effect.succeed(text)),
  )

/** A title Leaf shows for a plan: the base name with anything but plain characters dropped. */
export const titleOf = (name: string) =>
  Option.getOrElse(Option.liftPredicate(name.replace(/[^A-Za-z0-9._ -]/g, ""), (kept) => kept.replace(/^[-.]+/, "") !== ""), () => "plan.md").replace(/^[-.]+/, "")

/**
 * Settings a repository's own config could change the patch with, pinned: Leaf reads git's default format. The
 * owner's global and the system config are not read at all (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`).
 */
const PINNED = ["-c", "core.quotepath=off", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.relative=false", "-c", "color.ui=never", "-c", "diff.external="]

/** Output read so far. */
interface Collected {
  readonly size: number
  readonly chunks: ReadonlyArray<Uint8Array>
}

export const layer = (git: string) =>
  Layer.effect(
    Sources,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      /** Git's stdout for `args` in `cwd`, at most `max` bytes; its exit code beside it. */
      const run = (cwd: string, args: ReadonlyArray<string>, max: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(git, ["--no-pager", ...PINNED, ...args], {
                cwd,
                stdin: "ignore",
                stderr: "ignore",
                env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
                forceKillAfter: "2 seconds",
                extendEnv: true,
              }),
            )
            const chunks = yield* handle.stdout.pipe(
              Stream.scan((): Collected => ({ size: 0, chunks: [] }), (acc: Collected, chunk: Uint8Array): Collected => ({ size: acc.size + chunk.byteLength, chunks: [...acc.chunks, chunk] })),
              Stream.takeUntil((acc: Collected) => acc.size > max),
              Stream.runLast,
            )
            const collected = Option.getOrElse(chunks, (): Collected => ({ size: 0, chunks: [] }))
            if (collected.size > max) return { code: -1, bytes: new Uint8Array(), over: true }
            const code = yield* handle.exitCode
            const bytes = new Uint8Array(collected.size)
            collected.chunks.reduce((offset, chunk) => {
              bytes.set(chunk, offset)
              return offset + chunk.byteLength
            }, 0)
            return { code: Number(code), bytes, over: false }
          }),
        ).pipe(Effect.mapError((error) => invalid(`git could not run: ${error.message}`)))

      const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim()

      /** The worktree a session's files must be inside: git's top level, else the directory itself, by real path. */
      const worktree = (directory: string) =>
        run(directory, ["rev-parse", "--show-toplevel"], 4096).pipe(
          Effect.map((found) => Option.filter(Option.some(text(found.bytes)), (top) => found.code === 0 && top !== "")),
          Effect.orElseSucceed(() => Option.none<string>()),
          Effect.flatMap((top) => fs.realPath(Option.getOrElse(top, () => directory))),
          Effect.mapError(() => invalid(`the session's directory ${directory} does not read`)),
        )

      /** A caller's file inside the session's worktree: regular, of an allowed extension, within `max` bytes. */
      const file = (directory: string, given: string, extensions: ReadonlyArray<string>, max: number) =>
        Effect.gen(function* () {
          const word = yield* plainWord(given)
          const top = yield* worktree(directory)
          const real = yield* fs.realPath(path.resolve(directory, word)).pipe(Effect.mapError(() => invalid(`${quoted(word)} does not exist`)))
          const inside = path.relative(top, real)
          if (inside === "" || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return yield* invalid(`${quoted(word)} is outside the session's worktree`)
          if (!extensions.includes(path.extname(real).toLowerCase())) return yield* invalid(`${quoted(word)} is not a ${extensions.join(" or ")} file`)
          const info = yield* fs.stat(real).pipe(Effect.mapError(() => invalid(`${quoted(word)} does not read`)))
          if (info.type !== "File") return yield* invalid(`${quoted(word)} is a ${info.type}, not a file`)
          if (Number(info.size) > max) return yield* invalid(`${quoted(word)} is over ${max} bytes`)
          const bytes = yield* fs.readFile(real).pipe(Effect.mapError(() => invalid(`${quoted(word)} does not read`)))
          if (bytes.byteLength > max) return yield* invalid(`${quoted(word)} is over ${max} bytes`)
          if (text(bytes) === "") return yield* new SourceRefused({ code: "empty", message: `${quoted(word)} is empty` })
          return { bytes, name: path.basename(real) }
        })

      /** A ref resolved to its commit's full hex, or refused. */
      const commit = (directory: string, ref: string) =>
        plainWord(ref).pipe(
          Effect.flatMap((word) => run(directory, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${word}^{commit}`], 4096)),
          Effect.flatMap((found) =>
            Match.value(text(found.bytes)).pipe(
              Match.when((sha) => found.code === 0 && /^[0-9a-f]{40,64}$/.test(sha), (sha) => Effect.succeed(sha)),
              Match.orElse(() => Effect.fail(invalid(`${quoted(ref)} is not a commit here`))),
            ),
          ),
        )

      const mergeBase = (directory: string, left: string, right: string) =>
        run(directory, ["merge-base", left, right], 4096).pipe(
          Effect.flatMap((found) =>
            Match.value(text(found.bytes)).pipe(
              Match.when((sha) => found.code === 0 && /^[0-9a-f]{40,64}$/.test(sha), (sha) => Effect.succeed(sha)),
              Match.orElse(() => Effect.fail(invalid("the two commits share no history"))),
            ),
          ),
        )

      /** The branch's base as Leaf resolves one: the first of origin/HEAD, origin/main, origin/master, main, master that is a commit. */
      const defaultBase = (directory: string) =>
        Effect.firstSuccessOf(["origin/HEAD", "origin/main", "origin/master", "main", "master"].map((ref) => commit(directory, ref).pipe(Effect.map((sha) => ({ ref, sha }))))).pipe(
          Effect.mapError(() => invalid("no base branch found (origin/HEAD, origin/main, origin/master, main, master); name one with base")),
        )

      const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"]
      const short = (sha: string) => sha.slice(0, 8)

      const diff = (directory: string, args: ReadonlyArray<string>, label: string, emptyHint: string) =>
        run(directory, [...DIFF, ...args], PATCH_MAX_BYTES).pipe(
          Effect.flatMap((found): Effect.Effect<Captured, SourceRefused> =>
            Match.value(found).pipe(
              Match.when({ over: true }, () => Effect.fail(invalid(`the diff is over ${PATCH_MAX_BYTES} bytes; review a narrower range or a patch`))),
              Match.when({ code: (code: number) => code !== 0 }, () => Effect.fail(invalid(`git diff failed (exit ${found.code}); is ${directory} a git repository?`))),
              Match.when((done) => text(done.bytes) === "", () => Effect.fail(new SourceRefused({ code: "empty", message: `no changes in ${label}. ${emptyHint}` }))),
              Match.orElse((done) => Effect.succeed({ bytes: done.bytes, label, title: "changes" })),
            ),
          ),
        )

      const changes = (directory: string, source: ChangeSource): Effect.Effect<Captured, SourceRefused> =>
        Effect.flatMap(capture(directory, source), unified)

      const capture = (directory: string, source: ChangeSource): Effect.Effect<Captured, SourceRefused> =>
        Match.valueTags(source, {
          working: () => diff(directory, ["--"], "changes (working tree: tracked, unstaged)", "Untracked files are not in it: stage them and review staged, or supply a patch."),
          staged: () => diff(directory, ["--cached", "--"], "changes (staged: the index)", "Stage the changes first, or review working."),
          branch: (branch) =>
            Effect.gen(function* () {
              const base = yield* Option.match(Option.fromUndefinedOr(branch.base), {
                onNone: () => defaultBase(directory),
                onSome: (ref) => commit(directory, ref).pipe(Effect.map((sha) => ({ ref, sha }))),
              })
              const head = yield* commit(directory, "HEAD")
              const from = yield* mergeBase(directory, base.sha, head)
              return yield* diff(directory, [from, head, "--"], `changes (branch: ${base.ref} at ${short(from)} to HEAD ${short(head)})`, "The branch has no commits past its base.")
            }),
          range: (range) =>
            Effect.gen(function* () {
              const from = yield* commit(directory, range.from)
              const to = yield* commit(directory, range.to)
              const left = yield* Match.value(range.mergeBase === true).pipe(
                Match.when(true, () => mergeBase(directory, from, to)),
                Match.orElse(() => Effect.succeed(from)),
              )
              return yield* diff(directory, [left, to, "--"], `changes (range ${short(left)}..${short(to)})`, "The two commits are the same tree.")
            }),
          patch: (patch) =>
            file(directory, patch.path, [".diff", ".patch"], PATCH_MAX_BYTES).pipe(Effect.map((found) => ({ bytes: found.bytes, label: `changes (patch ${found.name})`, title: "changes" }))),
        })

      return Sources.of({
        plan: (directory, given) =>
          file(directory, given, [".md", ".markdown"], PLAN_MAX_BYTES).pipe(Effect.map((found) => ({ bytes: found.bytes, label: `plan ${found.name}`, title: titleOf(found.name) }))),
        changes,
      })
    }),
  )
