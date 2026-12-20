// The instabox seam (instabox.ts) over the instabox CLI (on PATH, signed in) and OpenSSH. exec goes over ssh through
// instabox's gateway, with the box's ssh config fetched fresh (its certificate is short-lived) and kept a few minutes:
// ssh carries stdin and stdout byte for byte with no size cap, where `instabox exec` caps output at 1 MiB and refuses
// bytes that are not UTF-8. A box that paused itself is woken once (`instabox wake`) before an exec says box-paused.
import { Clock, Effect, FileSystem, Option, Path, Schema, Stream } from "effect"
import { type BoxInfo, type BoxName, type BoxSpec, type ExecResult, type Instabox, InstaboxFailure, type InstaboxFailureKind, metadataOf } from "../instabox.ts"
import { runner } from "../process/run.ts"

/** One argument quoted for a POSIX shell. */
export const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

const Listed = Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String, metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }))
const decodeListed = Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))

/** instabox's machine states as the supervisor reads them. */
export const stateOf = (state: string): BoxInfo["state"] => {
  if (state === "running") return "ready"
  if (["suspended", "suspending", "stopped", "stopping", "paused"].includes(state)) return "paused"
  if (["deleting", "deleted"].includes(state)) return "removing"
  return "creating"
}

/** The create call's flags: the name, a snapshot or template, a size, and Secret NAMES only. */
export const createArgs = (spec: BoxSpec): ReadonlyArray<string> => {
  const args = ["create", "--name", spec.name, "--json"]
  for (const snapshot of Option.toArray(Option.fromUndefinedOr(spec.snapshot))) args.push("--snapshot", snapshot)
  for (const template of Option.toArray(Option.fromUndefinedOr(spec.template))) args.push("--template", template)
  for (const vcpus of Option.toArray(Option.fromUndefinedOr(spec.vcpus))) args.push("--vcpus", String(vcpus))
  for (const memMib of Option.toArray(Option.fromUndefinedOr(spec.memMib))) args.push("--mem-mib", String(memMib))
  for (const lineage of Option.toArray(Option.fromUndefinedOr(spec.lineage)))
    for (const [key, value] of Object.entries(metadataOf(lineage))) args.push("--meta", `${key}=${value}`)
  const secrets = Option.getOrElse(Option.fromUndefinedOr(spec.secrets), () => [])
  args.push("--secrets", Option.getOrElse(Option.liftPredicate(secrets.join(","), (names) => names !== ""), () => "none"))
  return args
}

/** How long a fetched ssh config is used before it is fetched again. */
const CONFIG_KEPT_MS = 5 * 60 * 1_000

const failure = (kind: InstaboxFailureKind, message: string) => new InstaboxFailure({ kind, message })

/** The seam; needs the platform's spawner and file system, and a scratch directory for the ssh configs. */
export const cliInstabox = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-box-" })
  const configs = new Map<BoxName, { readonly file: string; readonly at: number }>()
  /**
   * The scratch directory, made again when it is gone: the seam outlives the plugin instance whose scope made it (one
   * supervisor per record file in a process, cmd/box), and a plugin reload ends that scope. Its configs went with it.
   */
  const here = Effect.asVoid(
    Effect.when(
      Effect.andThen(Effect.sync(() => configs.clear()), Effect.ignore(fs.makeDirectory(scratch, { recursive: true }))),
      Effect.map(Effect.orElseSucceed(fs.exists(scratch), () => false), (there) => !there),
    ),
  )
  const cli = (args: ReadonlyArray<string>, kind: InstaboxFailureKind) =>
    Effect.andThen(here, run(scratch, ["instabox", ...args])).pipe(Effect.mapError((error) => failure(kind, error.reason)))
  const said = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

  const list = () =>
    Effect.gen(function* () {
      const ran = yield* cli(["ls", "--json"], "unknown")
      if (ran.exitCode !== 0) return yield* failure("unknown", `instabox ls: exit ${ran.exitCode} ${ran.stderr.trim()}`)
      const boxes = yield* decodeListed(said(ran.stdout)).pipe(Effect.mapError((error) => failure("unknown", error.message)))
      return boxes.map((box): BoxInfo => ({ name: box.name, state: stateOf(box.state), ...Option.match(Option.fromUndefinedOr(box.metadata), { onNone: () => ({}), onSome: (metadata) => ({ metadata }) }) }))
    })

  const configOf = (box: BoxName) =>
    Effect.gen(function* () {
      yield* here
      const now = yield* Clock.currentTimeMillis
      const kept = Option.filter(Option.fromUndefinedOr(configs.get(box)), (entry) => now - entry.at < CONFIG_KEPT_MS)
      if (Option.isSome(kept)) return kept.value.file
      const made = yield* cli(["ssh-config", box], "box-missing")
      if (made.exitCode !== 0) return yield* failure("box-missing", `instabox ssh-config ${box}: exit ${made.exitCode}`)
      const file = path.join(scratch, `${box}.ssh`)
      yield* fs.writeFile(file, made.stdout, { mode: 0o600 }).pipe(Effect.mapError((error) => failure("exec-failed", error.message)))
      configs.set(box, { file, at: now })
      return file
    })

  /**
   * The one home command that runs argv in the box: exec, stream and the kernel's channel are this same ssh, run three
   * ways (held whole, streamed, or handed to the caller to run). ssh's own words only for errors, so stderr is the box's.
   */
  const sshArgv = (box: BoxName, argv: ReadonlyArray<string>) =>
    Effect.map(configOf(box), (config): ReadonlyArray<string> => ["ssh", "-F", config, "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", "-T", `instabox-${box}`, argv.map(quote).join(" ")])

  const ssh = (box: BoxName, argv: ReadonlyArray<string>, stdin: string) =>
    Effect.gen(function* () {
      const ran = yield* run(scratch, yield* sshArgv(box, argv), new TextEncoder().encode(stdin)).pipe(
        Effect.mapError((error) => failure("exec-failed", error.reason)),
      )
      const result: ExecResult = { exitCode: ran.exitCode, stdout: said(ran.stdout), stderr: ran.stderr }
      return result
    })

  /** The channel to argv in the box: the same ssh, made, not run (the kernel runs it as its worker). */
  const tunnel = sshArgv

  /** An exec ssh could not make (exit 255): the box is gone, paused, its certificate expired, or the call failed. */
  const unreached = (box: BoxName, result: ExecResult) =>
    Effect.gen(function* () {
      configs.delete(box)
      if (/certificate/i.test(result.stderr)) return yield* failure("cert-expired", result.stderr.trim())
      const listed = Option.fromUndefinedOr((yield* list()).find((each) => each.name === box))
      if (Option.isNone(listed)) return yield* failure("box-missing", `${box} is not listed`)
      if (listed.value.state === "paused") return yield* failure("box-paused", `${box} is paused`)
      return yield* failure("exec-failed", result.stderr.trim())
    })

  const exec = (box: BoxName, argv: ReadonlyArray<string>, stdin = "") =>
    Effect.gen(function* () {
      const first = yield* ssh(box, argv, stdin)
      if (first.exitCode !== 255) return first
      const why = yield* Effect.flip(unreached(box, first))
      if (why.kind !== "box-paused") return yield* why
      yield* cli(["wake", box], "box-paused")
      const second = yield* ssh(box, argv, stdin)
      if (second.exitCode !== 255) return second
      return yield* unreached(box, second)
    })

  /** Run argv in the box over ssh with stdin/stdout streamed; nothing of unbounded size is held whole. */
  const stream: NonNullable<Instabox["stream"]> = (box, argv, io) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* run
          .spawn(scratch, yield* sshArgv(box, argv), io.stdin)
          .pipe(Effect.mapError((error) => failure("exec-failed", error.reason)))
        const [value, err, code] = yield* Effect.all(
          [
            io.stdout(handle.stdout),
            Stream.mkString(Stream.decodeText(handle.stderr.pipe(Stream.mapError((error) => failure("exec-failed", error.message))))),
            handle.exitCode.pipe(Effect.mapError((error) => failure("exec-failed", error.message))),
          ],
          { concurrency: 3 },
        )
        if (code === 255) {
          const why = yield* Effect.flip(unreached(box, { exitCode: code, stdout: "", stderr: err }))
          return yield* why
        }
        return { exitCode: code, stderr: err, value }
      }),
    )

  const resize = (box: BoxName, diskGb: number) =>
    Effect.gen(function* () {
      const ran = yield* cli(["resize", box, "--disk", String(diskGb)], "exec-failed")
      if (ran.exitCode !== 0) return yield* failure("exec-failed", `instabox resize: exit ${ran.exitCode} ${ran.stderr.trim()}`)
    })

  const instabox: Instabox = {
    create: (spec) =>
      Effect.gen(function* () {
        const ran = yield* cli(createArgs(spec), "create-failed")
        if (ran.exitCode === 6) return yield* failure("create-timeout", ran.stderr.trim())
        if (ran.exitCode !== 0) return yield* failure("create-failed", `exit ${ran.exitCode} ${ran.stderr.trim()}`)
        return spec.name
      }),
    exec,
    tunnel,
    stream,
    resize,
    remove: (box) =>
      Effect.gen(function* () {
        const ran = yield* cli(["rm", box, "--yes"], "remove-failed")
        configs.delete(box)
        if (ran.exitCode === 0) return
        if (/not found/i.test(ran.stderr)) return yield* failure("box-missing", ran.stderr.trim())
        return yield* failure("remove-failed", `exit ${ran.exitCode} ${ran.stderr.trim()}`)
      }),
    list,
  }
  return instabox
})