// What the kept scenarios do on the scratch server: open a session on the scripted model, type a prompt (the model
// does what its `verify:` lines say, sim/verify-model.ts), read the session back, run a kernel cell and wait for its
// printed mark.
import { Effect, Option, Schedule, Schema } from "effect"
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

/**
 * Runs `code` as a kernel cell in session `id` (the cell prints `<mark>=<what it found>`) and waits for the mark;
 * the model then says `<mark>_SAID`. Answers what the mark printed, or none past `ms`.
 */
export const cell = (server: Server, id: string, code: string, mark: string, ms = 60_000) =>
  Effect.gen(function* () {
    yield* prompt(server, id, `${kernelCall(code)}\nverify: say ${mark}_SAID`)
    const seen = yield* until(context(server, id), (text) => Option.isSome(marked(text, mark)), ms)
    return marked(seen.value, mark)
  })

/** A cell body that runs `expression` and prints it, an error as `ERR <message>`, after `<mark>=` (written apart, so the prompt never holds the mark). */
export const printed = (mark: string, expression: string) =>
  `let r; try { r = await (${expression}) } catch (e) { r = "ERR " + (e?.message ?? e) }; console.log(${encodeJson(mark)} + "=" + (typeof r === "string" ? r : JSON.stringify(r)))`
