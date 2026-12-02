// The private spool on this host, under `$XDG_STATE_HOME/opencode/leaf-review`
// (else `~/.local/state/opencode/leaf-review`), every folder 0700 and every file
// 0600. Never the temp dir, a repository, a lane or the plugin tree.
//
//   series/<series>/plan.md     a plan series' staged bytes: one path for every
//                               round, so Leaf's own round history shows the change
//   reviews/<id>/changes.patch  a diff review's staged bytes
//   reviews/<id>/launch.json    the launch descriptor (`Launch`), written last: it names
//                               the generation and the digest of the staged bytes
//   reviews/<id>/<generation>/   one staging's own folder, never reused: a window
//                               opened on it can write only here
//     claim                     the launcher's one claim (exclusive create)
//     outcome.json              Leaf's result: only Leaf writes it
//     exit.json                 the launcher's record of how Leaf ended
//   leaf-data/<series>/         Leaf's data root for the series (its margins and
//                               rounds), apart from the owner's own Leaf data
//
// The root is opened once (`anchor`): the configured state folder's real path
// (its ancestors may be links: macOS's /var, a linked XDG state folder), then
// the root under it, a real directory of this user's (chmod succeeds only for
// its owner) made 0700, kept as the anchor: its canonical path and the directory
// held open (its device and inode name it only while held). From then on the root is a capability: every read, write
// and claim first finds the anchor still the same directory (else it refuses),
// then reaches its file one name at a time (`folder`), each name a fixed word or
// a validated review id, each step a real directory (never a link: `lstat`),
// made private (0700) on the way. A link or a non-directory anywhere below the
// root refuses the operation; nothing is read or written through it. A read
// checks the anchor again after it, and drops what it read when the root was
// swapped meanwhile. Every file is
// written to a fresh temporary name beside it (exclusive create, so a link
// planted at that name is never followed) and renamed into place, so a reader
// sees all of it or none. The launcher (`cmd/leaf/open.ts`) reaches the same
// files through `folder` and `Launch`.
import { Array as Arr, Clock, Config, Effect, FileSystem, Layer, Match, Option, Path, Schema, Semaphore, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { RESULT_MAX_BYTES } from "../result.ts"
import { Generation, Kind, ReviewId } from "../review.ts"
import { type Ended, type Folder, ResultFile, type Snapshot, Spool, SpoolFailed, type Staging } from "../service.ts"

/**
 * The launch descriptor, version 2: everything the launcher needs, and nothing a caller chose. It binds the launch to one
 * staging: its generation (where Leaf's result goes) and the digest of the bytes staged for it.
 */
export const Launch = Schema.Struct({
  v: Schema.Literal(2),
  id: ReviewId,
  generation: Generation,
  /** SHA-256 of the staged bytes, hex. */
  digest: Schema.String,
  series: ReviewId,
  kind: Kind,
  /** The approved Leaf binary's absolute path. */
  binary: Schema.String,
  /** A plan's title: a safe base name. */
  title: Schema.String,
  expiresAt: Schema.Finite,
})
export type Launch = typeof Launch.Type

/** The launcher's record of an end. */
export const Exit = Schema.Struct({ v: Schema.Literal(1), code: Schema.Int, at: Schema.Finite })

/** The largest launch descriptor read: 16 KiB. */
export const LAUNCH_MAX_BYTES = 16 * 1024

/** The largest staged snapshot read back: 8 MiB, a patch's ceiling (a plan's is 1 MiB). */
export const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024

/** The spool's root on this host. */
export const root = Effect.gen(function* () {
  const path = yield* Path.Path
  const state = yield* Config.option(Config.String("XDG_STATE_HOME"))
  const home = yield* Config.String("HOME")
  const base = Option.getOrElse(
    Option.filter(state, (dir) => path.isAbsolute(dir)),
    () => path.join(home, ".local", "state"),
  )
  return path.join(base, "opencode", "leaf-review")
})

/** Where each file of a review lives under `rootDir`: the paths Leaf is given, never a way to reach them. */
export const layout = (path: Path.Path, rootDir: string, id: ReviewId, series: ReviewId, generation: Generation) => {
  const review = path.join(rootDir, "reviews", id)
  const staging = path.join(review, generation)
  return {
    review,
    seriesDir: path.join(rootDir, "series", series),
    plan: path.join(rootDir, "series", series, "plan.md"),
    patch: path.join(review, "changes.patch"),
    launch: path.join(review, "launch.json"),
    staging,
    claim: path.join(staging, "claim"),
    outcome: path.join(staging, "outcome.json"),
    exit: path.join(staging, "exit.json"),
    data: path.join(rootDir, "leaf-data", series),
  }
}

export const isNotFound = (error: PlatformError) => error.reason._tag === "NotFound"

/** A folder another load of the plugin made first: OpenCode starts one load per location, several at once. */
const isAlreadyExists = (error: PlatformError) => error.reason._tag === "AlreadyExists"

/** Something below the root that is not what the spool made: a link, a file where a folder goes, a name that is no id. */
export class Unsafe extends Schema.TaggedError<Unsafe>()("Unsafe", { reason: Schema.String }) {}

/** A name one step below a folder: a word of letters, digits, `_` and `-` (a review id is one). */
const NAME = /^[A-Za-z0-9_-]{1,64}$/

/** The folders of the layout, by their names below the root. */
export const REVIEWS = (id: ReviewId) => ["reviews", id] as const
export const SERIES = (series: ReviewId) => ["series", series] as const
export const DATA = (series: ReviewId) => ["leaf-data", series] as const
export const STAGING = (id: ReviewId, generation: Generation) => ["reviews", id, generation] as const

/**
 * One step: `dir` must be a real directory, not a link; `make` creates it when absent, and one another load made
 * between the look and the make is as good (then looked at again, so a link planted there is still refused). Made
 * private on the way; one removed meanwhile (another location's pass) is absent.
 */
const step = (fs: FileSystem.FileSystem, dir: string, make: { readonly recursive: boolean } | false) =>
  fs.lstat(dir).pipe(
    Effect.map(Option.some),
    Effect.catchIf(isNotFound, () =>
      Match.value(make).pipe(
        Match.when(false, () => Effect.succeedNone),
        Match.orElse((how) =>
          fs.makeDirectory(dir, { recursive: how.recursive, mode: 0o700 }).pipe(Effect.catchIf(isAlreadyExists, () => Effect.void), Effect.andThen(fs.lstat(dir)), Effect.map(Option.some)),
        ),
      ),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (info) =>
          Match.value(info.type).pipe(
            Match.when("Directory", () => fs.chmod(dir, 0o700).pipe(Effect.as(Option.some(dir)), Effect.catchIf(isNotFound, () => Effect.succeedNone))),
            Match.orElse((type) => Effect.fail(new Unsafe({ reason: `${dir} is a ${type}, not the spool's folder` }))),
          ),
      }),
    ),
  )

/**
 * The opened spool root: its canonical absolute path and the directory itself, held open. An inode number is reused
 * once its file is freed (at once on Linux), so a device and inode compare names one directory only while a handle
 * holds it: the anchor keeps the handle, never the bare numbers, and `same` compares against it.
 */
export interface Anchor {
  readonly dir: string
  readonly pin: FileSystem.File
}

/**
 * Opens the spool root configured at `rootDir`, once: the real path of its parent (made when `make`; links above the
 * root are the user's environment and are followed here only), then the root itself, which must be a real directory
 * (never a link), this user's (its chmod to 0700 succeeds only for its owner) and private. None when it is absent and
 * `make` is false. The root stays open (pinned) until the caller's scope closes.
 */
export const anchor = (fs: FileSystem.FileSystem, path: Path.Path, rootDir: string, make: boolean) =>
  Effect.gen(function* () {
    const parent = path.dirname(rootDir)
    if (make) yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 })
    const canonical = yield* fs.realPath(parent).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isNotFound, () => Effect.succeedNone),
    )
    if (Option.isNone(canonical)) return Option.none<Anchor>()
    const found = yield* step(fs, path.join(canonical.value, path.basename(rootDir)), make && { recursive: false })
    if (Option.isNone(found)) return Option.none<Anchor>()
    // `/.` requires directory traversal, even if a FIFO replaced the root after step's lstat. While the handle is
    // held, its inode is never freed. The name itself must still lstat as that same directory (never a link).
    const pin = yield* fs.open(`${found.value}/.`, { flag: "r", noFollow: true })
    const pinned = yield* pin.stat
    if (pinned.type !== "Directory") return yield* new Unsafe({ reason: `${found.value} changed while it was opened` })
    if ((pinned.mode & 0o777) !== 0o700) return yield* new Unsafe({ reason: `${found.value} is not private to this user` })
    const at: Anchor = { dir: found.value, pin }
    yield* same(fs, at)
    return Option.some(at)
  })

/**
 * The anchor's name still names the directory it holds open: a real directory with the held one's device and inode
 * (a compare that means "this one" only because the handle holds it), made private.
 */
export const same = (fs: FileSystem.FileSystem, at: Anchor) =>
  Effect.gen(function* () {
    const held = yield* at.pin.stat
    const info = yield* fs.lstat(at.dir).pipe(Effect.catchIf(isNotFound, () => Effect.fail(new Unsafe({ reason: `the spool's root ${at.dir} is gone` }))))
    if (info.type !== "Directory" || !sameFile(info, held)) return yield* new Unsafe({ reason: `the spool's root ${at.dir} is no longer the directory it was opened on` })
    yield* fs.chmod(at.dir, 0o700)
  })

/**
 * The folder `names` below the anchored root, reached one checked step at a time after the root is found the same:
 * none when a step is absent and `make` is false; `Unsafe` when the root was replaced, a step is a link or no
 * directory, or a name is no plain word.
 */
export const folder = (fs: FileSystem.FileSystem, path: Path.Path, at: Anchor, names: ReadonlyArray<string>, make: boolean) =>
  Effect.gen(function* () {
    const bad = names.filter((name) => !NAME.test(name))
    if (bad.length > 0) return yield* new Unsafe({ reason: `not a spool name: ${bad.join(", ").slice(0, 80)}` })
    yield* same(fs, at)
    let dir = Option.some(at.dir)
    for (const name of names) dir = yield* Option.match(dir, { onNone: () => Effect.succeedNone, onSome: (each) => step(fs, path.join(each, name), make && { recursive: false }) })
    return dir
  })

/** The bytes staged for review `id` of `series`: a plan's in its series' folder, a diff's in the review's. */
export const stagedBytes = (fs: FileSystem.FileSystem, path: Path.Path, at: Anchor, id: ReviewId, series: ReviewId, kind: Kind) =>
  Match.value(kind).pipe(
    Match.when("plan", () => readIn(fs, path, at, SERIES(series), "plan.md", SNAPSHOT_MAX_BYTES)),
    Match.orElse(() => readIn(fs, path, at, REVIEWS(id), "changes.patch", SNAPSHOT_MAX_BYTES)),
  )

/** Two looks at a file are at one file: the same device and inode. */
const sameFile = (a: FileSystem.File.Info, b: FileSystem.File.Info) => a.dev === b.dev && Option.makeEquivalence((x: bigint, y: bigint) => x === y)(a.ino, b.ino)

/** Why a file found at a name is not one to read: not a regular file, a second name for another file, too large. */
const unfit = (info: FileSystem.File.Info, max: number): Option.Option<string> =>
  Match.value(info).pipe(
    Match.when({ type: (type: FileSystem.File.Type) => type !== "File" }, (found) => Option.some(`is a ${found.type}, not a file`)),
    // A hard link: a file made elsewhere and linked in, never one Leaf or the spool wrote here.
    Match.when((found: FileSystem.File.Info) => Option.exists(found.nlink, (count) => count > 1n), () => Option.some("has another name (a hard link), so it was not written here")),
    Match.when((found: FileSystem.File.Info) => Number(found.size) > max, () => Option.some(`is over ${max} bytes`)),
    Match.orElse(() => Option.none<string>()),
  )

/**
 * A file's bytes in a checked folder when it is a regular file, its only name, no larger than `max`; what else is
 * there, said. The name's first look only keeps a read from opening what is no file (a FIFO would block it); it is no
 * identity. What is judged is the file opened without following a link (its type, links and size, from the handle),
 * its bytes come from the handle, and the name is looked at last, while the handle still holds the file: the same
 * device and inode then mean the name named this very file from the open to that look (no later file can have its
 * number while it is held), else the read is refused.
 */
export const readBounded = (fs: FileSystem.FileSystem, file: string, max: number, checkFolder: Effect.Effect<void, PlatformError | Unsafe> = Effect.void) =>
  Effect.gen(function* () {
    const refused = (why: string) => ResultFile.cases.Refused.make({ reason: `${file} ${why}` })
    const before = unfit(yield* fs.lstat(file), max)
    if (Option.isSome(before)) return refused(before.value)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Linux and Darwin open a FIFO read/write without waiting for another endpoint. If one appeared after
        // lstat, fstat below refuses it. Neither truncates a regular file nor follows a final symlink.
        const handle = yield* fs.open(file, { flag: "r+", noFollow: true })
        const opened = yield* handle.stat
        const after = unfit(opened, max)
        if (Option.isSome(after)) return refused(after.value)
        yield* checkFolder
        const bytes = Option.getOrElse(yield* handle.readAlloc(Number(opened.size)), () => new Uint8Array())
        if (bytes.length !== Number(opened.size)) return refused("changed while it was read")
        yield* checkFolder
        if (!sameFile(yield* fs.lstat(file), opened)) return refused("changed while it was read")
        return ResultFile.cases.Bytes.make({ bytes })
      }),
    ).pipe(
      Effect.catchTag("Unsafe", (unsafe) => Effect.succeed(refused(unsafe.reason))),
      Effect.catchIf((error) => !isNotFound(error), () => Effect.succeed(refused("changed while it was read"))),
    )
  }).pipe(Effect.catchIf(isNotFound, () => Effect.succeed(ResultFile.cases.Absent.make({}))))

/** The file `name` under `names`: do not return bytes if a checked directory was replaced with a link or other wrong type. */
export const readIn = (fs: FileSystem.FileSystem, path: Path.Path, at: Anchor, names: ReadonlyArray<string>, name: string, max: number) => {
  const locate = folder(fs, path, at, names, false)
  const check = locate.pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.fail(new Unsafe({ reason: "the spool folder went away while the file was read" })),
      onSome: () => Effect.void,
    })),
  )
  return locate.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(ResultFile.cases.Absent.make({})),
        onSome: (dir) => readBounded(fs, path.join(dir, name), max, check),
      }),
    ),
    Effect.tap(() => same(fs, at)),
    Effect.catchTag("Unsafe", (unsafe) => Effect.succeed(ResultFile.cases.Refused.make({ reason: unsafe.reason }))),
  )
}

/** Writes `bytes` whole as `name` in the checked folder `dir`: a fresh private temporary name (never through a link), renamed into place. */
export const writeWhole = (fs: FileSystem.FileSystem, path: Path.Path, dir: string, name: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const temporary = path.join(dir, `.${name}.partial`)
    // A torn earlier write, or a link planted at the temporary name: removed (a link itself, never its target).
    yield* fs.remove(temporary).pipe(Effect.catchIf(isNotFound, () => Effect.void))
    yield* fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
    yield* fs.rename(temporary, path.join(dir, name))
  })

const failed = (what: string) => (error: PlatformError | Unsafe) => new SpoolFailed({ message: `${what}: ${Match.valueTags(error, { Unsafe: (unsafe) => unsafe.reason, PlatformError: (platform) => platform.message })}` })

const encodeLaunch = Schema.encodeSync(Schema.fromJsonString(Launch))
const decodeLaunch = Schema.decodeUnknownEffect(Schema.fromJsonString(Launch))
const decodeExit = Schema.decodeUnknownEffect(Schema.fromJsonString(Exit))
const encoder = new TextEncoder()

/** A folder the spool needs present: made when absent. */
const made = (fs: FileSystem.FileSystem, path: Path.Path, at: Anchor, names: ReadonlyArray<string>) =>
  Effect.flatMap(
    folder(fs, path, at, names, true),
    Option.match({ onNone: () => Effect.fail(new Unsafe({ reason: `${names.join("/")} vanished while it was made` })), onSome: Effect.succeed }),
  )

/**
 * The passes of every load of the plugin in this process forget one folder at a time. A server loads the plugin once
 * per location, all in one process, and their passes may forget the same orphan at once: a series is two folders, so
 * without this two passes could each win one of them and both report it. One at a time, the first removes both and the
 * next finds nothing.
 */
const forgetting = Semaphore.makeUnsafe(1)

/** The spool configured at `rootDir`, on the host's files: its root opened once, as `anchor` says. */
export const layerAt = (rootDir: string) =>
  Layer.effect(
    Spool,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const at = yield* anchor(fs, path, rootDir, true).pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(new Unsafe({ reason: `${rootDir} vanished while it was made` })), onSome: Effect.succeed })),
        Effect.orDie,
      )
      const reviews = yield* made(fs, path, at, ["reviews"]).pipe(Effect.orDie)

      const stage = (staging: Staging) =>
        Effect.gen(function* () {
          const review = yield* made(fs, path, at, REVIEWS(staging.id))
          yield* made(fs, path, at, DATA(staging.series))
          yield* Match.value(staging.kind).pipe(
            Match.when("plan", () => Effect.flatMap(made(fs, path, at, SERIES(staging.series)), (series) => writeWhole(fs, path, series, "plan.md", staging.bytes))),
            Match.orElse(() => writeWhole(fs, path, review, "changes.patch", staging.bytes)),
          )
          // This staging's own folder, then the descriptor naming it, last.
          yield* made(fs, path, at, STAGING(staging.id, staging.generation))
          const launch: Launch = { v: 2, id: staging.id, generation: staging.generation, digest: staging.digest, series: staging.series, kind: staging.kind, binary: staging.binary, title: staging.title, expiresAt: staging.expiresAt }
          yield* writeWhole(fs, path, review, "launch.json", encoder.encode(encodeLaunch(launch)))
        }).pipe(Effect.mapError(failed(`staging ${staging.id}`)))

      /**
       * Removes the folder `names` when it is there: reached step by step, so a link on the way refuses it. Another
       * location's pass may forget the same folder at the same time, so the folder is first renamed, whole and at once,
       * into a fresh private folder beside it (a name no listing reads): one pass wins it and removes it alone; a pass
       * that finds it gone already has nothing to do.
       */
      const removeFolder = (names: ReadonlyArray<string>) =>
        folder(fs, path, at, names, false).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(false),
              onSome: (dir) =>
                Effect.acquireUseRelease(
                  fs.makeTempDirectory({ directory: path.dirname(dir), prefix: ".gone-" }),
                  (gone) => fs.rename(dir, path.join(gone, "folder")).pipe(Effect.as(true), Effect.catchIf(isNotFound, () => Effect.succeed(false))),
                  // A folder left behind is never listed (no review id names it), so a failed remove harms nothing.
                  (gone) => fs.remove(gone, { recursive: true }).pipe(Effect.exit, Effect.asVoid),
                ),
            }),
          ),
        )

      const decodeId = Schema.decodeUnknownOption(ReviewId)
      /**
       * The folders directly under `top` named by a review id, each with its last change; a link, a file or any other
       * name is never listed, so nothing but the plugin's own folders can be forgotten. One with no modification time reads
       * as changed `now`.
       */
      const under = (top: string, now: number) =>
        folder(fs, path, at, [top], false).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed<ReadonlyArray<{ readonly id: ReviewId; readonly modifiedAt: number }>>([]),
              onSome: (dir) =>
                fs.readDirectory(dir).pipe(
                  Effect.flatMap((names) =>
                    Effect.forEach(Arr.getSomes(names.map((name) => decodeId(name))), (id) =>
                      fs.lstat(path.join(dir, id)).pipe(
                        Effect.map((info) =>
                          Option.map(Option.liftPredicate(info, (each) => each.type === "Directory"), (each) => ({
                            id,
                            modifiedAt: Option.getOrElse(Option.map(each.mtime, (date) => date.getTime()), () => now),
                          })),
                        ),
                        Effect.catchIf(isNotFound, () => Effect.succeed(Option.none())),
                      ),
                    ),
                  ),
                  Effect.map(Arr.getSomes),
                ),
            }),
          ),
        )
      const folders = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const reviewFolders = yield* under("reviews", now)
        const seriesFolders = [...(yield* under("series", now)), ...(yield* under("leaf-data", now))]
        const latest = new Map<ReviewId, number>()
        for (const each of seriesFolders) latest.set(each.id, Math.max(each.modifiedAt, Option.getOrElse(Option.fromUndefinedOr(latest.get(each.id)), () => 0)))
        return [
          ...reviewFolders.map((each): Folder => ({ kind: "review", id: each.id, modifiedAt: each.modifiedAt })),
          ...Array.from(latest, ([id, modifiedAt]): Folder => ({ kind: "series", id, modifiedAt })),
        ]
      }).pipe(Effect.mapError(failed("listing the spool's folders")))

      return Spool.of({
        stage,
        folders,
        forget: (each) =>
          Match.value(each.kind).pipe(
            Match.when("review", () => removeFolder(REVIEWS(each.id))),
            Match.orElse(() => Effect.zipWith(removeFolder(SERIES(each.id)), removeFolder(DATA(each.id)), (plan, data) => plan || data)),
            forgetting.withPermits(1),
            Effect.mapError(failed(`forgetting ${each.kind} ${each.id}`)),
          ),
        discard: (id, series) =>
          Effect.gen(function* () {
            yield* removeFolder(REVIEWS(id))
            yield* Option.match(series, {
              onNone: () => Effect.void,
              onSome: (each) => removeFolder(SERIES(each)).pipe(Effect.andThen(removeFolder(DATA(each))), Effect.asVoid),
            })
          }).pipe(Effect.mapError(failed(`discarding ${id}`))),
        staged: (id) =>
          readIn(fs, path, at, REVIEWS(id), "launch.json", LAUNCH_MAX_BYTES).pipe(
            Effect.flatMap((file) =>
              Match.valueTags(file, {
                Bytes: () => Effect.succeed(true),
                Absent: () => Effect.succeed(false),
                Refused: (refused) => Effect.fail(new Unsafe({ reason: refused.reason })),
              }),
            ),
            Effect.mapError(failed(`reading ${id}`)),
          ),
        result: (id, generation) => readIn(fs, path, at, STAGING(id, generation), "outcome.json", RESULT_MAX_BYTES).pipe(Effect.mapError(failed(`reading ${id}'s result`))),
        ended: (id, generation) =>
          readIn(fs, path, at, STAGING(id, generation), "exit.json", LAUNCH_MAX_BYTES).pipe(
            Effect.flatMap((file) =>
              Match.valueTags(file, {
                Bytes: (found) =>
                  decodeExit(new TextDecoder().decode(found.bytes)).pipe(
                    Effect.map((exit): Option.Option<Ended> => Option.some({ code: exit.code, at: exit.at })),
                    Effect.orElseSucceed(() => Option.some<Ended>({ code: -1, at: 0 })),
                  ),
                Refused: () => Effect.succeed(Option.some<Ended>({ code: -1, at: 0 })),
                Absent: () => Effect.succeed(Option.none<Ended>()),
              }),
            ),
            Effect.mapError(failed(`reading ${id}'s end`)),
          ),
        snapshot: (id, series, kind) =>
          Effect.gen(function* () {
            const file = yield* readIn(fs, path, at, REVIEWS(id), "launch.json", LAUNCH_MAX_BYTES)
            if (file._tag !== "Bytes") return Option.none<Snapshot>()
            const launch = yield* decodeLaunch(new TextDecoder().decode(file.bytes)).pipe(Effect.option)
            if (Option.isNone(launch)) return Option.none<Snapshot>()
            const bytes = yield* stagedBytes(fs, path, at, id, series, kind)
            if (bytes._tag !== "Bytes") return Option.none<Snapshot>()
            return Option.some<Snapshot>({ generation: launch.value.generation, digest: launch.value.digest, bytes: bytes.bytes })
          }).pipe(Effect.mapError(failed(`reading ${id}'s snapshot`))),
        changes: fs.watch(reviews, { recursive: true }).pipe(Stream.catch(() => Stream.empty)),
      })
    }),
  )

/** The spool at this host's root. */
export const layer = Layer.unwrap(Effect.map(root, layerAt))
