// Public seam: real OpenCode with the real leaf plugin on the host's files and
// processes, a scripted model and tests/leaf-review/fake-leaf.sh as Leaf
// (scenarios/leaf-review.ts, one opencode-drive run in a scratch directory).
// The tool acknowledges and the session idles before any review; the owner's
// terminal opens the review by its id; the verdict reaches the asking session
// once, as a message that wakes it; the same command run again does not open
// Leaf again. It needs OPENCODE_DEV (the fork); without it the test says so and
// checks nothing.
//
// The launcher runs as its own process, `bun cmd/leaf/open.ts <id> <generation>`
// (cmd/leaf/drive.ts `terminal` and `owner`), as a terminal runs it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Console, Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Result } from "../scenarios/leaf-review.ts"
import { RestartResult } from "../scenarios/leaf-review-restart.ts"

/** opencode/: the tests run from it. */
const ROOT = process.cwd()
const LIMIT = "2 minutes"

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** The scenario's files, from one real run; a failed run fails with its output. */
const drive = (fork: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const out = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-review-e2e-" })
    const child = yield* spawner.spawn(
      ChildProcess.make("bunx", ["opencode-drive", "run", "scenarios/leaf-review.ts"], {
        cwd: ROOT,
        env: { OPENCODE_DEV: fork, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: path.join(out, "media") },
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "3 seconds",
      }),
    )
    const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
    const code = yield* child.exitCode.pipe(Effect.timeoutOption(LIMIT))
    const read = (name: string) => fs.readFileString(path.join(out, name))
    if (Option.isSome(code) && code.value === 0)
      return {
        out,
        result: yield* read("leaf-review-result.json").pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Result)))),
        ack: yield* read("leaf-review-ack.txt"),
        verdict: yield* read("leaf-review-verdict.txt"),
        transcripts: yield* read("leaf-review-transcripts.json"),
      }
    const said = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
    const timeout = yield* read("leaf-review-timeout.txt").pipe(Effect.orElseSucceed(() => ""))
    return yield* Effect.die(`the scenario failed (exit ${Option.getOrElse(code, () => "none: it ran past its time")}):\n${said.join("\n").slice(-5000)}\n${timeout}`)
  }).pipe(Effect.scoped)

describe("Leaf reviews on real OpenCode", () => {
  it.live.layer(BunServices.layer)(
    "a plan review is acknowledged at once, opened by its command, and its verdict wakes the session once",
    () =>
      Effect.gen(function* () {
        const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
        if (Option.isNone(fork)) return yield* Console.warn("tests/leaf-review.test.ts: skipped. Set OPENCODE_DEV to the fork.")
        const path = yield* Path.Path
        const run = yield* drive(fork.value)
        const { result } = run
        expect(result.id).toMatch(/^lr_[0-9a-f]{40}$/)
        expect([result.first, result.again, result.openedAgain]).toEqual([0, 3, false])
        // Leaf is handed the spool root's canonical paths (the temp folder sits under macOS's linked /var).
        const real = path.join(yield* (yield* FileSystem.FileSystem).realPath(path.dirname(run.out)), path.basename(run.out))
        // Its result goes in the folder of the generation the receipt's command named.
        expect(result.argv.slice(0, 2)).toEqual(["plan", "--result"])
        expect(result.argv[2]).toMatch(new RegExp(`^${path.join(real, "state", "opencode", "leaf-review", "reviews", result.id)}/g[0-9a-f]{40}/outcome.json$`))
        expect(result.argv[3]).toBe("--title")
        // The session idled on the acknowledgment before any review happened.
        expect(run.ack).toContain("Waiting for the verdict.")
        expect(run.verdict).toContain("Got the verdict")
        // One letter, under the review's id, in the one session.
        expect(run.transcripts.split(`"reviewId":"${result.id}"`).length - 1).toBe(1)
        expect(run.transcripts).toContain(`Leaf review ${result.id} · approved with notes`)
      }),
    150_000,
  )

  it.live.layer(BunServices.layer)(
    "a changes review answered while no server runs reaches its session once after a server starts again and a client opens another directory; another HOME never sees it",
    () =>
      Effect.gen(function* () {
        const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
        if (Option.isNone(fork)) return yield* Console.warn("tests/leaf-review.test.ts: skipped. Set OPENCODE_DEV to the fork.")
        const path = yield* Path.Path
        const run = yield* restart(fork.value)
        const { result } = run
        expect(result.id).toMatch(/^lr_[0-9a-f]{40}$/)
        expect(result.code).toBe(0)
        // The plugin was given no spool: its own is in the server's state folder, not under the scenario's output.
        const review = path.dirname(path.dirname(result.argv[2] ?? ""))
        expect(review.endsWith(path.join("/.local/state/opencode/leaf-review/reviews", result.id))).toBe(true)
        expect(result.argv.slice(0, 5)).toEqual(["review", "--result", path.join(path.dirname(result.argv[2] ?? ""), "outcome.json"), "--patch", path.join(review, "changes.patch")])
        expect(path.basename(path.dirname(result.argv[2] ?? ""))).toMatch(/^g[0-9a-f]{40}$/)
        // An unrelated HOME: its launcher finds no review on this host (3), and a plugin spool there holds nothing of it.
        expect(result.unrelated).toEqual({ code: 3, staged: false, result: "Absent" })
        // After the restart a client opened another directory, never the project: the letter still reached the project's session.
        expect(result.beforeOpen).toBe(false)
        expect([result.opened.endsWith("/elsewhere"), result.opened === result.sessionDirectory]).toEqual([true, false])
        // One letter, under the review's id, saying changes were requested; the session woke on it.
        expect([result.deliveries, result.outcome, result.replied]).toEqual([1, true, true])
      }),
    150_000,
  )
})

/** The restart scenario's result, from one real run with a file database; a failed run fails with its output. */
const restart = (fork: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const out = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-review-restart-" })
    const child = yield* spawner.spawn(
      ChildProcess.make("bunx", ["opencode-drive", "start", "--name", `leaf-review-restart-${process.pid}`, "--dev", fork, "--script", "scenarios/leaf-review-restart.ts"], {
        cwd: ROOT,
        env: { OPENCODE_DEV: fork, SCENARIO_OUT: out, OPENCODE_DRIVE_DB: path.join(out, "opencode.db"), OPENCODE_DRIVE_MEDIA_DIR: path.join(out, "media") },
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "3 seconds",
      }),
    )
    const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
    const code = yield* child.exitCode.pipe(Effect.timeoutOption(LIMIT))
    if (Option.isSome(code) && code.value === 0)
      return { out, result: yield* fs.readFileString(path.join(out, "leaf-review-restart.json")).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RestartResult)))) }
    const said = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
    const timeout = yield* fs.readFileString(path.join(out, "leaf-review-restart-timeout.txt")).pipe(Effect.orElseSucceed(() => ""))
    return yield* Effect.die(`the restart scenario failed (exit ${Option.getOrElse(code, () => "none: it ran past its time")}):\n${said.join("\n").slice(-5000)}\n${timeout}`)
  }).pipe(Effect.scoped)
