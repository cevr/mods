// The host laws run in a world, as tests/host-laws/real.ts runs them in real
// OpenCode: one world per seed with the law probe (server.ts) loaded for the
// law folder, a law model that answers as real OpenCode's scripted model does,
// and the probe's asks of the host's client done by the world's own driver.
// sim/host-laws.test.ts runs every law but the kernel's this way, and
// sim/host-laws-kernel.test.ts the kernel's (host-laws.ts `KERNEL_LAWS`), so
// each file's seeds stay within a simulated file's CPU budget.
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import { ClientAsk, type Law } from "./host-laws.ts"
import * as Provider from "./provider.ts"
import { plain } from "./runtime.ts"
import { answer, BROKEN, callFor, callOf, CLIENT, DONE, KEPT, LAW_FOLDER, LAW_KEY, LAW_LOGIN, LAW_SOCKET, LAW_SOL, PROBE_OPTIONS, REASONED } from "./law-names.ts"
import { probeFor } from "./server.ts"
import * as World from "./world.ts"

/** The fields of a messages body that hold its texts. */
const TEXTS = new Set(["text", "content", "messages"])

/** A request's texts, in order, from the body the host sent. */
const textsOf = (value: Schema.Json): ReadonlyArray<string> => {
  if (Predicate.isString(value)) return [value]
  if (Predicate.isNumber(value) || Predicate.isBoolean(value) || Predicate.isNull(value)) return []
  if (Array.isArray(value)) return value.flatMap(textsOf)
  return Object.entries(value).flatMap(([key, inner]) => Arr.filter([inner], () => TEXTS.has(key)).flatMap(textsOf))
}

/** A messages body's messages, as the host sends them: each one's content blocks. */
const Messages = Schema.Array(Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String })) }))

/** How many tool results a messages body carries: the `tool_result` blocks of its messages. */
const toolResults = (messages: Schema.Json): number =>
  Option.match(Schema.decodeUnknownOption(Messages)(messages), {
    onNone: () => 0,
    onSome: (all) => all.flatMap((message) => message.content).filter((block) => block.type === "tool_result").length,
  })

/** The last text of a request's last message: a law's `law-call:` prompt, or what a tool answered. */
const lastText = (messages: Schema.Json) => {
  if (!Array.isArray(messages)) return Option.none<string>()
  return Option.flatMap(Arr.last(messages), (message) => Arr.last(textsOf(message)))
}

/** A law call's input, as law-names.ts `callOf` gives its text: a JSON object. */
const CallInput = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/**
 * The law model over HTTP, as real OpenCode's scripted model answers (tests/host-laws/real.ts): a turn offers tools,
 * a compaction asks for the summary, a title is the rest; each answered as law-names.ts `answer` says.
 */
const lawModel = ({ body }: Provider.RequestInfo): Provider.Answer => {
  const messages = body["messages"] ?? []
  // The system prompt comes first, as real OpenCode's scripted model reads its system message first.
  const text = [...textsOf(body["system"] ?? []), ...textsOf(messages)].join("\n")
  const tools = body["tools"]
  const asked = Option.flatMap(lastText(messages), (said) =>
    Option.flatMap(Arr.head(callOf(said)), (call) => Option.map(Schema.decodeUnknownOption(CallInput)(call.input), (input) => ({ name: call.name, input }))),
  )
  if (Array.isArray(tools) && tools.length > 0 && Option.isSome(asked)) return { kind: "ok", tool: { name: asked.value.name, input: plain(asked.value.input) } }
  if (Array.isArray(tools) && tools.length > 0) {
    const call = callFor("primary", text, toolResults(messages))
    if (call !== void 0) return { kind: "ok", tool: { name: call.name, input: call.input } }
    const thinking = Arr.filter(["law: thinking"], () => Option.exists(lastText(messages), (said) => said.includes(REASONED)))[0]
    return { kind: "ok", text: answer("primary", text), ...Option.match(Option.fromUndefinedOr(thinking), { onNone: () => ({}), onSome: (said) => ({ thinking: said }) }) }
  }
  if (text.includes("summarize the conversation above")) return { kind: "ok", text: answer("compaction", text) }
  return { kind: "ok", text: answer("title", text) }
}

/**
 * The probe's outcome lines for `laws` on `seed`, from one world run per seed: the probe runs every one of them in
 * that one run, and a seed's run is the same every time, so each law's test reads the seed's run rather than playing
 * it again.
 */
export const lawsOn = (laws: ReadonlyArray<Law>, seed: number) => {
  const runs = played.get(laws) ?? new Map<number, ReadonlyArray<string>>()
  played.set(laws, runs)
  return Option.match(Option.fromNullishOr(runs.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => playLaws(laws, seed).pipe(Effect.tap((lines) => Effect.sync(() => runs.set(seed, lines)))),
  })
}
const played = new WeakMap<ReadonlyArray<Law>, Map<number, ReadonlyArray<string>>>()

/** One world on `seed` with the probe for `laws` loaded for the law folder, run until it has run them all: its log. */
const playLaws = (laws: ReadonlyArray<Law>, seed: number) =>
  Effect.gen(function* () {
    // The model goes over HTTP, as on real OpenCode, so the HTTP and retry laws have a wire to hook; the integration law a login.
    const world = World.make({
      seed,
      automations: true,
      script: (request) => World.say(answer(request.kind, `${request.system}\n${request.text}`)),
      model: { providerID: "sim", id: "sim-model" },
      // As real OpenCode's law config: the sim model, a sol of a family with a release date, and the socket law's model,
      // which streams over a WebSocket as real OpenCode's OpenAI Responses provider does.
      models: [
        World.SIM_MODEL,
        { ...World.SIM_MODEL, id: LAW_SOL.id, modelID: LAW_SOL.id, family: LAW_SOL.family, time: { released: Date.parse(LAW_SOL.releaseDate) } },
        { ...LAW_SOCKET, modelID: LAW_SOCKET.id, limit: { context: 128_000 }, cost: [], settings: { transport: "websocket" } },
      ],
      anthropic: { accounts: {}, anonymous: true, script: lawModel },
      integrations: { anthropic: [{ ...LAW_LOGIN, expires: World.START + 8 * 3_600_000 }] },
    })
    yield* world.load(probeFor(laws), { directory: `/scratch/${LAW_FOLDER}`, options: PROBE_OPTIONS })
    // What the probe asks of the host's client, the world's driver does, as the real run's SDK does.
    const asks = () => world.logs().flatMap((line) => Arr.filter([line.message.slice(CLIENT.length)], () => line.message.startsWith(CLIENT)))
    const done = () => world.logs().some((line) => line.message === DONE)
    for (let handled = 0; !done(); ) {
      yield* world.until(() => done() || asks().length > handled, 20 * 60_000, 500)
      for (const json of asks().slice(handled)) {
        handled += 1
        yield* act(world, yield* decodeAsk(json))
      }
    }
    return world.logs().flatMap(lawLine)
  })

const decodeAsk = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientAsk))

/** Does a law's ask of the client with the world's own driver. */
const act = (world: World.World, ask: ClientAsk) => {
  if (ask.action === "archive") return world.archive(ask.sessionID)
  if (ask.action === "unarchive") return world.unarchive(ask.sessionID)
  if (ask.action === "cancel") return world.cancel(ask.sessionID, ask.inboxID)
  if (ask.action === "deliver") return world.deliver(ask.sessionID, ask.inboxID, ask.delivery)
  if (ask.action === "revert") return world.revert(ask.sessionID, ask.messageID)
  if (ask.action === "forget") return world.forgetShell(ask.shellID)
  if (ask.action === "credential") return world.connect(LAW_KEY.integrationID, { id: LAW_KEY.id, label: LAW_KEY.label, method: "key", access: LAW_KEY.key, refresh: "", expires: 0 })
  return world.form
    .create(ask.sessionID, { title: "law", fields: [{ key: ask.key }] })
    .pipe(Effect.flatMap((formID) => world.form.reply(formID, { [ask.key]: ask.value })))
}

/** A law's outcome line, alone; nothing for another. */
export const lawLine = (line: { readonly message: string }) => {
  if (line.message.startsWith(KEPT) || line.message.startsWith(BROKEN)) return [line.message]
  return []
}
