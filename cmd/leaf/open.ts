/**
 * The Leaf review launcher a terminal runs: `bun <tree>/opencode/cmd/leaf/open.ts <review id> <generation>`. Plain Bun,
 * no OpenCode server, no shell: it takes only a review id and the generation its receipt named, finds this host's
 * private spool itself, reads the review's versioned, bounded launch descriptor, and opens only that generation: a
 * command for an earlier staging of the review (one pruned, one a retry replaced) does not open, and staged bytes that
 * no longer hash to the descriptor's digest are not shown. It claims the generation once (an exclusive create, so an old
 * or copied command cannot open it twice; an expired review or one that already has a result is not opened at all),
 * then runs the approved Leaf binary by argv with the terminal as its stdio, its environment only what a terminal
 * program needs and the series' own data root, and Leaf's result going to the generation's own folder. When Leaf ends
 * it records how (`exit.json`): never a verdict, which only Leaf writes; and when the generation it opened is no longer
 * the review's (pruned, replaced), it tells the person in the terminal that their verdict was not delivered. The
 * terminal owns the process: a server reload never touches it.
 *
 * `main` is the run; the plain-Bun entry at the end provides it the Bun platform (`@effect/platform-bun` BunServices,
 * pinned beside `effect` at the root) from the tree's own install, as `mods/update/trees.ts` COMMANDS declares it.
 *
 * Exit codes: Leaf's own once it ran; 2 for a bad id, generation or descriptor, 3 for a review that cannot open
 * (expired, already claimed, already answered, replaced, its bytes changed).
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Console, Effect, FileSystem, Match, Option, Path, Schema, Stdio } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { PlatformError } from "effect/PlatformError"
import { type Anchor, anchor, DATA, folder, isNotFound, LAUNCH_MAX_BYTES, Launch, layout, readIn, REVIEWS, root, SERIES, STAGING, stagedBytes, type Unsafe, writeWhole } from "@dotfiles/opencode-leaf/filestore/spool"
import { argvOf, envOf, PASSED } from "@dotfiles/opencode-leaf/process/leaf"
import { Generation, ReviewId } from "@dotfiles/opencode-leaf/review"

/** Why a review does not open. */
export class NotOpened extends Schema.TaggedError<NotOpened>()("NotOpened", { code: Schema.Int, message: Schema.String }) {}

const decodeLaunch = Schema.decodeUnknownEffect(Schema.fromJsonString(Launch))
const encodeExit = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ v: Schema.Literal(1), code: Schema.Int, at: Schema.Finite })))
const encoder = new TextEncoder()

/** The variables Leaf may get, read from this process's environment. */
const passed = Effect.forEach(PASSED, (name) => Effect.map(Config.option(Config.String(name)), (value) => [name, value] as const)).pipe(
  Effect.map((pairs) => new Map<string, Option.Option<string>>(pairs)),
  Effect.orElseSucceed(() => new Map<string, Option.Option<string>>()),
)

/** The review's launch descriptor as the spool holds it now: none when it is gone or does not read. */
const descriptor = (fs: FileSystem.FileSystem, path: Path.Path, spool: Anchor, id: ReviewId) =>
  readIn(fs, path, spool, REVIEWS(id), "launch.json", LAUNCH_MAX_BYTES).pipe(
    Effect.flatMap((file) =>
      Match.valueTags(file, {
        Bytes: (found) => decodeLaunch(new TextDecoder().decode(found.bytes)).pipe(Effect.option),
        Absent: () => Effect.succeedNone,
        Refused: () => Effect.succeedNone,
      }),
    ),
  )

/** Whether the bytes staged for `launch` now hash to the digest it names. */
const intact = (fs: FileSystem.FileSystem, path: Path.Path, spool: Anchor, launch: Launch) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    const staged = yield* stagedBytes(fs, path, spool, launch.id, launch.series, launch.kind)
    if (staged._tag !== "Bytes") return false
    return (yield* digest.digestHex(Digest.sha256, staged.bytes)) === launch.digest
  })

/** Opens generation `rawGeneration` of review `raw` from the spool at `rootDir`: Leaf's exit code once it ran. */
export const open = (rootDir: string, raw: string, rawGeneration: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const id = yield* Schema.decodeUnknownEffect(ReviewId)(raw).pipe(Effect.mapError(() => new NotOpened({ code: 2, message: `not a review id: ${raw.slice(0, 40)}` })))
    const generation = yield* Schema.decodeUnknownEffect(Generation)(rawGeneration).pipe(
      Effect.mapError(() => new NotOpened({ code: 2, message: `not a review generation: ${rawGeneration.slice(0, 40)}` })),
    )
    // The spool root opened once, as the plugin opens it: its ancestors may be links, the root itself never is.
    const opened = yield* anchor(fs, path, rootDir, false).pipe(Effect.mapError((error) => new NotOpened({ code: 2, message: `the spool is not this user's private folder: ${error.message}` })))
    if (Option.isNone(opened)) return yield* new NotOpened({ code: 3, message: `no review ${id} on this host` })
    const spool = opened.value
    const file = yield* readIn(fs, path, spool, REVIEWS(id), "launch.json", LAUNCH_MAX_BYTES).pipe(Effect.mapError((error) => new NotOpened({ code: 2, message: `the review's descriptor does not read: ${error.message}` })))
    const bytes = yield* Match.valueTags(file, {
      Bytes: (found) => Effect.succeed(found.bytes),
      Absent: () => Effect.fail(new NotOpened({ code: 3, message: `no review ${id} on this host` })),
      Refused: (refused) => Effect.fail(new NotOpened({ code: 2, message: refused.reason })),
    })
    const launch = yield* decodeLaunch(new TextDecoder().decode(bytes)).pipe(Effect.mapError(() => new NotOpened({ code: 2, message: "the review's descriptor is not a version 2 launch" })))
    if (launch.id !== id) return yield* new NotOpened({ code: 2, message: "the review's descriptor names another review" })
    if (launch.generation !== generation)
      return yield* new NotOpened({ code: 3, message: `this command is for an earlier submission of review ${id}, since replaced; open the newest receipt's command` })
    const files = layout(path, spool.dir, id, launch.series, generation)
    // Every folder Leaf is handed, and the one the claim and the end go in, reached from the root step by step.
    const unsafe = (error: Unsafe | PlatformError) => new NotOpened({ code: 2, message: `the review's folders are not the spool's: ${error.message}` })
    const present = (names: ReadonlyArray<string>) =>
      folder(fs, path, spool, names, false).pipe(
        Effect.mapError(unsafe),
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(new NotOpened({ code: 3, message: `review ${id} is missing ${names.join("/")}` })), onSome: Effect.succeed })),
      )
    yield* present(REVIEWS(id))
    const staging = yield* present(STAGING(id, generation))
    yield* present(DATA(launch.series))
    if (launch.kind === "plan") yield* present(SERIES(launch.series))
    const now = yield* Clock.currentTimeMillis
    if (now >= launch.expiresAt) return yield* new NotOpened({ code: 3, message: `review ${id} expired; ask the agent to request it again` })
    if (!(yield* intact(fs, path, spool, launch).pipe(Effect.mapError(unsafe))))
      return yield* new NotOpened({ code: 3, message: `review ${id}'s staged bytes are not the ones it was requested with; ask the agent to request it again` })
    if (yield* fs.lstat(path.join(staging, "outcome.json")).pipe(Effect.as(true), Effect.catchIf(isNotFound, () => Effect.succeed(false)), Effect.orElseSucceed(() => true)))
      return yield* new NotOpened({ code: 3, message: `review ${id} already has a result` })
    yield* fs
      .writeFile(path.join(staging, "claim"), encoder.encode(String(now)), { flag: "wx", mode: 0o600 })
      .pipe(Effect.mapError(() => new NotOpened({ code: 3, message: `review ${id} was already opened; one review opens once` })))

    const env = yield* passed
    const command = argvOf(launch.binary, launch.kind, launch.title, files)
    const code = yield* Effect.scoped(
      Effect.flatMap(
        spawner.spawn(
          ChildProcess.make(command[0] ?? launch.binary, command.slice(1), {
            env: envOf((name) => Option.flatten(Option.fromUndefinedOr(env.get(name))), files),
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            forceKillAfter: "5 seconds",
          }),
        ),
        (child) => child.exitCode,
      ),
    ).pipe(Effect.map(Number), Effect.orElseSucceed(() => 127))
    const at = yield* Clock.currentTimeMillis
    yield* writeWhole(fs, path, staging, "exit.json", encoder.encode(encodeExit({ v: 1, code, at }))).pipe(Effect.ignore)
    // The person who answered is told when their answer cannot be the review's: what they saw is no longer what it asks.
    const after = yield* descriptor(fs, path, spool, id).pipe(Effect.orElseSucceed(() => Option.none<Launch>()))
    const live = Option.exists(after, (found) => found.generation === generation) && (yield* intact(fs, path, spool, launch).pipe(Effect.orElseSucceed(() => false)))
    if (!live) yield* Console.error(`leaf review: review ${id} was replaced or forgotten while it was open; what you answered here was not delivered. Ask the agent to request it again.`)
    return code
  }).pipe(Effect.scoped, Effect.provide(Digest.layerWebCrypto))

/** The launcher's run: open the review generation the two arguments name, from this host's spool; say why when it does not open. */
export const main = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const rootDir = yield* root.pipe(Effect.orElseSucceed(() => ""))
    return yield* Match.value(args).pipe(
      Match.when((given) => given.length === 2 && rootDir !== "", ([raw, generation]) => open(rootDir, raw ?? "", generation ?? "")),
      Match.orElse(() => Effect.fail(new NotOpened({ code: 2, message: "usage: open.ts <review id> <generation>" }))),
    )
  }).pipe(Effect.catchTag("NotOpened", (refused) => Console.error(`leaf review: ${refused.message}`).pipe(Effect.as(refused.code))))

// The plain-Bun entry a terminal runs (mods/update/trees.ts COMMANDS): the Bun platform from the tree's own install.
if (import.meta.main)
  Stdio.Stdio.pipe(
    Effect.flatMap((stdio) => stdio.args),
    Effect.flatMap(main),
    Effect.flatMap((code) => Effect.sync(() => (process.exitCode = code))),
    Effect.provide(BunServices.layer),
    BunRuntime.runMain,
  )
