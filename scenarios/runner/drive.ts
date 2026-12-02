// What the kept scenarios do on the scratch server: open a session on the scripted model, type a prompt (the model
// does what its `verify:` lines say, sim/verify-model.ts), read the session back, run a kernel cell and wait for its
// printed mark.
import { Array as Arr, Effect, Option, Schedule, Schema } from "effect"
import { ScenarioFailed } from "./scenario.ts"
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

/** Polls `read` every 500 ms until `ok` holds of its answer, at most `ms`; the last answer and whether it held. */
export const until = <A, E, R>(read: Effect.Effect<A, E, R>, ok: (value: A) => boolean, ms: number) =>
  read.pipe(
    Effect.filterOrFail(ok, () => new ScenarioFailed({ step: "until", reason: "not yet" })),
    Effect.retry({ schedule: Schedule.spaced("500 millis"), times: Math.ceil(ms / 500) }),
    Effect.map((value) => ({ held: true, value })),
    Effect.catch(() => Effect.map(read, (value) => ({ held: false, value }))),
  )

/** Watches `read` for `ms`: whether `ok` held of every answer (a second report, a new line, never came), and the last. */
export const holdsFor = <A, E, R>(read: Effect.Effect<A, E, R>, ok: (value: A) => boolean, ms: number) =>
  Effect.map(until(read, (value) => !ok(value), ms), (seen) => ({ held: !seen.held, value: seen.value }))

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
/** A kernel call's part: its code, and its record's operations, each with the handle a cut kept it running as. */
const KernelPart = Schema.Struct({
  name: Schema.Literal("kernel"),
  state: Schema.Struct({
    input: Schema.Struct({ code: Schema.String }),
    metadata: Schema.optionalKey(
      Schema.Struct({ operations: Schema.optionalKey(Schema.Array(Schema.Struct({ handle: Schema.optionalKey(Schema.String), output: Schema.optionalKey(Schema.String) }))) }),
    ),
  }),
})
const decodeKernelPart = Schema.decodeUnknownOption(KernelPart)
/** A handle letter's metadata: the handles it tells settled. */
const Letter = Schema.Struct({ source: Schema.Literal("handles"), handles: Schema.Array(Schema.Struct({ id: Schema.String })) })
const decodeLetter = Schema.decodeUnknownOption(Letter)

/** The handle a cut kept the call of `mark`'s cell running as, in session text: none while its cell runs or when none was. */
export const keptOf = (text: string, mark: string): Option.Option<string> =>
  Option.flatMap(decodeContext(text), (session) =>
    Arr.findFirst(
      session.data
        .flatMap((item) => item.content ?? [])
        .flatMap((part) => Option.toArray(decodeKernelPart(part)))
        .filter((part) => part.state.input.code.includes(encodeJson(mark)))
        .flatMap((part) => part.state.metadata?.operations ?? []),
      // Its handle, else the cut's mark on it (`→ h…`), which a record from before the handle was kept still has.
      (operation) => Option.orElse(Option.fromUndefinedOr(operation.handle), () => Option.fromNullishOr(/^→ (\S+)$/.exec(operation.output ?? "")?.[1])),
    ),
  )

/** Whether a handle letter in session text tells `handle` settled. */
export const lettered = (text: string, handle: string): boolean =>
  Option.exists(decodeContext(text), (session) =>
    session.data.some((item) => Option.exists(decodeLetter(item.metadata), (letter) => letter.handles.some((told) => told.id === handle))),
  )

/**
 * Runs `code` as a kernel cell in session `id` (the cell prints `<mark>=<what it found>`) and waits for the mark;
 * the model then says `<mark>_SAID`. A call the cell's waiting bound cut is followed to its end: its handle's letter,
 * then its value read in a cell of its own. Answers what the mark printed (or the kept call's value), or none past `ms`.
 */
export const cell = (server: Server, id: string, code: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    yield* prompt(server, id, `${kernelCall(code)}\nverify: say ${mark}_SAID`)
    return yield* answerOf(server, id, mark, ms)
  })

/** What `mark`'s cell printed, or, when its waiting bound cut it, the value of the call it kept running; none past `ms`. */
export const answerOf = (server: Server, id: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    const seen = yield* until(context(server, id), (text) => Option.isSome(marked(text, mark)) || Option.isSome(keptOf(text, mark)), ms)
    const direct = marked(seen.value, mark)
    if (Option.isSome(direct)) return direct
    return yield* Option.match(keptOf(seen.value, mark), { onNone: () => Effect.succeedNone, onSome: (handle) => followed(server, id, handle, mark, ms) })
  })

/** The value of the call kept running as `handle` once its letter came, read with `tools.handles.get`: a failure as `ERR <why>`. */
export const followed = (server: Server, id: string, handle: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    const letter = yield* until(context(server, id), (text) => lettered(text, handle), ms)
    if (!letter.held) return Option.none<string>()
    const read = `tools.handles.get(${quote(handle)}).then((h) => h.disposition === "succeeded" ? h.value : "ERR " + JSON.stringify(h.value))`
    const after = `${mark}H`
    yield* prompt(server, id, `${kernelCall(printed(after, read))}\nverify: say ${after}_SAID`)
    return marked((yield* until(context(server, id), (text) => Option.isSome(marked(text, after)), ms)).value, after)
  })

/** A cell body that runs `expression` and prints it, an error as `ERR <message>`, after `<mark>=` (written apart, so the prompt never holds the mark). */
export const printed = (mark: string, expression: string) =>
  `let r; try { r = await (${expression}) } catch (e) { r = "ERR " + (e?.message ?? e) }; console.log(${encodeJson(mark)} + "=" + (typeof r === "string" ? r : JSON.stringify(r)))`
