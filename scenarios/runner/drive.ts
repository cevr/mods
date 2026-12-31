// What the kept scenarios do on the scratch server: open a session on the scripted model, type a prompt (the model
// does what its `verify:` lines say, sim/verify-model.ts), read the session back, run a kernel cell and wait for its
// printed mark.
import { Duration, Effect, Exit, Option, PubSub, Schema } from "effect"
import { ScenarioFailed, Scratch } from "./scenario.ts"
import type { Server } from "./server.ts"

const Created = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The scripted model, and its short-cache twin (a running call's status comes within seconds there). */
export const SIM = { providerID: "sim", id: "sim-model" }
export const SIM_SHORT = { providerID: "simshort", id: "sim-model" }

/** Opens a session of `agent` on `model` in the scratch project; answers its id. */
export const session = (server: Server, model: typeof SIM = SIM, agent = "orchestrator") =>
  server.post("/api/session", { agent, model, location: { directory: server.project } }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(Created)(text)),
    Effect.map((created) => created.data.id),
    Effect.mapError((cause) => new ScenarioFailed({ step: "session", reason: String(cause) })),
  )

/** Types `text` into session `id`. */
export const prompt = (server: Server, id: string, text: string) => Effect.asVoid(server.post(`/api/session/${id}/prompt`, { text }))

/** Session `id` as the server answers it: every message, as JSON text. */
export const context = (server: Server, id: string) => server.get(`/api/session/${id}/context`)

/** A prompt line that has the model call the kernel with `code`. */
export const kernelCall = (code: string) => `verify: call kernel ${encodeJson({ code })}`

/** `value` as a JavaScript literal, for code typed into a cell. */
export const quote = (value: Schema.Json) => encodeJson(value)

/** JSON text as a person reads it: escaped quotes and new lines undone. */
export const plain = (text: string) => text.replaceAll("\\n", "\n").replaceAll('\\"', '"')

/**
 * Reads `read` now and again on each change the scenario can see (its server's events, a file written under its
 * scratch or its server's logs: `Scratch.changes`) until `ok` holds of its answer; no timer reads it. `ms` only bounds
 * the wait: past it, the last answer and `held: false`. A read that fails is read again on the next change.
 */
export const until = <A, E, R>(read: Effect.Effect<A, E, R>, ok: (value: A) => boolean, ms: number) =>
  Effect.gen(function* () {
    const scratch = yield* Scratch
    const changed = yield* PubSub.subscribe(scratch.changes)
    const settled = (value: A) => Effect.succeed(Option.some(value)).pipe(Effect.when(Effect.succeed(ok(value))), Effect.map(Option.flatten))
    // The changes seen so far are dropped just before each read (it sees them all), never after it: a change made while
    // it reads, or just after, wakes the next read, so none is lost.
    const loop: Effect.Effect<A, never, R> = PubSub.takeUpTo(changed, 1_000).pipe(
      Effect.andThen(Effect.exit(read)),
      Effect.flatMap((exit) => Exit.match(exit, { onFailure: () => Effect.succeedNone, onSuccess: settled })),
      Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: () => PubSub.take(changed).pipe(Effect.andThen(Effect.suspend(() => loop))) })),
    )
    return yield* loop.pipe(
      Effect.map((value) => ({ held: true, value })),
      // Past the bound, one last read decides: what it shows, held or not.
      Effect.timeoutOrElse({ duration: Duration.millis(ms), orElse: () => Effect.map(read, (value) => ({ held: ok(value), value })) }),
    )
  }).pipe(Effect.scoped)

/**
 * Until no session of the server runs (`/api/session/active` empty), read on each change: the event that ends every turn
 * a step began, and so any report, wake or repeat it brings.
 */
export const settled = (server: Server, ms = 60_000) => until(server.get("/api/session/active"), (text) => /"data":\{\s*\}/.test(text), ms)

/**
 * Whether `ok` holds of `read` once the server settled (`settled`): what a step brings, a second report or a repeated
 * line, has come by then. Answers as `until` does: held, and the answer read.
 */
export const onceSettled = <A, E, R>(server: Server, read: Effect.Effect<A, E, R>, ok: (value: A) => boolean, ms = 60_000) =>
  Effect.gen(function* () {
    const quiet = yield* settled(server, ms)
    const value = yield* read
    return { held: quiet.held && ok(value), value }
  })

/** The text after `mark=` in session text, up to the end of that output. */
export const marked = (text: string, mark: string): Option.Option<string> =>
  Option.map(Option.fromNullishOr(new RegExp(`${mark}=((?:[^"\\\\]|\\\\.)*)`).exec(text)), (found) => plain(found[1] ?? ""))

/** A session's messages as the server answers them: the kernel calls' parts and the handle letters, the rest as they are. */
const Context = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        content: Schema.optionalKey(Schema.Array(Schema.Json)),
        metadata: Schema.optionalKey(Schema.Json),
      }),
    ),
  }),
)
const decodeContext = Schema.decodeUnknownOption(Context)
/** A kernel call's part: its code, and what it answered. */
const KernelPart = Schema.Struct({
  name: Schema.Literal("kernel"),
  state: Schema.Struct({
    input: Schema.Struct({ code: Schema.String }),
    content: Schema.optionalKey(Schema.Json),
  }),
})
const decodeKernelPart = Schema.decodeUnknownOption(KernelPart)
/** A handle letter's metadata: the handles it tells settled. */
const Letter = Schema.Struct({ source: Schema.Literal("handles"), handles: Schema.Array(Schema.Struct({ id: Schema.String })) })
const decodeLetter = Schema.decodeUnknownOption(Letter)
/** What carries a letter: a message, or one result of a digest (several results that came together as one message). */
interface Lettered {
  readonly metadata?: Schema.Json
}
const Digest = Schema.Struct({ results: Schema.Array(Schema.Struct({ metadata: Schema.optionalKey(Schema.Json) })) })
const decodeDigest = Schema.decodeUnknownOption(Digest)
/** The handle letters a message holds: its own, or each one its digest carries. */
const lettersOf = (item: Lettered): ReadonlyArray<typeof Letter.Type> =>
  [item, ...Option.toArray(decodeDigest(item.metadata)).flatMap((digest) => digest.results)].flatMap((each) => Option.toArray(decodeLetter(each.metadata)))

/** The handle `mark`'s cell runs on as past its hold, in session text: none before its answer says so. */
export const keptOf = (text: string, mark: string): Option.Option<string> =>
  Option.flatMap(decodeContext(text), (session) =>
    Option.fromUndefinedOr(
      session.data
        .flatMap((item) => item.content ?? [])
        .flatMap((part) => Option.toArray(decodeKernelPart(part)))
        .filter((part) => part.state.input.code.includes(encodeJson(mark)))
        .flatMap((part) => Option.toArray(Option.fromNullishOr(/still running: (cont_\w+)/.exec(encodeJson(part.state))?.[1])))[0],
    ),
  )

/** Whether a handle letter in session text, alone or in a digest, tells `handle` settled. */
export const lettered = (text: string, handle: string): boolean =>
  Option.exists(decodeContext(text), (session) =>
    session.data.some((item) => lettersOf(item).some((letter) => letter.handles.some((told) => told.id === handle))),
  )

/**
 * Runs `code` as a kernel cell in session `id` (the cell prints `<mark>=<what it found>`) and waits for the mark;
 * the model then says `<mark>_SAID`. A cell that runs on past its waiting bound is followed to its end,
 * whose letter carries what it printed. Answers what the mark printed, or none past `ms`.
 */
export const cell = (server: Server, id: string, code: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    yield* prompt(server, id, `${kernelCall(code)}\nverify: say ${mark}_SAID`)
    const answer = yield* answerOf(server, id, mark, ms)
    // A cell's mark is printed before its turn's last model request (its reply): a step counted from here on must not
    // see that request, so the cell ends with its turn, once the session is no longer active.
    if (Option.isSome(answer)) yield* until(server.get("/api/session/active"), (text) => !text.includes(id), ms)
    return answer
  })

/** What `mark`'s cell printed, in its answer or, when it ran on past its waiting bound, in its end's letter; none past `ms`. */
export const answerOf = (server: Server, id: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    const seen = yield* until(context(server, id), (text) => Option.isSome(marked(text, mark)) || Option.isSome(keptOf(text, mark)), ms)
    const direct = marked(seen.value, mark)
    if (Option.isSome(direct)) return direct
    return yield* Option.match(keptOf(seen.value, mark), { onNone: () => Effect.succeedNone, onSome: (handle) => followed(server, id, handle, mark, ms) })
  })

/** What `mark`'s cell, which runs on as `handle`, printed: read in its end's letter once that came. */
export const followed = (server: Server, id: string, handle: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    const letter = yield* until(context(server, id), (text) => lettered(text, handle), ms)
    if (!letter.held) return Option.none<string>()
    return marked(letter.value, mark)
  })

/** A cell body that runs `expression` and prints it, an error as `ERR <message>`, after `<mark>=` (written apart, so the prompt never holds the mark). */
export const printed = (mark: string, expression: string) =>
  `let r; try { r = await (${expression}) } catch (e) { r = "ERR " + (e?.message ?? e) }; console.log(${encodeJson(mark)} + "=" + (typeof r === "string" ? r : JSON.stringify(r)))`
