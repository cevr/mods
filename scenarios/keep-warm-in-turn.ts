// Keep-warm inside a turn, on a real scratch OpenCode server (OPENCODE_DEV, the stub model): a session whose turn
// waits on ONE tool call that outlasts the ping time gets exactly one ping, the ping carries the turn's own prefix
// (the cache plugin's guard lets it through: the same conversation and request fields, the ping's prompt after it),
// the session's transcript after the call settles is identical to a control run with keep-warm off, and the turn's
// next request is sent once and answered.
//
// The knob: the cache's lifetime, named by a fixture plugin's markers (`cache_control` with a 20s ttl, the way the
// fork writes them for Anthropic), so the ping is due 10s after the turn's request (the lifetime less its margin).
// Every step is proved by its event, never by a timed wait: each wait reads the server (or the stub's log) again on
// each server event or stub request, until it holds. The first answer (the session idle with it), the
// shell call started (its tool part in the transcript), the ping reaching the stub, and only then does the scenario write `release`,
// which ends the call; then the answer after it. The control run carries no markers, so keep-warm keeps no window;
// it releases the call once it started.
//
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/keep-warm-in-turn.ts
// It writes, under SCENARIO_OUT: keep-warm-in-turn.json (the checks, both runs' stub requests and transcripts); it
// fails when a check fails.
import { BunServices } from "@effect/platform-bun"
import { Array as Arr, Console, Duration, Effect, FileSystem, Option, Queue, Schedule, Schema, Stream } from "effect"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
const root = Option.getOrElse(env("PWD"), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const fork = Option.getOrElse(env("OPENCODE_DEV"), () => "")
const TTL = "20s"
const FIRST = "Say hello."
const ASK = "Wait for the release."
const DONE = "The release came."
const COMMAND = "while [ ! -f release ]; do sleep 0.1; done; echo released"
const PING = "This is a keep-alive request"
const fixture = `${out}/keep-warm-fixture`

/** The fixture plugin: every request of the session carries the cache markers, as the fork writes Anthropic's. */
const FIXTURE = `const marked = new Map()
const mark = async (event) => {
  const text = await event.request.clone().text().catch(() => "")
  let body
  try { body = JSON.parse(text) } catch { return }
  const next = JSON.stringify({ ...body, cache_control: { type: "ephemeral", ttl: "${TTL}" } })
  marked.set(event.sessionID, next)
  event.request = new Request(event.request.url, { method: "POST", headers: event.request.headers, body: next })
}
export default { id: "fixture.cache-markers", async setup(ctx) {
  await ctx.session.hook("http.request", mark)
  await ctx.session.hook("http.response", async (event) => {
    const next = marked.get(event.sessionID)
    if (next !== undefined) event.request = new Request(event.request.url, { method: "POST", headers: event.request.headers, body: next })
  })
}}
`

const Json = Schema.Json
type Json = typeof Json.Type
const JsonObject = Schema.Record(Schema.String, Json)
type JsonObject = typeof JsonObject.Type
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Json))
const isObject = Schema.is(JsonObject)
const isText = Schema.is(Schema.String)
const isList = Schema.is(Schema.Array(Json))
const objectOf = (value: Option.Option<Json>): JsonObject => Option.getOrElse(Option.filter(value, isObject), () => ({}))

const usage = (prompt: number, read: number, write: number) =>
  Llm.raw({
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: 4, total_tokens: prompt + 4, prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write } },
  })

type Kind = "title" | "ping" | "first" | "call" | "after"
interface Seen {
  readonly kind: Kind
  /** What the server sent the stub. */
  readonly body: JsonObject
}

const kindOf = (s: string): Kind => {
  if (s.includes("You name conversations")) return "title"
  if (s.includes(PING)) return "ping"
  if (s.includes("call_wait")) return "after"
  if (s.includes(ASK)) return "call"
  return "first"
}

/**
 * A transcript with what differs between any two runs left out: ids, times, usage, costs, snapshots, the shell's pid
 * and run time, and the shell id and seconds in its one-line summary (the call runs longer in the run that waits for
 * the ping).
 */
const VOLATILE = /(^id$|ID$|^time$|^created$|^started$|^ended$|^completed$|^cost$|^tokens$|^snapshot$|^files$|^duration|^pid$|^runtimeMs$)/
const stable = (value: Json): Json => {
  if (isText(value)) return value.replace(/sh_[0-9A-Za-z]+/g, "sh_*").replace(/ · [0-9.]+ s\b/g, " · * s")
  if (isList(value)) return value.map(stable)
  if (isObject(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => !VOLATILE.test(key)).map(([key, inner]) => [key, stable(inner)]))
  return value
}

const plugins = (keepWarm: boolean) => [
  ...Arr.filter([{ package: fixture }], () => keepWarm),
  { package: `${root}/cmd/cache`, options: { dir: `${out}/${Option.getOrElse(Option.liftPredicate("keep-warm", () => keepWarm), () => "control")}`, host: "scenario" } },
]

const run = (keepWarm: boolean) =>
  OpenCodeDriver.use(
    {
      opencode: { dev: fork },
      config: {
        autoupdate: false,
        username: "Demo",
        plugins: plugins(keepWarm),
        providers: {
          simulation: {
            models: {
              "gpt-sim-model": {
                limit: { context: 262_144, output: 16_000 },
                cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
              },
            },
          },
        },
      },
      tuiConfig: { animations: false, tabs: { mode: "off" } },
      tui: { viewport: { cols: 120, rows: 40 } },
      project: { git: true },
    },
    ({ ui, llm, opencode, directory }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const seen: Array<Seen> = []
        // What wakes a wait: each server event, and each request the stub is sent. The driver's client fails on an
        // event of this server it cannot read, so the stream subscribes again (at most a thousand times); each subscription opens with
        // `server.connected`, which wakes the wait to read what changed in between.
        const changes = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          opencode.event.subscribe().pipe(Stream.retry(Schedule.recurs(1_000)), Stream.runForEach((event) => Queue.offer(changes, event.type))),
          { startImmediately: true },
        )
        const told = (kind: Kind) => Stream.fromEffect(Queue.offer(changes, `stub.${kind}`)).pipe(Stream.drain)
        yield* llm.serve((request) => {
          const s = encode(request)
          const kind = kindOf(s)
          seen.push({ kind, body: objectOf(decode(s)) })
          if (kind === "title") return Stream.make(Llm.text("release wait"), Llm.finish())
          if (kind === "ping") return Stream.concat(told(kind), Stream.make(Llm.text("OK"), usage(48_100, 48_000, 20), Llm.finish()))
          if (kind === "first") return Stream.make(Llm.text("Hello."), usage(48_000, 0, 48_000), Llm.finish())
          if (kind === "after") return Stream.make(Llm.text(DONE), usage(48_300, 48_200, 100), Llm.finish())
          return Stream.make(Llm.toolCall({ index: 0, id: "call_wait", name: "shell", input: { command: COMMAND } }), usage(48_200, 48_000, 200), Llm.finish("tool-calls"))
        })
        /** Read `probe` now and again on each change until it holds; a minute only bounds the wait. */
        const until = <E>(what: string, probe: Effect.Effect<boolean, E>) => {
          const loop: Effect.Effect<void, E> = Queue.clear(changes).pipe(
            Effect.andThen(probe),
            Effect.flatMap((held) => Effect.when(Queue.take(changes).pipe(Effect.andThen(Effect.suspend(() => loop))), Effect.succeed(!held))),
            Effect.asVoid,
          )
          return loop.pipe(Effect.timeoutOrElse({ duration: Duration.minutes(1), orElse: () => Effect.fail(`keep-warm-in-turn: ${what} never came`) }))
        }
        const transcript = Effect.gen(function* () {
          const page = yield* opencode.session.list()
          return yield* Effect.forEach(Arr.take(page.data, 1), (session) => opencode.session.context({ sessionID: session.id }))
        })
        /** The session idle, its transcript holding `needle`. */
        const answered = (needle: string) =>
          Effect.all([opencode.session.active(), transcript]).pipe(Effect.map(([active, messages]) => Object.keys(active).length === 0 && encode(messages).includes(needle)))

        yield* ui.submit(FIRST)
        yield* until("the first answer", answered("Hello."))
        yield* ui.submit(ASK)
        yield* until("the call started", transcript.pipe(Effect.map((messages) => encode(messages).includes("call_wait"))))
        if (keepWarm) yield* until("the ping", Effect.sync(() => seen.some((each) => each.kind === "ping")))
        yield* fs.writeFileString(`${directory}/release`, "")
        yield* until("the answer after the call", answered(DONE))
        const messages = yield* transcript
        return { seen, transcript: stable(Option.getOrElse(decode(encode(messages)), () => "")) }
      }),
  )

/** A request's conversation, and every other field but its output limit (a ping asks for the smallest output). */
const prefixOf = (seen: Seen) => {
  const { messages, max_completion_tokens: _limit, max_tokens: _max, ...rest } = objectOf(Option.orElse(Option.fromUndefinedOr(seen.body["body"]), () => Option.some(seen.body)))
  const list: ReadonlyArray<Json> = Option.getOrElse(Option.filter(Option.fromUndefinedOr(messages), isList), () => [])
  return { messages: list, rest }
}
const same = <A>(left: A, right: A) => encode(left) === encode(right)
const ofKind = (seen: ReadonlyArray<Seen>, kind: Kind) => seen.filter((each) => each.kind === kind)

export default Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(fixture, { recursive: true })
  yield* fs.writeFileString(`${fixture}/package.json`, encode({ name: "fixture-cache-markers", type: "module", exports: { "./server": "./server.js" } }))
  yield* fs.writeFileString(`${fixture}/server.js`, FIXTURE)
  const control = yield* run(false)
  const warm = yield* run(true)
  const pings = ofKind(warm.seen, "ping")
  const prefixes = Option.all({ turn: Option.map(Arr.last(ofKind(warm.seen, "call")), prefixOf), ping: Option.map(Arr.head(pings), prefixOf) })
  const checks = {
    "exactly one ping": pings.length === 1,
    "the control run sent no ping": ofKind(control.seen, "ping").length === 0,
    "the ping carries the turn's prefix": Option.match(prefixes, {
      onNone: () => false,
      onSome: ({ turn, ping }) => ping.messages.length === turn.messages.length + 1 && same(ping.messages.slice(0, turn.messages.length), turn.messages) && same(ping.rest, turn.rest),
    }),
    "the transcript is identical to the control run's": same(warm.transcript, control.transcript),
    "the turn's next request was sent once": ofKind(warm.seen, "after").length === 1 && ofKind(control.seen, "after").length === 1,
  }
  yield* fs.writeFileString(`${out}/keep-warm-in-turn.json`, encode({ checks, control, warm }))
  yield* Console.log(encode(checks))
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
  if (failed.length > 0) return yield* Effect.fail(`keep-warm-in-turn: ${failed.join("; ")}`)
}).pipe(Effect.provide(BunServices.layer))
