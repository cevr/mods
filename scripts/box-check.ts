// The mods merge check in a Linux box (instabox): what scripts/box-image.ts and scripts/check-in-box.ts share.
//
// An image is an instabox snapshot named `mods-main-<commit, 10 hex>` whose description says what it holds:
// `mods <commit> fork <commit> bun <version>` (scripts/box-image.sh writes the same facts into the box). A check
// starts its box from the newest image whose mods commit is an ancestor of the head it checks, so the head's own
// commits are all it carries in; the boxes it makes are named `mods-check-…` and removed when it ends.
import { Array as Arr, Effect, Option, Order, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** Every image's name starts with this; its mods commit's first 10 hex follow. */
export const IMAGE_PREFIX = "mods-main-"

/** Every box these commands make starts with this; no other box is touched. */
export const BOX_PREFIX = "mods-check-"

/** The images kept after a new one is saved. */
export const KEEP = 3

/** The box's size: the probe's, the largest the plan offers. */
export const SIZE = ["--vcpus", "8", "--mem-mib", "16384"] as const

/** The public clone URLs: both repositories are public, so the box needs no credential. */
export const MODS_URL = "https://github.com/cevr/mods.git"
export const FORK_URL = "https://github.com/cevr/opencode.git"

/** The fork branch mods main pairs with. */
export const FORK_BRANCH = "prime-look"

/** What an image holds. */
export interface Image {
  readonly name: string
  readonly mods: string
  readonly fork: string
  readonly bun: string
  readonly createdAt: string
}

const Row = Schema.Struct({ name: Schema.String, description: Schema.String, createdAt: Schema.String, status: Schema.String })
const decodeRows = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const decodeRow = Schema.decodeUnknownOption(Row)

/** An image's name: its mods commit's first 10 hex after the prefix. */
export const imageName = (mods: string) => `${IMAGE_PREFIX}${mods.slice(0, 10)}`

/** An image's description, the facts `imagesOf` reads back. */
export const describeImage = (facts: Pick<Image, "mods" | "fork" | "bun">) => `mods ${facts.mods} fork ${facts.fork} bun ${facts.bun}`

const DESCRIPTION = /^mods ([0-9a-f]{40}) fork ([0-9a-f]{40}) bun (\S+)$/

/** The ready images in `instabox snapshot ls --json`'s output, newest first; any other snapshot is left out. */
export const imagesOf = (json: string): ReadonlyArray<Image> =>
  Arr.sort(
    Option.getOrElse(decodeRows(json), (): ReadonlyArray<unknown> => []).flatMap((each) =>
      Option.toArray(
        Option.flatMap(
          Option.filter(decodeRow(each), (row) => row.name.startsWith(IMAGE_PREFIX) && row.status === "ready"),
          (row) =>
            Option.map(Option.fromNullishOr(DESCRIPTION.exec(row.description)), (match): Image => ({
              name: row.name,
              mods: String(match[1]),
              fork: String(match[2]),
              bun: String(match[3]),
              createdAt: row.createdAt,
            })),
        ),
      ),
    ),
    Order.flip(Order.mapInput(Order.String, (image: Image) => image.createdAt)),
  )

/** The snapshots to remove so only the newest `keep` images stay (`images` newest first, as `imagesOf` gives). */
export const prunable = (images: ReadonlyArray<Image>, keep: number): ReadonlyArray<string> => images.slice(keep).map((image) => image.name)

/** The newest image whose mods commit `isAncestor` says is in the head's history. */
export const imageFor = <E, R>(images: ReadonlyArray<Image>, isAncestor: (commit: string) => Effect.Effect<boolean, E, R>): Effect.Effect<Option.Option<Image>, E, R> =>
  Effect.findFirst(images, (image) => isAncestor(image.mods))

/** A box name for this run: the prefix, what it does, and a nonce so several run at once. */
export const boxName = (what: string, nonce: string) => `${BOX_PREFIX}${what}-${nonce}`.toLowerCase().slice(0, 63)

/** `instabox create`'s arguments for a box that deletes itself `limitMinutes` after it starts, whatever becomes of this run. */
export const createArgs = (name: string, limitMinutes: number, snapshot: Option.Option<string>): ReadonlyArray<string> => [
  "create",
  "--name",
  name,
  ...Option.match(snapshot, { onNone: () => [...SIZE], onSome: (each) => ["--snapshot", each] }),
  "--delete-after",
  `${limitMinutes}m`,
  "--no-vault",
  "--secrets",
  "none",
  "--quiet",
]

/** The job id `instabox exec --background` prints. */
export const jobOf = (output: string): Option.Option<string> => Option.map(Option.fromNullishOr(/started job ([0-9a-f]+)/.exec(output)), (match) => String(match[1]))

/** What a command printed and its exit code. */
export interface Ran {
  readonly out: string
  readonly err: string
  readonly code: number
}

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** Runs `command` with its output captured. */
export const run = Effect.fn("BoxCheck.run")(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: "ignore", forceKillAfter: "5 seconds" }))
  const [out, err, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: 3 })
  return { out, err, code: Number(code) } satisfies Ran
}, Effect.scoped)

/** Runs `command` with its output passed through to this process's own. */
export const runShown = Effect.fn("BoxCheck.runShown")(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit", forceKillAfter: "5 seconds" }),
  )
  return Number(yield* child.exitCode)
}, Effect.scoped)
