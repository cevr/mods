// The kernel worker in a box (cmd/box "place"): the box needs bun and the worker's code. The code is carried in as a
// bundle built at home from this tree (the two worker programs bundled by bun, the psychoscript prelude beside them,
// and the parser they load, oxc-parser, with its home build), under its version: a digest of what it holds, the same
// on every host for the same tree. At the box's first cell the box says its home, its bun and the version it has
// (.box/kernel/VERSION); a box with another version (or none) gets the bundle before the cell runs, and one whose
// parser build does not load there (another platform) installs the parser's own build with bun from the registry. A
// box with no bun is refused by name. Bindings a boxed worker keeps are in the box (.box/kernel/kept): the worker
// writes its own file and cannot reach a home path; they last as long as the box, through a home restart, and go at
// hand-back with it.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import type { Run } from "./process/run.ts"
import { BoxFailed } from "./service.ts"
import { sha256Hex } from "./sha256.ts"

/** The worker bundle as carried: its version, the gzipped tar as base64 (the exec's stdin), and the tar's bytes. */
export interface WorkerBundle {
  readonly version: string
  readonly archive: string
  readonly bytes: number
}

/** The largest bundle carried in: what a build here makes is about 2.5 MB gzipped (JS, the parser and its build). */
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024

/** Where a box keeps the worker (relative to the box user's home): one directory per version, and its own bindings. */
export const BOX_KERNEL = ".box/kernel"
export const BOX_KEPT = `${BOX_KERNEL}/kept`

/** The worker programs a box runs, by the name the kernel asks for (mods/kernel/worker/place.ts "programName"). */
export const PROGRAMS: ReadonlyArray<string> = ["program", "psycho-program"]

/** What a box says of itself: its home, its bun (empty when it has none) and the worker version it has (empty: none). */
export const PROBE = `printf '%s\\n' "$HOME"
if command -v bun >/dev/null 2>&1; then command -v bun; elif [ -x "$HOME/.bun/bin/bun" ]; then printf '%s\\n' "$HOME/.bun/bin/bun"; else echo; fi
cat ${BOX_KERNEL}/VERSION 2>/dev/null || true`

/** The box's answer to PROBE. */
export interface Probed {
  readonly home: string
  readonly bun: Option.Option<string>
  readonly version: Option.Option<string>
}

export const probedOf = (stdout: string): Option.Option<Probed> => {
  const [home = "", bun = "", version = ""] = stdout.split("\n").map((line) => line.trim())
  if (!home.startsWith("/")) return Option.none()
  const some = (text: string) => Option.liftPredicate(text, (said: string) => said !== "")
  return Option.some({ home, bun: some(bun), version: some(version) })
}

/**
 * Puts the bundle on stdin (base64 of a gzipped tar) at .box/kernel/<version> ($1) with bun ($2): unpacked beside the
 * one it replaces, its parser tried and, when its home build does not load here, installed from the registry; then
 * moved in place and named the box's version. A parser that still does not load fails it (exit 3) in those words.
 */
export const INSTALL = `set -e
d=${BOX_KERNEL}/$1
rm -rf "$d.new"
mkdir -p "$d.new" ${BOX_KEPT}
base64 -d | tar -xzf - -C "$d.new"
cd "$d.new"
if ! "$2" -e 'await import("oxc-parser")' >/dev/null 2>&1; then rm -rf node_modules; "$2" install --production >/dev/null 2>&1 || true; fi
if ! "$2" -e 'await import("oxc-parser")' >/dev/null 2>&1; then echo "the kernel worker's parser (oxc-parser) does not load in the box, nor could bun install it" >&2; exit 3; fi
cd - >/dev/null
rm -rf "$d"
mv "$d.new" "$d"
printf '%s' "$1" > ${BOX_KERNEL}/VERSION`

/** The words of a box with no bun. */
export const NO_BUN = "box: the box has no bun, so the kernel worker cannot run there (start it from a snapshot or template that has bun)"

const failed = (what: string) => (error: { readonly message: string }) => new BoxFailed({ reason: `${what}: ${error.message}` })

/** The bundle's package.json: the parser, at the version this tree has. */
const encodeManifest = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, private: Schema.Boolean, type: Schema.String, dependencies: Schema.Record(Schema.String, Schema.String) })),
)

/** The kernel's worker directory in this tree. */
const kernelWorker = (path: Path.Path) => path.fromFileUrl(new URL("../kernel/worker/", import.meta.url))

/** The bundle, built at home with "home" (bun and tar) in a scratch directory under "scratch". */
export const buildBundle = (home: Run, scratch: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = yield* Effect.mapError(kernelWorker(path), failed("the kernel worker's directory"))
    const stage = yield* fs.makeTempDirectory({ directory: scratch, prefix: "kernel-worker-" }).pipe(Effect.mapError(failed("a scratch directory")))
    const built = yield* home(source, ["bun", "build", "--target=bun", "--external", "oxc-parser", "--outdir", stage, ...PROGRAMS.map((name) => path.join(source, `${name}.ts`))])
    if (built.exitCode !== 0) return yield* new BoxFailed({ reason: `bun build of the kernel worker: exit ${built.exitCode} ${built.stderr.trim()}` })
    yield* fs.copyFile(path.join(source, "psycho-prelude.psycho.txt"), path.join(stage, "psycho-prelude.psycho.txt")).pipe(Effect.mapError(failed("the psychoscript prelude")))
    // The parser as this tree resolves it: its package, and the folder its own dependencies sit in beside it.
    const entry = yield* Effect.try({ try: () => Bun.resolveSync("oxc-parser", source), catch: () => new BoxFailed({ reason: `oxc-parser: not resolvable from ${source}` }) })
    const parser = yield* fs.realPath(path.dirname(path.dirname(entry))).pipe(Effect.mapError(failed("oxc-parser")))
    const manifest = yield* fs.readFileString(path.join(parser, "package.json")).pipe(Effect.mapError(failed("oxc-parser's package.json")))
    const parserVersion = Option.getOrElse(Option.fromNullishOr(/"version"\s*:\s*"([^"]+)"/.exec(manifest)?.[1]), () => "*")
    const packageJson = `${encodeManifest({ name: "opencode-kernel-worker", private: true, type: "module", dependencies: { "oxc-parser": parserVersion } })}\n`
    yield* fs.writeFileString(path.join(stage, "package.json"), packageJson).pipe(Effect.mapError(failed("the bundle's package.json")))
    yield* fs.symlink(path.dirname(parser), path.join(stage, "node_modules")).pipe(Effect.mapError(failed("the parser's folder")))
    const held = yield* Effect.forEach(["program.js", "psycho-program.js", "psycho-prelude.psycho.txt", "package.json"], (name) =>
      fs.readFileString(path.join(stage, name)).pipe(Effect.mapError(failed(name))),
    )
    const version = sha256Hex([parserVersion, ...held].join("\u0000")).slice(0, 16)
    // -h: the parser's folder is a link here; its files go in.
    const packed = yield* home(stage, ["tar", "-czhf", "-", "."])
    if (packed.exitCode !== 0) return yield* new BoxFailed({ reason: `tar of the kernel worker: exit ${packed.exitCode} ${packed.stderr.trim()}` })
    if (packed.stdout.length > MAX_BUNDLE_BYTES) return yield* new BoxFailed({ reason: `the kernel worker bundle is ${packed.stdout.length} bytes, over ${MAX_BUNDLE_BYTES}` })
    yield* fs.remove(stage, { recursive: true }).pipe(Effect.ignore)
    const bundle: WorkerBundle = { version, archive: Buffer.from(packed.stdout).toString("base64"), bytes: packed.stdout.length }
    return bundle
  })
