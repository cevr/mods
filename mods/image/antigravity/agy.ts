// The Antigravity contract over the `agy` CLI, ported from okra's imageagy:
// one `agy --print` turn on the signed-in Google AI plan whose only allowed
// act is Antigravity's own image tool (generate_image, which the agent may
// reach through its image-generator subagent). Print mode, not ACP: over ACP
// the image tool runs as a subagent call whose update carries no output, no
// path and no image, so the protocol gives nothing the print mode's
// conversation_id does not; both leave the image only in the conversation's
// brain folder, <home>/.gemini/antigravity-cli/brain/<conversation id>/.
//
// The turn runs in agy's default mode with --sandbox, in an empty folder made
// for it: a shell command or a file edit needs an approval print mode cannot
// give, so agy refuses it, lists it under denied_actions and the turn still
// ends. The args never name --mode or --dangerously-skip-permissions.
//
// After the turn, whether it made an image or not, the conversations it
// started (its own and the image-generator subagent's) are cleaned with
// `agy conversations clean` and their brain folders removed; an id that is
// not hex digits and dashes is never deleted by.
import { Array as Arr, Duration, Effect, FileSystem, Layer, Option, Order, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { detail, fail, type ImageFailed } from "../outcome.ts"
import { media } from "../request.ts"
import { Antigravity, type AntigravityAsk } from "../service.ts"
import { sizeHint } from "../size.ts"

/** What one agy run answered. */
export interface Ran {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/** agy could not be run: `missing` when it is not installed. */
export class RunFailed extends Schema.TaggedError<RunFailed>()("RunFailed", {
  missing: Schema.Boolean,
  reason: Schema.String,
}) {}

/** Runs agy with `args` in `cwd`. */
export type Runner = (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<Ran, RunFailed>

export interface Config {
  /** The home whose .gemini holds agy's brain folders. */
  readonly home: string
  /** The folder each turn's empty working folder is made in. */
  readonly scratch: string
  readonly runner: Runner
}

export const PROGRAM = "agy"

/** The brain folder of conversation `id` under `home`, as path segments. */
export const brainSegments = (home: string, id: string) => [home, ".gemini", "antigravity-cli", "brain", id]

/** An id a conversation may be deleted by: hex digits and dashes only, so it names one folder under brain and nothing else. */
export const conversationId = (id: string) => /^[0-9a-f-]{8,64}$/u.test(id)

/** What the turn is told: make one image with the image tool, nothing else. */
export const instruction = (ask: AntigravityAsk) => {
  const head =
    "Generate one image with your image generation tool (generate_image, or the image-generator subagent when that is how you reach it). Do nothing else: no shell command, no file edit, no web request."
  const refs = Arr.match(ask.references, {
    onEmpty: () => "",
    onNonEmpty: (paths) => ` Give the image tool these files as reference images (ImagePaths): ${paths.join(", ")}.`,
  })
  return `${head}${refs} When the image is saved, answer DONE.\n\nImage prompt:\n${ask.prompt}${sizeHint(ask.size)}`
}

/** The turn's args: print mode, JSON out, sandboxed, each reference's folder added (`dirname` the path's). */
export const args = (ask: AntigravityAsk, dirname: (file: string) => string): ReadonlyArray<string> => [
  "--print",
  instruction(ask),
  "--output-format",
  "json",
  "--sandbox",
  "--disable-slash-commands",
  "--print-timeout",
  "600s",
  ...Arr.flatMap(Arr.dedupe(Arr.map(ask.references, dirname)), (dir) => ["--add-dir", dir]),
]

export const cleanArgs = (id: string): ReadonlyArray<string> => ["conversations", "clean", "--yes", id]

/** The turn's JSON answer, as far as it is read. */
interface Answer {
  readonly conversation: string
  readonly status: string
  readonly response: string
  readonly denied: ReadonlyArray<string>
}

const Denied = Schema.Struct({ display_name: Schema.optionalKey(Schema.String), action: Schema.optionalKey(Schema.String) })
const AnswerJson = Schema.Struct({
  conversation_id: Schema.String,
  status: Schema.String,
  response: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  denied_actions: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Array(Denied))),
})

const deniedName = (item: typeof Denied.Type) =>
  Option.getOrElse(Option.orElse(Option.fromNullishOr(item.display_name), () => Option.fromNullishOr(item.action)), () => "unknown")

const parse = (text: string): Option.Option<Answer> =>
  Option.flatMap(Option.liftPredicate(text.indexOf("{"), (at) => at >= 0), (at) =>
    Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(AnswerJson))(text.slice(at)), (raw) => ({
      conversation: raw.conversation_id,
      status: raw.status,
      response: Option.getOrElse(Option.flatten(raw.response), () => ""),
      denied: Arr.map(Option.getOrElse(Option.flatten(raw.denied_actions), () => []), deniedName),
    })),
  )

const SIGNED_OUT = ["not logged in", "not signed in", "log in", "login", "sign in", "unauthenticated", "unauthorized", "credential", "oauth"]

const signedOut = (text: string) => {
  const lower = text.toLowerCase()
  return SIGNED_OUT.some((marker) => lower.includes(marker))
}

const failed = (status: number, text: string): ImageFailed => {
  if (signedOut(text)) return fail("AUTH_MISSING", `Antigravity is not signed in (agy: ${detail(text, [])}). Run \`agy\` once and sign in with Google.`)
  return fail("GENERATION_FAILED", `Antigravity failed (agy exit ${status}): ${detail(text, [])}`)
}

const isJpeg = (data: Uint8Array) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff

/** generate_image's milliseconds before the extension (boat_1796842224201.jpg); -1 when there are none. */
const stamp = (name: string) =>
  Option.match(Option.fromNullishOr(/_(\d+)\.[^.]+$/u.exec(name)), { onNone: () => -1, onSome: (found) => Number(found[1]) })

const refusedWords = (denied: ReadonlyArray<string>) =>
  Arr.match(denied, { onEmpty: () => "", onNonEmpty: (names) => ` Refused tool calls: ${names.join(", ")}.` })

const saidWords = (response: string) => {
  if (response.trim().length === 0) return ""
  return ` Antigravity said: ${detail(response, [])}`
}

const runFailure = (error: RunFailed) => {
  if (error.missing) return fail("AUTH_MISSING", "Antigravity CLI `agy` is not on PATH. Install it, then run `agy` once and sign in with Google.")
  return fail("GENERATION_FAILED", `Cannot run agy: ${error.reason}`)
}

/** The Antigravity contract over agy, on the platform's file system. */
export const make = (config: Config) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const brain = (id: string) => path.join(...brainSegments(config.home, id))
    const names = (dir: string) => fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const isFile = (file: string) =>
      fs.stat(file).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      )

    /** The last image generate_image saved at the top of the brain folder; uploads and scratch live in subfolders. */
    const newest = Effect.fn("Agy.newest")(function* (dir: string) {
      const images = yield* Effect.filter(
        Arr.filter(yield* names(dir), (name) => Option.isSome(media(name))),
        (name) => isFile(path.join(dir, name)),
      )
      return Option.map(Arr.last(Arr.sort(images, Order.mapInput(Order.Number, stamp))), (name) => path.join(dir, name))
    })

    /** The conversations the turn started: each subagent's, named by a file under its .system_generated/subagents, then its own. */
    const started = Effect.fn("Agy.started")(function* (id: string) {
      if (!conversationId(id)) return []
      const files = yield* names(path.join(brain(id), ".system_generated", "subagents"))
      const subs = Arr.filter(
        Arr.map(Arr.filter(files, (name) => name.endsWith(".json")), (name) => name.slice(0, -".json".length)),
        (sub) => conversationId(sub) && sub !== id,
      )
      return [...subs, id]
    })

    /** Cleans the conversations `id` started and removes their brain folders; answers the ids removed. Nothing else is touched. */
    const forget = Effect.fn("Agy.forget")(function* (cwd: string, id: string) {
      const ids = yield* started(id)
      yield* Effect.forEach(ids, (each) =>
        config.runner(cleanArgs(each), cwd).pipe(Effect.ignore, Effect.andThen(fs.remove(brain(each), { recursive: true, force: true }).pipe(Effect.ignore))),
      )
      return ids
    })

    const collect = Effect.fn("Agy.collect")(function* (ran: Ran, answer: Answer) {
      if (answer.status !== "SUCCESS" || ran.status !== 0) {
        return yield* Effect.fail(failed(ran.status, `status ${answer.status}: ${answer.response} ${ran.stderr}`))
      }
      const found = yield* newest(brain(answer.conversation))
      if (Option.isNone(found)) {
        return yield* Effect.fail(fail("NO_IMAGE", `Antigravity made no image.${refusedWords(answer.denied)}${saidWords(answer.response)} Try rephrasing the prompt.`))
      }
      const data = yield* fs.readFile(found.value).pipe(Effect.mapError(() => fail("NO_IMAGE", "Cannot read the image Antigravity saved.")))
      if (!isJpeg(data)) return yield* Effect.fail(fail("GENERATION_FAILED", "Antigravity saved an image that is not the JPEG this route gives; the module converts nothing."))
      return data
    })

    /** One turn in `cwd`; the conversations it started are forgotten whether it made an image or not. */
    const turn = Effect.fn("Agy.turn")(function* (ask: AntigravityAsk, cwd: string) {
      const ran = yield* config.runner(args(ask, path.dirname), cwd).pipe(Effect.mapError(runFailure))
      const answer = parse(ran.stdout)
      if (Option.isNone(answer)) return yield* Effect.fail(failed(ran.status, `${ran.stdout} ${ran.stderr}`))
      if (!conversationId(answer.value.conversation)) {
        return yield* Effect.fail(fail("GENERATION_FAILED", "agy answered a conversation id that is not hex digits and dashes; nothing was read or deleted by it."))
      }
      return yield* collect(ran, answer.value).pipe(Effect.ensuring(forget(cwd, answer.value.conversation)))
    })

    /** A fresh empty folder under scratch for the turn, removed after. */
    const workFolder = fs.makeDirectory(config.scratch, { recursive: true }).pipe(
      Effect.andThen(fs.makeTempDirectoryScoped({ directory: config.scratch, prefix: "agy-" })),
      Effect.mapError((error) => fail("GENERATION_FAILED", `Cannot make agy's working folder: ${error.message}`)),
    )

    return {
      generate: (ask: AntigravityAsk) => Effect.scoped(Effect.flatMap(workFolder, (cwd) => turn(ask, cwd))),
      started,
      forget,
    }
  })

export const layer = (config: Config) => Layer.effect(Antigravity, Effect.map(make(config), (agy) => Antigravity.of({ generate: agy.generate })))

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText, Stream.mkString, Effect.orElseSucceed(() => ""))

const spawnFailure = (error: { readonly reason: { readonly _tag: string }; readonly message: string }) =>
  new RunFailed({ missing: error.reason._tag === "NotFound", reason: error.message })

/** The real agy on PATH as a Runner: stopped when its run is interrupted or passes `timeout`. */
export const spawnRunner = (timeout: Duration.Input, program = PROGRAM) =>
  Effect.map(
    ChildProcessSpawner.ChildProcessSpawner,
    (spawner): Runner =>
      (argv, cwd) =>
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(ChildProcess.make(program, [...argv], { cwd, stdin: "ignore", forceKillAfter: "5 seconds", extendEnv: true }))
            const [stdout, stderr, status] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" })
            return { status: Number(status), stdout, stderr } satisfies Ran
          }),
        ).pipe(
          Effect.mapError(spawnFailure),
          Effect.timeoutOption(timeout),
          Effect.flatMap(Effect.fromOption),
          Effect.mapError((error) => {
            if (error instanceof RunFailed) return error
            return new RunFailed({ missing: false, reason: "agy ran past its time limit" })
          }),
        ),
  )

/** The contract over the real agy on PATH, each run stopped past `timeout`. */
export const liveLayer = (config: Omit<Config, "runner"> & { readonly timeout: Duration.Input }) =>
  Layer.unwrap(Effect.map(spawnRunner(config.timeout), (runner) => layer({ home: config.home, scratch: config.scratch, runner })))
