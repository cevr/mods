/**
 * One proof against a real, EXISTING instabox box (bun cmd/box/prove.ts <box>): a boxed session's shell, write and
 * read run in that box through the supervisor's Boxes.tool and the instabox CLI seam, and the home stays untouched.
 *
 * It creates and removes no box: the record names the given box as this session's, ready, and the seam's create and
 * remove refuse. Its files live under a fresh directory in the box user's home, which it removes at the end with the
 * run directory its shell used. It makes no model request.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Clock, Console, Context, Data, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { cliInstabox } from "@dotfiles/opencode-box/cli/instabox"
import * as Files from "@dotfiles/opencode-box/files"
import { type Instabox, InstaboxFailure } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner } from "@dotfiles/opencode-box/process/run"
import { memoryRecord } from "@dotfiles/opencode-box/record"
import { inBox } from "@dotfiles/opencode-box/route"
import { makeRuns } from "@dotfiles/opencode-box/runs"
import { Boxes } from "@dotfiles/opencode-box/service"
import { layer } from "@dotfiles/opencode-box/supervisor"

const SESSION = "ses_prove"

/** Why the proof stopped. */
class ProofFailed extends Data.TaggedError("ProofFailed")<{ readonly message: string }> {}
const shown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const Handle = Schema.Struct({ id: Schema.String, state: Schema.String, exitCode: Schema.optionalKey(Schema.Number), output: Schema.String })

const prove = Effect.gen(function* () {
  const box = yield* Effect.fromOption(Option.fromUndefinedOr(argv[2])).pipe(Effect.mapError(() => new ProofFailed({ message: "usage: bun cmd/box/prove.ts <existing box name>" })))
  const fs = yield* FileSystem.FileSystem
  const home = yield* runner
  const live = yield* cliInstabox
  const refuse = (what: string) => Effect.fail(new InstaboxFailure({ kind: "unknown", message: what + " is not allowed in the proof" }))
  const instabox: Instabox = { ...live, create: () => refuse("create"), remove: () => refuse("remove") }
  const listed = yield* Effect.fromOption(Option.fromUndefinedOr((yield* live.list()).find((each) => each.name === box))).pipe(
    Effect.mapError(() => new ProofFailed({ message: box + " is not listed; the proof uses an existing box only" })),
  )
  yield* Console.log("box " + box + ": " + listed.state)

  const record = memoryRecord({ held: [], queue: [], boxes: [{ session: SESSION, name: box, config: { secrets: [] }, phase: "ready", ending: "live", failed: false }] })
  const boxes = Context.get(yield* Layer.build(layer(instabox, { record })), Boxes)
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "box-prove-home-" })
  const root = ".box-prove-" + String(yield* Clock.currentTimeMillis)
  const place: Place = { directory: homeDir, root }
  const run = inBox(boxes, SESSION, { tries: 1, pause: Effect.void })
  const scope = yield* Effect.scope
  const runs = yield* makeRuns({ notify: () => Effect.void, fork: (work) => Effect.asVoid(Effect.forkIn(work, scope)) })

  const text = "written by the box proof ✓\n"
  yield* Files.write(run, place, { path: homeDir + "/proof.txt", content: text })
  const read = yield* Files.read(run, place, { path: "proof.txt" })
  const shell = Schema.decodeUnknownSync(Handle)((yield* runs.shell(SESSION, run, place, { command: "hostname; pwd; cat proof.txt" })).output)
  const homeHost = new TextDecoder().decode((yield* home(homeDir, ["hostname"])).stdout).trim()
  const homeFiles = yield* fs.readDirectory(homeDir)

  yield* Console.log("box shell: " + shell.state + " " + String(shell.exitCode) + "\n" + shell.output)
  yield* Console.log("box read: " + shown(read.content))
  yield* Console.log("home hostname: " + homeHost)
  yield* Console.log("home scratch files: " + shown(homeFiles))
  const boxHost = shell.output.split("\n")[0] ?? ""
  const ok = shell.exitCode === 0 && boxHost !== homeHost && shell.output.endsWith(text) && homeFiles.length === 0
  yield* Console.log("proof: " + Option.match(Option.liftPredicate(ok, Boolean), { onNone: () => "FAIL", onSome: () => "PASS" }))

  // Leave the box as it was: the proof's directory and its shell's run directory.
  const cleaned = yield* live.exec(box, ["rm", "-rf", root, ".box/runs/" + shell.id])
  yield* Console.log("cleaned: exit " + String(cleaned.exitCode))
  if (!ok) return yield* new ProofFailed({ message: "proof failed" })
})

BunRuntime.runMain(prove.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
