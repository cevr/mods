// Landing over Git and the shell, run as child processes. The repository's
// commands come from its warm source's Git config (`rift.gate`,
// `rift.accept`, `rift.generated`, `rift.regenerate`, `rift.push`,
// `rift.pushBranches`, `rift.postLand`, `rift.mergeCheck`, `rift.focus`, the default branch from
// `workrift.main` else origin's HEAD) and run through `sh -c`, their output
// kept in a log under `logs`; the gate and the acceptance run run as written
// (`checkArgv`), no nice and no scope. A lock file is installed again with its package
// manager (frozen first, then free, as a merged lock file may need) and
// committed when the install rewrote it. `rift.regenerate` runs after every
// batch's merges, and what it rewrote is committed. Receipts (`receipts`) are read and written here via the
// host's ledger (`LedgerCalls`: `run-receipt`, `query`, `project-resolve`), while raw check logs stay files
// under `logs`; `scriptReceipt` and `scriptReceipts` give them to scripts outside Effect (scripts/gate.ts,
// post-land.ts, receipt.ts).
import { env as bunEnv, spawnSync } from "bun"
import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, type Stats, writeFileSync } from "node:fs"
import { availableParallelism, loadavg } from "node:os"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { LedgerCalls, type LedgerRefused } from "@dotfiles/opencode-orchestrate/ledger-calls"
import { refusalLine } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { type LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { basename, dirname, join } from "node:path"
import { getegid, geteuid, pid } from "node:process"
import { Clock, Console, Context, DateTime, Effect, FileSystem, Layer, Match, Option, Path, Predicate, Random, Result, Schema, Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { type HostLoad, type LandConfig, type Merged, type PostLanded, type Ran, type Started, type Unit } from "../land.ts"
import {
  type LandRecord,
  LandRecordJson,
  ProjectKey,
  QueryAnswer,
  type Receipt,
  RECEIPT_TOOLS,
  receiptBatchId,
  receiptBatches,
  receiptRowsOf,
  roundAtSql,
  roundRecentSql,
  runReceiptArgs,
  type Snapshot,
  standing as standingOf,
} from "../receipt.ts"
import { answered, type LineRun } from "../run.ts"
import { decodeRunResult, encodeRunLines, LINES_ENV, RESULT_ENV } from "../../../scripts/merge-run-lines.ts"
import { Landing, MAIN_MOVED, RiftFailed } from "../service.ts"
import { commands, lines } from "./command.ts"
import { exclusively, exclusivelySync, holding, type LockMode, oneGate } from "./flock.ts"

export interface Options {
  /** Where each check's log is written, `<rift name>.<gate|accept>.log`. */
  readonly logs: string
  /** Variables added to every command's environment (a test's scratch HOME). */
  readonly env?: Readonly<Record<string, string>>
  /** An explicit ledger client (tests); absent, `LedgerCalls` is read from the Effect context. */
  readonly ledger?: typeof LedgerCalls.Service
}

/** The wrapper a check runs in: the command as written, both streams into the log (`$2`) in the order they were written. */
export const CHECK_WRAPPER = 'exec sh -c "$1" >"$2" 2>&1'

/** The argv a gate or acceptance run runs as: the command as written, at the land's own niceness, no scope (`CHECK_WRAPPER`). */
export const checkArgv = (command: string, log: string): ReadonlyArray<string> => ["sh", "-c", CHECK_WRAPPER, "rift-land", command, log]

/**
 * The lock files a land's checks hold, under `logs`, one set per host. `checks`: every gate and accept check
 * holds it shared, so a post-land step that changes what they read (the dotfiles' fork checkout) holds it
 * exclusively for that short change alone, and a full gate run by hand holds it exclusively for its whole run
 * (flock.ts's `gateTurn`). `accept`: each accept check holds it exclusively, and so does a
 * post-land step's own heavy test run, so the two never run at once. `wanted`: every gate and accept check
 * holds it shared from before it waits for `checks` until it ends, so a full gate waiting for its turn lets
 * a land's check go first. `fork`: a fork move holds it exclusively with `checks`, for that short change, and a
 * land's own checks by receipts (a Rift's focused gate, the merge check) hold it shared, so they wait for a
 * fork move alone; they hold `land` exclusively, one at a time per host, and no other check or step takes it,
 * so a full gate, an accept check or a post-land step (its deep run) never holds up a land.
 */
export const lockFiles = (logs: string) => ({
  checks: join(logs, "locks", "checks.lock"),
  accept: join(logs, "locks", "accept.lock"),
  wanted: join(logs, "locks", "checks.wanted.lock"),
  fork: join(logs, "locks", "fork.lock"),
  land: join(logs, "locks", "land.lock"),
})

/** The host's receipts folder (receipt.ts), beside the land logs: every receipt by head and kind, and each land's record. */
export const receiptsDir = (logs: string): string => join(logs, "receipts")

type LockFiles = ReturnType<typeof lockFiles>

/**
 * This host's land logs and their lock files, `${XDG_CACHE_HOME:-~/.cache}/rift-land` read from `env`: the one
 * place the work tool (cmd/work) and a script that takes its locks (scripts/daily.ts) find them.
 */
export const landLogs = (env: NodeJS.ProcessEnv): string => join(env["XDG_CACHE_HOME"] || join(TuiDirs.dirs().home, ".cache"), "rift-land")

/**
 * This host's land locks for a script that changes what a land's checks read outside any land (`bun run
 * daily`): `move` runs a change to the fork checkout (a fast-forward, an install) holding the checks lock and
 * the fork lock, `moveSync` the same for a synchronous one, and `tests` runs the fork's tests holding the accept lock.
 * `gate` runs a full gate (`bun run gate`) in its turn, one at a time per host and after any land's check
 * that came while it waited; as is when `env` says a land runs it as its gate check (RIFT_LAND_CHECK=gate).
 */
export const hostLocks = (env: NodeJS.ProcessEnv) => {
  const files = lockFiles(landLogs(env))
  const checks = exclusively(files.checks)
  const fork = exclusively(files.fork)
  const checksSync = exclusivelySync(files.checks)
  const forkSync = exclusivelySync(files.fork)
  return {
    files,
    move: <A>(step: () => Promise<A>) => checks(() => fork(step)),
    moveSync: <A>(step: () => A) => checksSync(() => forkSync(step)),
    tests: exclusively(files.accept),
    gate: (root: string) => oneGate(files, root, Option.fromUndefinedOr(env["RIFT_LAND_CHECK"])),
  }
}

/** The locks each check holds while it runs; a post-land step takes its own, by the paths it is given. */
const CHECK_LOCKS: Readonly<Record<"gate" | "accept" | "post-land" | "focus" | "merge", (files: LockFiles) => ReadonlyArray<readonly [string, LockMode]>>> = {
  focus: (files) => [
    [files.fork, "shared"],
    [files.land, "exclusive"],
  ],
  merge: (files) => [
    [files.fork, "shared"],
    [files.land, "exclusive"],
  ],
  gate: (files) => [
    [files.wanted, "shared"],
    [files.checks, "shared"],
  ],
  accept: (files) => [
    [files.wanted, "shared"],
    [files.checks, "shared"],
    [files.accept, "exclusive"],
  ],
  "post-land": () => [],
}

/** Each lock file, by name, to its installs: the frozen one, then the one that may rewrite it. */
export const INSTALLS: Readonly<Record<string, readonly [string, string]>> = {
  "bun.lock": ["bun install --frozen-lockfile", "bun install"],
  "bun.lockb": ["bun install --frozen-lockfile", "bun install"],
  "pnpm-lock.yaml": ["pnpm install --frozen-lockfile", "pnpm install"],
  "yarn.lock": ["yarn install --immutable", "yarn install"],
  "package-lock.json": ["npm ci", "npm install"],
}

const isLock = (file: string): boolean => Object.hasOwn(INSTALLS, basename(file))

/** The entries of `git status --porcelain=v1 -z`: `XY path`, a rename's old path dropped. */
export const statusEntries = (output: string): ReadonlyArray<{ readonly line: string; readonly file: string }> => {
  const fields = output.split("\0").filter((field) => field !== "")
  const entries: Array<{ line: string; file: string }> = []
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!
    const file = field.slice(3)
    entries.push({ line: field, file })
    if (field[0] === "R" || field[0] === "C") index++
  }
  return entries
}

/** Whether `file` reads the same under both roots: missing in both, or the same bytes. */
const same = (left: string, right: string): boolean => {
  const [a, b] = [existsSync(left), existsSync(right)]
  if (!a || !b) return a === b
  try {
    return readFileSync(left).equals(readFileSync(right))
  } catch {
    return false
  }
}

const reviewInputLock = (logs: string): string => join(logs, "locks", "review-input.lock")
/** A publisher without an existing lock directory shares this sibling lock with its other writers. */
export const siblingReviewInputLock = (file: string): string => join(dirname(file), ".review-input.lock")

/** The sink chooses its initial mode and how much of an existing mode a replacement may retain. */
export type ReviewInputAccess = "owner-only" | { readonly preserve: { readonly whenAbsent: number; readonly ceiling: number } }

const reviewIo = <A>(operation: string, step: () => A) =>
  Effect.try({ try: step, catch: (cause) => new RiftFailed({ operation, message: String(cause) }) })

/** One incumbent open for both publisher and producer reads. Only absence is not an error. */
const withReviewInput = <A>(
  operation: string,
  file: string,
  absent: Effect.Effect<A, RiftFailed>,
  present: (fd: number, stat: Stats) => Effect.Effect<A, RiftFailed>,
) => Effect.acquireUseRelease(
  Effect.try({
    try: () => Option.some(openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY)),
    catch: (cause) => cause,
  }).pipe(Effect.catch((cause) => {
    if (Predicate.hasProperty(cause, "code") && cause.code === "ENOENT") return Effect.succeed(Option.none<number>())
    return Effect.fail(new RiftFailed({ operation, message: String(cause) }))
  })),
  Option.match({
    onNone: () => absent,
    onSome: (fd) => Effect.flatMap(reviewIo(operation, () => fstatSync(fd)), (stat) => {
      if (!stat.isFile() || !Option.exists(Option.fromNullishOr(geteuid), (uid) => stat.uid === uid()) || stat.nlink !== 1)
        return Effect.fail(new RiftFailed({ operation, message: "the review input is not an owner-owned regular file with one link" }))
      return present(fd, stat)
    }),
  }),
  Option.match({ onNone: () => Effect.void, onSome: (fd) => reviewIo(operation, () => closeSync(fd)) }),
)

export const readReviewInput = (operation: string, file: string) =>
  withReviewInput(operation, file, Effect.succeed(Option.none<string>()), (fd) => reviewIo(operation, () => Option.some(readFileSync(fd, "utf8"))))

export const checkReviewInput = (operation: string, file: string) =>
  withReviewInput(operation, file, Effect.void, () => Effect.void)

/** Remove only the version selected by a guarded read under the same lock that publishes its replacement. */
export const removeReviewInput = Effect.fn("ReviewInput.remove")(function* (operation: string, file: string, lock: string, owns: (text: string) => boolean) {
  yield* checkReviewInput(operation, file)
  const remove = withReviewInput(operation, file, Effect.void, (fd) =>
    reviewIo(operation, () => { if (owns(readFileSync(fd, "utf8"))) rmSync(file) }),
  )
  const result = yield* reviewIo(operation, () => exclusivelySync(lock)(() => Effect.runSyncExit(remove)))
  yield* result
})

/**
 * Publish one complete version. Never open the published inode for writing: review readers depend on replacement
 * only. Serialize competing publishers from the mode observation through rename (a stricter umask in another
 * process must not make this writer restore access). Set the mode in the creating open, then sync file and directory.
 */
export const changeReviewInput = Effect.fn("ReviewInput.publish")(function* <A>(
  operation: string, file: string, lock: string, access: ReviewInputAccess,
  make: (incumbent: () => Option.Option<string>) => { readonly text: string; readonly answer: A },
) {
  const directory = dirname(file)
  const nonce = yield* Random.nextInt
  const temp = join(directory, `.review-input-${nonce}`)
  const io = <B>(step: () => B) => reviewIo(operation, step)
  const close = (fd: number) => io(() => closeSync(fd))
  const publish = (previous: Option.Option<Stats>, read: () => Option.Option<string>) => Effect.gen(function* () {
    const { ceiling, whenAbsent: fresh } = Match.value(access).pipe(
      Match.when("owner-only", () => ({ ceiling: 0o600, whenAbsent: 0o600 })),
      Match.orElse(({ preserve }) => preserve),
    )
    const mode = Option.getOrElse(Option.map(previous, (stat) => stat.mode), () => fresh) & ceiling & 0o777
    // A setgid parent can choose the new inode's group. Retain group bits only if both possible creation
    // groups match the prior file, rather than giving the same bits to a different group.
    const allowed = yield* io(() => {
      if (Option.isNone(previous) || (mode & 0o070) === 0) return mode
      const { gid } = previous.value
      if (gid === getegid?.() && gid === statSync(directory).gid) return mode
      return mode & 0o707
    })
    const { text, answer } = yield* io(() => make(read))
    yield* Effect.acquireUseRelease(
      io(() => openSync(temp, "wx", allowed)),
      (fd) =>
        Effect.gen(function* () {
          yield* io(() => writeFileSync(fd, text))
          yield* io(() => fsyncSync(fd))
          yield* io(() => renameSync(temp, file))
          yield* Effect.acquireUseRelease(io(() => openSync(directory, "r")), (parent) => io(() => fsyncSync(parent)), close)
        }),
      (fd) => close(fd).pipe(Effect.ensuring(io(() => rmSync(temp, { force: true })).pipe(Effect.ignore))),
    )
    return answer
  })
  // An unsafe name is refused before waiting for a lock. Reopen under the publishing lock so the
  // version used for mode and optional content is the one no competing publisher can now replace.
  yield* checkReviewInput(operation, file)
  yield* io(() => mkdirSync(directory, { recursive: true }))
  const guarded = withReviewInput(
    operation, file, publish(Option.none(), Option.none), (fd, stat) => publish(Option.some(stat), () => Option.some(readFileSync(fd, "utf8"))),
  )
  const result = yield* io(() => exclusivelySync(lock)(() => Effect.runSyncExit(guarded)))
  return yield* result
})

export const publishReviewInput = (operation: string, file: string, lock: string, access: ReviewInputAccess, text: string) =>
  changeReviewInput(operation, file, lock, access, () => ({ text, answer: Option.none() })).pipe(Effect.asVoid)

const mapLedgerError = <A, R>(effect: Effect.Effect<A, LedgerRefused | LedgerUnavailable, R>): Effect.Effect<A, RiftFailed, R> =>
  effect.pipe(
    Effect.catchTags({
      LedgerUnavailable: (error) => Effect.fail(new RiftFailed({ operation: "ledger", message: error.reason })),
      LedgerRefused: (error) => Effect.fail(new RiftFailed({ operation: "ledger", message: refusalLine(error.refusal) })),
    }),
  )

/**
 * The host's ledger as work's receipts call it: the binary at `ORCHESTRATE_BIN` (else ~/.local/bin/orchestrate) on the
 * store at `ORCHESTRATE_STORE` (else the host's one ledger), the process's one shared client, with NO journal: a
 * receipt the ledger cannot take now is not kept anywhere (a land runs that check again), so the receipt path leaves
 * nothing on disk while the ledger cannot answer.
 */
export const ledgerLayer = (env: Readonly<NodeJS.ProcessEnv>) =>
  Layer.effect(
    LedgerCalls,
    Effect.gen(function* () {
      const binary = Option.getOrElse(Option.fromUndefinedOr(env["ORCHESTRATE_BIN"]), () => join(Option.getOrElse(Option.fromUndefinedOr(env["HOME"]), () => TuiDirs.dirs().home), ".local", "bin", "orchestrate"))
      const shared = yield* ProcessLedgerStore.sharedClient({ binary, store: Option.fromUndefinedOr(env["ORCHESTRATE_STORE"]), journal: Option.none(), ...ProcessLedgerStore.DEFAULTS })
      return ProcessLedgerStore.callsAt(shared, "/")
    }),
  )

/** `ledgerLayer`'s client, when the context holds what a child process needs (a server, a script); else none. */
const defaultLedgerCalls = (env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
    const path = yield* Effect.serviceOption(Path.Path)
    const scope = yield* Effect.serviceOption(Scope.Scope)
    if (Option.isNone(spawner) || Option.isNone(fs) || Option.isNone(path) || Option.isNone(scope)) return Option.none<typeof LedgerCalls.Service>()
    const context = yield* Layer.buildWithScope(ledgerLayer(env), scope.value).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
      Effect.provideService(FileSystem.FileSystem, fs.value),
      Effect.provideService(Path.Path, path.value),
    )
    return Option.some(Context.get(context, LedgerCalls))
  })

/**
 * Receipts on the host's ledger (receipt.ts), for the land and for a script that writes one (scripts/gate.ts,
 * scripts/post-land.ts, scripts/receipt.ts): `snapshot` reads a checkout's head and the tree of its tracked
 * files as they are on disk (through a scratch copy of its index of its own, so its own index is untouched and two
 * sessions snapshotting one checkout never share one); `write` records one `run-receipt` per check through
 * `LedgerCalls`; `newest` reads the newest round receipt batch back from the ledger's `receipts` table. The land's
 * own reads and writes never depend on the ledger: `standing` is `Missing` (no receipt known) while it cannot
 * answer (down, absent, refusing, the checkout in no project), and `record` says why a receipt was not written.
 */
export const receipts = (_logs: string, env: Readonly<Record<string, string>> = {}, ledger?: typeof LedgerCalls.Service) => {
  const { spawn, run } = commands(env)
  const trimmed = (path: string, ...args: ReadonlyArray<string>) => run(["git", "-C", path, ...args], path).pipe(Effect.map((out) => out.trim()))
  const gitPath = (path: string, name: string) => trimmed(path, "rev-parse", "--path-format=absolute", "--git-path", name)
  const io = <A>(operation: string, step: () => A) => Effect.try({ try: step, catch: (cause) => new RiftFailed({ operation, message: String(cause) }) })

  /** The last `at` a receipt here was made with: each one later, so a receipt's command ids are its own. */
  let lastAtMs = 0
  /** Why the ledger could not answer, each reason said once by this kit (a land's, a script's): it goes on without receipts. */
  const told = new Set<string>()
  const sayOnce = (what: string, failure: RiftFailed) =>
    Effect.suspend(() => {
      const key = `${what}\u0000${failure.message}`
      if (told.has(key)) return Effect.void
      told.add(key)
      return Effect.logWarning(`work: ${what}: ${failure.message}`)
    })

  const callsOf = Effect.fn("Receipts.calls")(function* () {
    const found = yield* Option.match(Option.fromUndefinedOr(ledger), {
      onNone: () => Effect.serviceOption(LedgerCalls),
      onSome: (given) => Effect.succeed(Option.some(given)),
    })
    return yield* Option.match(found, {
      onNone: () => Effect.fail(new RiftFailed({ operation: "ledger", message: "ledger is unavailable: no LedgerCalls service" })),
      onSome: Effect.succeed,
    })
  })

  const projectOf = Effect.fn("Receipts.projectOf")(function* (calls: typeof LedgerCalls.Service, path: string) {
    yield* mapLedgerError(calls.needs(RECEIPT_TOOLS))
    const raw = yield* mapLedgerError(calls.call("project-resolve", { cwd: path }))
    return yield* Option.match(Schema.decodeUnknownOption(ProjectKey)(raw), {
      onNone: () => Effect.fail(new RiftFailed({ operation: "project-resolve", message: `ledger returned no project key for ${path}` })),
      onSome: Effect.succeed,
    })
  })

  const snapshot = Effect.fn("Receipts.snapshot")(function* (path: string) {
    const head = yield* trimmed(path, "rev-parse", "HEAD")
    const index = yield* gitPath(path, "index")
    const nonce = yield* Random.nextIntBetween(0, 2 ** 31)
    const scratch = `${index}.rift-receipt-${pid}-${nonce}`
    const tree = yield* Effect.acquireUseRelease(
      io("copy index", () => copyFileSync(index, scratch)),
      () =>
        run(["git", "-C", path, "add", "-u"], path, { GIT_INDEX_FILE: scratch }).pipe(
          Effect.andThen(run(["git", "-C", path, "write-tree"], path, { GIT_INDEX_FILE: scratch })),
          Effect.map((out) => out.trim()),
        ),
      () => Effect.sync(() => rmSync(scratch, { force: true })),
    )
    return { head, tree } satisfies Snapshot
  })

  /** Writes `receipt`, one `run-receipt` per check; fails when the ledger cannot take it. */
  const write = Effect.fn("Receipts.write")(function* (receipt: Receipt) {
    const calls = yield* callsOf()
    const repoKey = yield* projectOf(calls, receipt.repo)
    for (const [index, check] of receipt.checks.entries()) {
      yield* mapLedgerError(calls.call("run-receipt", { ...runReceiptArgs(repoKey, receipt, check, index), cwd: receipt.repo }))
    }
    return receiptBatchId(receipt.head, receipt.kind, receipt.at)
  })

  /** Writes `receipt`, or says once why the ledger did not take it: its batch id, or why it is not recorded. */
  const record = (receipt: Receipt): Effect.Effect<Result.Result<string, RiftFailed>> =>
    Effect.result(write(receipt)).pipe(
      Effect.tap((written) => Result.match(written, { onSuccess: () => Effect.void, onFailure: (failure) => sayOnce(`a ${receipt.kind} receipt was not recorded (nothing is kept; a land runs its check again)`, failure) })),
    )

  const queryBatches = Effect.fn("Receipts.query")(function* (calls: typeof LedgerCalls.Service, path: string, sql: string) {
    const raw = yield* mapLedgerError(calls.call("query", { sql, limit: 50, cwd: path }))
    const parsed = yield* Option.match(Schema.decodeUnknownOption(QueryAnswer)(raw), {
      onNone: () => Effect.fail(new RiftFailed({ operation: "query", message: "ledger returned malformed receipt query answer" })),
      onSome: Effect.succeed,
    })
    return receiptBatches(path, receiptRowsOf(parsed))
  })

  /**
   * The newest round receipt for the checkout at `path` standing at `now`: the newest batch at its head and tree (a red
   * newer than a green wins), else the newest at its head, else the newest at an ancestor (both read as Moved).
   */
  const newestAt = Effect.fn("Receipts.newestAt")(function* (path: string, now: Snapshot) {
    const calls = yield* callsOf()
    const repoKey = yield* projectOf(calls, path)
    const exact = yield* queryBatches(calls, path, roundAtSql(repoKey, now))
    if (exact.length > 0) return Option.some(exact[0]!)
    const recent = yield* queryBatches(calls, path, roundRecentSql(repoKey))
    const ancestors = new Map<string, boolean>()
    for (const batch of recent) {
      if (batch.head === now.head) return Option.some(batch)
    }
    for (const batch of recent) {
      const seen = Option.fromUndefinedOr(ancestors.get(batch.head))
      const isAnc = yield* Option.match(seen, {
        onSome: Effect.succeed,
        onNone: () =>
          spawn(["git", "-C", path, "merge-base", "--is-ancestor", batch.head, "HEAD"], path).pipe(
            Effect.map((ran) => ran.code === 0),
            Effect.tap((ok) => Effect.sync(() => void ancestors.set(batch.head, ok))),
          ),
      })
      if (isAnc) return Option.some(batch)
    }
    return Option.none<Receipt>()
  })

  const newest = Effect.fn("Receipts.newest")(function* (path: string) {
    return yield* newestAt(path, yield* snapshot(path))
  })

  /**
   * Where the checkout at `path` stands against its newest round receipt. A ledger that cannot answer is no receipt
   * known (`Missing`, said once): the land runs the round check again, as for a checkout that never had one.
   */
  const standing = Effect.fn("Receipts.standing")(function* (path: string) {
    const now = yield* snapshot(path)
    const newestNow = yield* newestAt(path, now).pipe(
      Effect.catch((failure: RiftFailed) => sayOnce("the ledger did not answer for receipts, so none is known (the land runs the check)", failure).pipe(Effect.as(Option.none<Receipt>()))),
    )
    return standingOf(newestNow, now)
  })

  /** A receipt of `kind` for `path` at `at`, its checks as they ran, ended now: at a later ms than any this kit made before. */
  const made = Effect.fn("Receipts.made")(function* (path: string, at: Snapshot, kind: Receipt["kind"], checks: Receipt["checks"]) {
    const now = yield* Clock.currentTimeMillis
    const ms = Math.max(now, lastAtMs + 1)
    lastAtMs = ms
    return { repo: path, head: at.head, tree: at.tree, kind, checks, at: DateTime.formatIso(DateTime.makeUnsafe(ms)) } satisfies Receipt
  })

  return { snapshot, write, record, newest, standing, made }
}

/** A check run for a receipt: its command line as the receipt names it, its run, and the exit its answer means. */
export interface ReceiptStep<A, E, R> {
  readonly command: string
  readonly run: Effect.Effect<A, E, R>
  readonly code: (answer: A) => number
}

/**
 * Runs `steps` in turn for the checkout at `path` and records their one receipt of `kind`, from where the
 * checkout stood before the first (its head and tracked files) and with each step's exit and duration;
 * answers the steps' answers and the batch id in the ledger, or why the ledger did not take it. The steps run
 * whatever the ledger does.
 */
const STAGED_RECEIPT_DIR = "opencode-receipts"

const StagedReceiptCommand = Schema.Struct({
  command: Schema.String,
  exit: Schema.Number,
  ms: Schema.Number,
})

const StagedReceiptCheck = Schema.Struct({
  command: Schema.String,
  code: Schema.Number,
  seconds: Schema.Number,
  durationMs: Schema.optionalKey(Schema.Number),
})

const StagedReceiptFile = Schema.Struct({
  head: Schema.String,
  tree: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  passed: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(Schema.Array(StagedReceiptCommand)),
  checks: Schema.optionalKey(Schema.Array(StagedReceiptCheck)),
  at: Schema.optionalKey(Schema.String),
})

const StagedReceiptPayload = Schema.Struct({
  v: Schema.Literal(1),
  t: Schema.Literal("gate.receipt"),
  repo: Schema.String,
  unit: Schema.String,
  head: Schema.String,
  tree: Schema.String,
  kind: Schema.String,
  passed: Schema.Boolean,
  commands: Schema.Array(StagedReceiptCommand),
  checks: Schema.Array(StagedReceiptCheck),
  at: Schema.String,
})

const encodeStagedReceipt = Schema.encodeSync(Schema.fromJsonString(StagedReceiptPayload))
const decodeStagedReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(StagedReceiptFile))

const stageableKind = (kind: Receipt["kind"]): boolean => kind === "round" || kind === "merge"

const commonDirOf = (checkout: string, env: Readonly<Record<string, string>> = {}) =>
  commands(env)
    .run(["git", "-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"], checkout)
    .pipe(Effect.map((out) => out.trim()))

const stageReceipt = Effect.fn("Receipts.stage")(function* (
  checkout: string,
  snapshot: Snapshot,
  receipt: Receipt,
  env: Readonly<Record<string, string>> = {},
) {
  if (!stageableKind(receipt.kind)) return
  const commonDir = yield* commonDirOf(checkout, env)
  const dir = join(commonDir, STAGED_RECEIPT_DIR)
  const target = join(dir, `${snapshot.head}-${snapshot.tree}.json`)
  const payload = encodeStagedReceipt({
    v: 1,
    t: "gate.receipt",
    repo: checkout,
    unit: basename(checkout),
    head: snapshot.head,
    tree: snapshot.tree,
    kind: receipt.kind,
    passed: receipt.checks.every((check) => check.code === 0),
    commands: receipt.checks.map((check) => ({
      command: check.command,
      exit: check.code,
      ms: Option.getOrElse(Option.fromUndefinedOr(check.durationMs), () => check.seconds * 1000),
    })),
    checks: receipt.checks.map((check) =>
      Option.match(Option.fromUndefinedOr(check.durationMs), {
        onNone: () => ({ command: check.command, code: check.code, seconds: check.seconds }),
        onSome: (durationMs) => ({ command: check.command, code: check.code, seconds: check.seconds, durationMs }),
      }),
    ),
    at: receipt.at,
  })
  yield* publishReviewInput("stage receipt", target, siblingReviewInputLock(target), "owner-only", `${payload}\n`)
})

/** One unit lane whose staged bare-terminal receipt may be verified and ingested. */
export interface StagedReceiptUnit {
  readonly unit: string
  readonly path: string
}

/** One verified staged bare-terminal receipt ready to embed as a `gate.receipt` LogRecord. */
export interface IngestedReceipt {
  readonly repo: string
  readonly unit: string
  readonly head: string
  readonly tree: string
  readonly commands: ReadonlyArray<typeof StagedReceiptCommand.Type>
  readonly passed: boolean
  readonly at: string
}

const commandsOfStaged = (parsed: typeof StagedReceiptFile.Type): ReadonlyArray<typeof StagedReceiptCommand.Type> =>
  Option.match(Option.fromUndefinedOr(parsed.commands), {
    onSome: (cmds) => cmds,
    onNone: () =>
      Option.match(Option.fromUndefinedOr(parsed.checks), {
        onNone: () => [],
        onSome: (checks) =>
          checks.map((check) => ({
            command: check.command,
            exit: check.code,
            ms: Option.getOrElse(Option.fromUndefinedOr(check.durationMs), () => check.seconds * 1000),
          })),
      }),
  })

const gitSync = (cwd: string, args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}): Option.Option<string> => {
  const ran = spawnSync(["git", "-C", cwd, ...args], {
    cwd,
    env: { ...bunEnv, ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  if (ran.exitCode !== 0) return Option.none()
  return Option.some(ran.stdout.toString().trim())
}

const snapshotSync = Effect.fn("Receipts.snapshotSync")(function* (checkout: string, env: Readonly<Record<string, string>>) {
  const head = gitSync(checkout, ["rev-parse", "HEAD"], env)
  const index = gitSync(checkout, ["rev-parse", "--path-format=absolute", "--git-path", "index"], env)
  const both = Option.all({ head, index })
  if (Option.isNone(both)) return Option.none<Snapshot>()
  const nonce = yield* Random.nextIntBetween(0, 2 ** 31)
  const scratch = `${both.value.index}.rift-receipt-${pid}-${nonce}`
  const tree = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => copyFileSync(both.value.index, scratch),
      catch: () => "copy failed",
    }),
    () =>
      Effect.sync(() => {
        const idxEnv = { ...env, GIT_INDEX_FILE: scratch }
        const added = gitSync(checkout, ["add", "-u"], idxEnv)
        if (Option.isNone(added)) return Option.none<string>()
        return gitSync(checkout, ["write-tree"], idxEnv)
      }),
    () => Effect.sync(() => rmSync(scratch, { force: true })),
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  return Option.map(tree, (treeSha): Snapshot => ({ head: both.value.head, tree: treeSha }))
})

const ingestOneStaged = Effect.fn("Receipts.ingestOne")(function* (
  item: StagedReceiptUnit,
  env: Readonly<Record<string, string>>,
) {
  if (!existsSync(item.path)) return Option.none<IngestedReceipt>()
  const snap = yield* snapshotSync(item.path, env)
  if (Option.isNone(snap)) return Option.none<IngestedReceipt>()
  const commonDir = gitSync(item.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env)
  if (Option.isNone(commonDir)) return Option.none<IngestedReceipt>()
  const target = join(commonDir.value, STAGED_RECEIPT_DIR, `${snap.value.head}-${snap.value.tree}.json`)
  if (!existsSync(target)) return Option.none<IngestedReceipt>()
  const text = yield* Effect.try({
    try: () => readFileSync(target, "utf8"),
    catch: () => "unreadable",
  }).pipe(Effect.option)
  const parsed = Option.flatMap(text, decodeStagedReceipt)
  if (Option.isNone(parsed)) return Option.none<IngestedReceipt>()
  if (parsed.value.head !== snap.value.head || parsed.value.tree !== snap.value.tree) {
    return Option.none<IngestedReceipt>()
  }
  const nonce = yield* Random.nextIntBetween(0, 2 ** 31)
  const claimed = `${target}.claiming-${pid}-${nonce}`
  const won = yield* Effect.try({
    try: () => {
      renameSync(target, claimed)
      rmSync(claimed, { force: true })
      return true
    },
    catch: () => false,
  }).pipe(Effect.orElseSucceed(() => false))
  if (!won) return Option.none<IngestedReceipt>()
  const cmds = commandsOfStaged(parsed.value)
  const now = yield* Clock.currentTimeMillis
  const ingested: IngestedReceipt = {
    repo: Option.getOrElse(Option.fromUndefinedOr(parsed.value.repo), () => item.path),
    unit: Option.getOrElse(Option.fromUndefinedOr(parsed.value.unit), () => item.unit),
    head: snap.value.head,
    tree: snap.value.tree,
    commands: cmds,
    passed: Option.getOrElse(Option.fromUndefinedOr(parsed.value.passed), () => cmds.every((cmd) => cmd.exit === 0)),
    at: Option.getOrElse(Option.fromUndefinedOr(parsed.value.at), () => DateTime.formatIso(DateTime.makeUnsafe(now))),
  }
  return Option.some(ingested)
})

/**
 * Verifies any staged bare-terminal receipt under `<git-common-dir>/opencode-receipts/<head>-<tree>.json`
 * against each lane's real git `(head, tree)`, claims and deletes matching files atomically, and leaves
 * mismatched or tampered files untouched on disk (plan §7.4(iii), LV-2 T4b/T4c).
 */
export const ingestStagedReceipts = Effect.fn("Receipts.ingestStaged")(function* (
  units: ReadonlyArray<StagedReceiptUnit>,
  env: Readonly<Record<string, string>> = {},
) {
  const out: Array<IngestedReceipt> = []
  for (const item of units) {
    const found = yield* ingestOneStaged(item, env)
    if (Option.isSome(found)) out.push(found.value)
  }
  return out
})

export const receiptedSteps = <A, E, R>(
  path: string,
  kind: Receipt["kind"],
  steps: ReadonlyArray<ReceiptStep<A, E, R>>,
  env: Readonly<Record<string, string>> = {},
  ledger?: typeof LedgerCalls.Service,
) =>
  Effect.gen(function* () {
    const kit = receipts("", env, ledger)
    const at = yield* kit.snapshot(path)
    const ran = yield* Effect.forEach(steps, timed)
    const made = yield* kit.made(path, at, kind, ran.map((each) => each.check))
    yield* stageReceipt(path, at, made, env).pipe(Effect.ignore)
    const id = yield* kit.record(made)
    return { answers: ran.map((each) => each.answer), checks: ran.map((each) => each.check), id: Result.mapError(id, (failure) => failure.message) }
  })

/** A step run, its answer and its check as a receipt names it. */
const timed = <A, E, R>(step: ReceiptStep<A, E, R>) =>
  Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis
    const answer = yield* step.run
    const to = yield* Clock.currentTimeMillis
    const durationMs = Math.max(0, to - from)
    return { answer, check: { command: step.command, code: step.code(answer), seconds: Math.round(durationMs / 1000), durationMs } }
  })

/**
 * A script's receipt of `kind` for the checkout at `path`, outside Effect (scripts/receipt.ts): each step's
 * command run in turn, or the exit of a proof already made, not run here; answers the checks as written and
 * the receipt batch id in the ledger, or why it is not recorded. `callsLayer`: the ledger (`ledgerLayer`).
 */
export interface ScriptReceiptOptions {
  readonly env?: Readonly<Record<string, string>>
  readonly ledger?: typeof LedgerCalls.Service
  readonly callsLayer?: Layer.Layer<LedgerCalls>
}

const withLedger = <A, E>(program: Effect.Effect<A, E, Scope.Scope>, options: ScriptReceiptOptions) =>
  Effect.runPromise(
    Effect.scoped(Option.match(Option.fromUndefinedOr(options.callsLayer), { onNone: () => program, onSome: (layer) => program.pipe(Effect.provide(layer)) })),
  )

export const scriptReceipts = (
  path: string,
  kind: Receipt["kind"],
  steps: ReadonlyArray<{ readonly command: string; readonly exit: number | (() => Promise<number>) }>,
  options: ScriptReceiptOptions = {},
): Promise<{ readonly checks: Receipt["checks"]; readonly id: Result.Result<string, string> }> =>
  withLedger(
    receiptedSteps(
      path,
      kind,
      steps.map((step) => ({
        command: step.command,
        run: Match.value(step.exit).pipe(
          Match.when(Predicate.isNumber, (code) => Effect.succeed(code)),
          Match.orElse((run) => Effect.promise(run)),
        ),
        code: (answer: number) => answer,
      })),
      options.env,
      options.ledger,
    ),
    options,
  )

/**
 * One check a script outside Effect runs for its receipt (scripts/gate.ts's full gate, scripts/post-land.ts's
 * deep run): `step` run as `command` from where the checkout at `path` stands now, its receipt of `kind`
 * written from there with the exit `code` reads off its answer. The step runs even when the receipt cannot be
 * read or written, which is said on stderr; its answer stands.
 */
export const scriptReceipt = <A>(
  path: string,
  kind: Receipt["kind"],
  command: string,
  step: () => Promise<A>,
  code: (answer: A) => number,
  options: ScriptReceiptOptions = {},
): Promise<A> => {
  const kit = receipts("", options.env, options.ledger)
  const unwritten = (why: string) => Console.error(`${command}: its receipt was not recorded (nothing is kept; a land runs its check again): ${why}`)
  const program = Effect.gen(function* () {
    const at = yield* Effect.result(kit.snapshot(path))
    const ran = yield* timed({ command, run: Effect.promise(step), code })
    yield* Result.match(at, {
      onFailure: (failure) => unwritten(failure.message),
      onSuccess: (from) =>
        Effect.flatMap(kit.made(path, from, kind, [ran.check]), kit.write).pipe(
          Effect.asVoid,
          Effect.catch((failure: RiftFailed) => unwritten(failure.message)),
        ),
    })
    return ran.answer
  })
  return withLedger(program, options)
}

export const layer = (options: Options): Layer.Layer<Landing> =>
  Layer.effect(
    Landing,
    Effect.gen(function* () {
      const env = Option.getOrElse(Option.fromUndefinedOr(options.env), () => ({}))
      const fromContext = yield* Effect.serviceOption(LedgerCalls)
      const resolved = yield* Option.match(Option.orElse(Option.fromUndefinedOr(options.ledger), () => fromContext), {
        onSome: (given) => Effect.succeed(Option.some(given)),
        onNone: () => defaultLedgerCalls(env),
      })
      const { spawn, run } = commands(options.env)
      const kept = receipts(options.logs, options.env, Option.getOrUndefined(resolved))
  const git = (path: string, ...args: ReadonlyArray<string>) => run(["git", "-C", path, ...args], path)
  const trimmed = (path: string, ...args: ReadonlyArray<string>) => git(path, ...args).pipe(Effect.map((out) => out.trim()))
  /** A Git config value, or undefined when unset. */
  const setting = (path: string, key: string) =>
    spawn(["git", "-C", path, "config", "--get", key], path).pipe(Effect.map((ran) => (ran.code === 0 && ran.stdout.trim() !== "" ? ran.stdout.trim() : undefined)))
  /** A Git config boolean as Git reads it (`yes`, `on`, `1` …), or undefined when unset; a value Git cannot read as one fails. */
  const flag = (path: string, key: string) =>
    spawn(["git", "-C", path, "config", "--type=bool", "--get", key], path).pipe(
      Effect.flatMap((ran) =>
        ran.code === 0
          ? Effect.succeed(ran.stdout.trim() === "true")
          : ran.code === 1
            ? Effect.succeed(undefined)
            : Effect.fail(new RiftFailed({ operation: "git config", message: ran.stderr.trim() || `${key} is not a boolean` })),
      ),
    )

  const config = Effect.fn("Landing.config")(function* (source: string) {
    const named = yield* setting(source, "workrift.main")
    const head = yield* spawn(["git", "-C", source, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], source)
    const main = named ?? (head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "main")
    const generated = yield* spawn(["git", "-C", source, "config", "--get-all", "rift.generated"], source)
    return {
      main,
      gate: yield* setting(source, "rift.gate"),
      accept: yield* setting(source, "rift.accept"),
      generated: generated.code === 0 ? lines(generated.stdout) : [],
      regenerate: yield* setting(source, "rift.regenerate"),
      push: (yield* flag(source, "rift.push")) ?? true,
      pushBranches: (yield* flag(source, "rift.pushBranches")) ?? false,
      postLand: yield* setting(source, "rift.postLand"),
      mergeCheck: Option.fromUndefinedOr(yield* setting(source, "rift.mergeCheck")),
      focus: Option.fromUndefinedOr(yield* setting(source, "rift.focus")),
    } satisfies LandConfig
  })

  const ownChanges = Effect.fn("Landing.ownChanges")(function* (path: string, source: string) {
    const status = yield* git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", ":(exclude).rift")
    return statusEntries(status)
      .filter((entry) => !same(join(path, entry.file), join(source, entry.file)))
      .map((entry) => entry.line)
  })

  const start = Effect.fn("Landing.start")(function* (integration: string, main: string) {
    // A copy-on-write copy can carry a multi-pack index its packs no longer match; Git then fails to read objects.
    const midx = join(integration, (yield* trimmed(integration, "rev-parse", "--git-path", "objects/pack/multi-pack-index")))
    if (existsSync(midx) && (yield* spawn(["git", "-C", integration, "multi-pack-index", "verify"], integration)).code !== 0) {
      rmSync(midx, { force: true })
      yield* spawn(["git", "-C", integration, "multi-pack-index", "write"], integration)
    }
    const previous = yield* trimmed(integration, "rev-parse", "HEAD")
    yield* spawn(["git", "-C", integration, "merge", "--abort"], integration)
    yield* git(integration, "fetch", "-q", "origin")
    // The integration Rift holds no one's work: a gate that rewrote files (a lint fix) leaves nothing behind; its branch is named for it.
    yield* git(integration, "checkout", "-q", "-f", "-B", basename(integration), `origin/${main}`)
    return { base: yield* trimmed(integration, "rev-parse", "HEAD"), previous } satisfies Started
  })

  const merge = Effect.fn("Landing.merge")(function* (integration: string, from: Unit, settings: LandConfig) {
    yield* git(integration, "fetch", "-q", from.path, from.branch)
    const head = Option.getOrElse(Option.fromUndefinedOr(from.head), () => "FETCH_HEAD")
    const merged = yield* spawn(["git", "-C", integration, "merge", "--no-edit", "-m", `Merge ${from.branch}`, head], integration)
    if (merged.code === 0) return { _tag: "Merged" as const, regenerated: [] } satisfies Merged
    const files = lines(yield* git(integration, "diff", "--name-only", "--diff-filter=U"))
    if (files.length === 0) {
      yield* spawn(["git", "-C", integration, "merge", "--abort"], integration)
      return yield* new RiftFailed({ operation: "git merge", message: (merged.stderr.trim() || merged.stdout.trim()).split("\n").slice(-20).join("\n") })
    }
    if (!files.every((file) => isLock(file) || settings.generated.includes(file))) {
      yield* git(integration, "merge", "--abort")
      return { _tag: "Conflict" as const, files } satisfies Merged
    }
    // Only written files conflict: take the Rift's side and write them again for the merged sources.
    yield* git(integration, "checkout", "-q", "--theirs", "--", ...files)
    for (const lock of files.filter(isLock)) yield* run(["sh", "-c", INSTALLS[basename(lock)]![1]], join(integration, dirname(lock)))
    if (settings.regenerate !== undefined) yield* run(["sh", "-c", settings.regenerate], integration)
    yield* git(integration, "add", "--", ...files)
    yield* git(integration, "commit", "-q", "--no-edit")
    return { _tag: "Merged" as const, regenerated: files } satisfies Merged
  })

  const install = Effect.fn("Landing.install")(function* (integration: string, previous: string) {
    // A deleted lock file needs no install, and its folder may be gone with it: a spawn there fails ENOENT.
    const changed = lines(yield* git(integration, "diff", "--name-only", "--diff-filter=d", previous, "HEAD")).filter(isLock)
    const committed: Array<string> = []
    for (const lock of changed) {
      const [frozen, free] = INSTALLS[basename(lock)]!
      const where = join(integration, dirname(lock))
      if ((yield* spawn(["sh", "-c", frozen], where)).code !== 0) yield* run(["sh", "-c", free], where)
      if ((yield* git(integration, "status", "--porcelain", "--", lock)).trim() !== "") {
        yield* git(integration, "add", "--", lock)
        yield* git(integration, "commit", "-q", "-m", `chore: ${lock} after landing`, "--", lock)
        committed.push(lock)
      }
    }
    return committed
  })

  const regenerate = Effect.fn("Landing.regenerate")(function* (integration: string, settings: LandConfig) {
    if (settings.regenerate === undefined) return []
    yield* run(["sh", "-c", settings.regenerate], integration)
    const status = yield* git(integration, "status", "--porcelain=v1", "-z", "--untracked-files=all")
    const files = statusEntries(status)
      .map((entry) => entry.file)
      .filter((file) => settings.generated.includes(file) || isLock(file))
    if (files.length === 0) return []
    yield* git(integration, "add", "--", ...files)
    yield* git(integration, "commit", "-q", "-m", "chore: regenerate generated files after landing", "--", ...files)
    return files
  })

  const locks = lockFiles(options.logs)
  const check = Effect.fn("Landing.check")(function* (path: string, label: keyof typeof CHECK_LOCKS, command: string, env: Readonly<Record<string, string>>, name: string = label) {
    mkdirSync(options.logs, { recursive: true })
    const log = join(options.logs, `${basename(path)}.${name}.log`)
    const started = Date.now()
    const argv = checkArgv(command, log)
    // RIFT_LAND_CHECK tells the command which check it runs: a full gate run as the land's gate check runs under these locks, not in a turn of its own.
    const ran = yield* holding(CHECK_LOCKS[label](locks), spawn(argv, path, { ...env, RIFT_LAND_CHECK: label }))
    const output = existsSync(log) ? readFileSync(log, "utf8") : ran.stderr
    return { code: ran.code, seconds: Math.round((Date.now() - started) / 1000), log, output } satisfies Ran
  })

  const postLand = Effect.fn("Landing.postLand")(function* (path: string, command: string, env: Readonly<Record<string, string>>) {
    mkdirSync(options.logs, { recursive: true })
    const report = join(options.logs, `${basename(path)}.post-land.report.md`)
    rmSync(report, { force: true })
    const ran = yield* check(path, "post-land", command, {
      ...env,
      RIFT_POST_LAND_REPORT: report,
      RIFT_LAND_CHECKS_LOCK: locks.checks,
      RIFT_LAND_ACCEPT_LOCK: locks.accept,
      RIFT_LAND_FORK_LOCK: locks.fork,
      RIFT_LAND_LOGS: options.logs,
    })
    return { ...ran, report: existsSync(report) ? readFileSync(report, "utf8") : undefined } satisfies PostLanded
  })

  /** The check label (log name and locks) each kind of receipted run runs as. */
  const LABEL = { round: "focus", merge: "merge", accept: "accept" } as const

  /**
   * One check of `kind` run as `command` from where the checkout at `path` stands now, its receipt recorded from
   * there. The check runs and its exit decides whatever the ledger does: a receipt the ledger cannot take is said
   * once and not kept, so the next land runs that check again.
   */
  const receipted = Effect.fn("Landing.receipted")(function* (path: string, kind: "round" | "merge" | "accept", command: string, env: Readonly<Record<string, string>>) {
    const at = yield* kept.snapshot(path)
    const from = yield* Clock.currentTimeMillis
    const ran = yield* check(path, LABEL[kind], command, env)
    const to = yield* Clock.currentTimeMillis
    const receipt = yield* kept.made(path, at, kind, [{ command: command, code: ran.code, seconds: ran.seconds, durationMs: Math.max(0, to - from) }])
    yield* kept.record(receipt)
    return { ran, receipt }
  })

  const headOf = (path: string) => trimmed(path, "rev-parse", "HEAD")

  const runLines = Effect.fn("Landing.lines")(function* (path: string, asked: LineRun) {
    mkdirSync(options.logs, { recursive: true })
    const fileOf = (name: string) => join(options.logs, `${basename(path)}.${name}.json`)
    const [laws, answer] = [fileOf("laws"), fileOf("result")]
    yield* publishReviewInput("land laws", laws, siblingReviewInputLock(laws), "owner-only", encodeRunLines({ laws: asked.laws.flatMap((law) => law.units.map((unit) => ({ unit, command: law.command }))) }))
    // An earlier run's answer never stands for this one's.
    rmSync(answer, { force: true })
    const env = { RIFT_LAND_BASE: asked.base, [LINES_ENV]: laws, [RESULT_ENV]: answer }
    const head = yield* headOf(path)
    const done = yield* Match.value(asked.kind).pipe(
      Match.when("merge", () => Effect.map(receipted(path, "merge", asked.command, env), ({ ran, receipt }) => ({ ran, merge: Option.some(receipt) }))),
      Match.orElse(() => Effect.map(check(path, "gate", asked.command, env), (ran) => ({ ran, merge: Option.none<Receipt>() }))),
    )
    const found = Option.liftPredicate(answer, existsSync).pipe(
      Option.flatMap((file) => decodeRunResult(readFileSync(file, "utf8"))),
      Option.filter((result) => result.head === head),
      Option.map((result) => result.lines),
    )
    const { lines: ran, owed } = answered(asked, done.ran, found)
    const beside = yield* Effect.forEach(owed, (law, index) =>
      Effect.map(check(path, "gate", law.command, { RIFT_LAND_BASE: asked.base }, `law-${index + 1}`), (each) => ({
        name: law.command,
        exit: each.code,
        seconds: each.seconds,
        units: law.units,
        paths: [],
        log: each.log,
      })),
    )
    return { lines: [...ran, ...beside], merge: done.merge }
  })

  const holds = (path: string, head: string) =>
    Effect.map(spawn(["git", "-C", path, "merge-base", "--is-ancestor", head, "HEAD"], path), (ran) => ran.code === 0)

  const standing = (path: string) => kept.standing(path)

  const changed = Effect.fn("Landing.changed")(function* (path: string, main: string) {
    const from = yield* trimmed(path, "merge-base", "HEAD", `origin/${main}`)
    return lines(yield* git(path, "diff", "--name-only", "--no-renames", "--diff-filter=d", from, "HEAD")).map((file) => join(path, file))
  })

  const record = Effect.fn("Landing.record")(function* (landed: LandRecord) {
    const text = yield* Schema.encodeEffect(LandRecordJson)(landed).pipe(Effect.mapError((error) => new RiftFailed({ operation: "land record", message: error.message })))
    const file = join(receiptsDir(options.logs), `${landed.head}.land.json`)
    yield* publishReviewInput("land record", file, reviewInputLock(options.logs), "owner-only", `${text}\n`)
    return file
  })

  const hostLoad = Effect.sync((): HostLoad => ({ load: loadavg()[0] ?? 0, cores: availableParallelism() }))

  /**
   * Pushes HEAD to `branch` on origin by origin's fetch URL, never forced, and moves `origin/<branch>` there
   * as a push by the remote's name would. By the URL, not the name: a workspace `work new` made has a push
   * URL that refuses every push, and the land is the one owner of pushes to origin.
   */
  const pushToOrigin = Effect.fn("Landing.pushToOrigin")(function* (path: string, branch: string) {
    const url = yield* trimmed(path, "remote", "get-url", "origin")
    yield* git(path, "push", "-q", url, `HEAD:refs/heads/${branch}`)
    yield* git(path, "update-ref", `refs/remotes/origin/${branch}`, "HEAD")
  })

  /** Fails when origin's `<main>`, read now, is not in HEAD. */
  const onMain = Effect.fn("Landing.onMain")(function* (path: string, main: string) {
    yield* git(path, "fetch", "-q", "origin")
    if (!(yield* holds(path, `origin/${main}`)))
      return yield* new RiftFailed({ operation: MAIN_MOVED, message: `origin/${main} moved while the gate ran; land the batch again to merge it first.` })
  })

  const push = Effect.fn("Landing.push")(function* (path: string, main: string) {
    yield* onMain(path, main)
    // Main can move between that read and the push: origin refuses it, and a second read says which refusal it was.
    yield* pushToOrigin(path, main).pipe(Effect.catch((refused) => Effect.andThen(onMain(path, main), Effect.fail(refused))))
    return yield* trimmed(path, "log", "-1", "--format=%h %s")
  })

  const pushBranch = Effect.fn("Landing.pushBranch")(function* (unit: Unit) {
    yield* pushToOrigin(unit.path, unit.branch)
    return yield* trimmed(unit.path, "log", "-1", "--format=%h %s")
  })

  const sync = Effect.fn("Landing.sync")(function* (path: string) {
    yield* git(path, "fetch", "-q", "origin")
  })

      return Landing.of({ config, ownChanges, start, merge, install, regenerate, check, postLand, hostLoad, push, pushBranch, sync, standing, changed, headOf, receipted, record, lines: runLines, holds })
    }),
  )
