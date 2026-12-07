// LV-2b T7 (mods/log-view/SPEC.md, section LV-2b): the widened records add 0 bytes to the model's request.
//
// The seam is LV-2's no-leak law (lv2-no-leak.sim.test.ts): a fake HTTP provider records every request body the
// model is sent. One run writes its records (the queue set with every field an item has, a question with a header
// and options, the owner's answer); the other strips them from every tool result and every synthetic message. The
// request bodies of the two must be the same bytes, and the law must be held over WIDENED records: the fold of the
// records the first run wrote equals the stores' own reads, every field (the narrow records of LV-2 pass the bytes
// and fail this).
import { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { QUEUE } from "@dotfiles/opencode-queue/queue"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { entryOf, fieldsOf, jsonOf, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/lv2b-size.sim.test.ts")

const WORK = "/scratch/lv2b-size"
const MODEL = { providerID: "sim-http", id: "sim-http-model" }
const CATALOG_MODEL: World.CatalogModel = { providerID: "sim-http", id: "sim-http-model", modelID: "sim-http-model", limit: { context: 128_000 }, cost: [] }

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const sseText = (text: string): string =>
  [`data: ${encodeJson({ type: "content_block_start", index: 0, content_block: { type: "text", text } })}`, `data: ${encodeJson({ type: "message_stop" })}`, ""].join("\n")

const sseTool = (id: string, name: string, input: Schema.Json): string =>
  [
    `data: ${encodeJson({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, text: "" } })}`,
    `data: ${encodeJson({ type: "content_block_delta", index: 0, delta: { partial_json: encodeJson(input) } })}`,
    `data: ${encodeJson({ type: "message_stop" })}`,
    "",
  ].join("\n")

/** Every field an item can hold, and a question with a header and options: what the widened records must carry. */
const ITEMS: Schema.Json = [
  { id: "size-1", text: "Check the request bytes", state: "running", detail: "pane 3", unit: "lv-2b", level: "amber", on: { accepted: "land", changes: "fix round 2" } },
  { id: "size-2", text: "Wait for the owner", state: "needs-you", ask: "q1", choices: [{ label: "Yes", description: "Ship it" }, { label: "No" }] },
  { id: "size-3", text: "Theirs", state: "waiting", owner: "other", who: "wC:p6", session: "ses_child", after: ["size-1"] },
  { id: "size-4", text: "Nightly", state: "scheduled", at: "2099-01-01T00:00:00.000Z" },
]
const QUESTION: Schema.Json = { question: "  Which port should the dev server use?  ", header: "Port", options: [{ label: "8080", description: "The default" }, { label: "3000" }], assume: "8080\nuntil told otherwise" }

const providerReplyFor = (body: string): Response => {
  if (!body.includes('"tools":')) return new Response(sseText("LV-2b size"))
  const toolResults = body.split('"tool_result"').length - 1
  if (toolResults === 0) return new Response(sseTool("call_size_ask", "ask_user_async", { questions: [QUESTION] }))
  if (toolResults === 1) return new Response(sseTool("call_size_queue", "queue", { set: ITEMS }))
  if (body.includes("Summarize now")) return new Response(sseText("Summary complete."))
  return new Response(sseText("All tools ran."))
}

const unrecorded = <A>(metadata: Readonly<Record<string, A>>): Record<string, A> => Object.fromEntries(Object.entries(metadata).flatMap((entry) => Arr.filter([entry], ([key]) => key !== "record" && key !== "records")))

/** The run without its records: every tool result loses them before the host keeps it. */
const stripRecords = Plugin.define({
  id: "dotfiles-opencode.lv2b-test-strip-records",
  effect: Effect.fn("Lv2bStripRecords.plugin")(function* (ctx) {
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        if (event.status !== "completed" || !Predicate.isObject(event.result.metadata)) return
        event.result = { ...event.result, metadata: unrecorded(event.result.metadata) }
      }),
    )
  }),
})

/** And every synthetic message `root` holds, delivered or waiting, loses them. */
const stripSynthetic = (world: World.World, root: string): void => {
  for (const session of Option.toArray(Option.fromUndefinedOr(world.sessions.get(root)))) {
    for (const held of [session.inbox, session.messages]) {
      held.forEach((item, at) => {
        if (item.type !== "synthetic") return
        held[at] = { ...item, metadata: unrecorded(item.metadata) }
      })
    }
  }
}

const scenario = (seed: number, stripped: boolean) =>
  Effect.gen(function* () {
    const collector = makeLogCollector()
    const requestBodies: Array<string> = []
    const world = World.make({
      seed,
      model: MODEL,
      models: [CATALOG_MODEL],
      latency: [1, 5],
      script: () => World.say("unused"),
      provider: {
        id: "sim-http",
        baseURL: "http://127.0.0.1:9",
        handle: (request) =>
          Effect.map(
            Effect.promise(() => request.text()),
            (body) => {
              requestBodies.push(body)
              return providerReplyFor(body)
            },
          ),
      },
    })
    yield* world.load(Plugins.queue(), { directory: WORK })
    yield* world.load(Plugins.questions, { directory: WORK })
    yield* world.load(Option.getOrElse(Option.liftPredicate(stripRecords, () => stripped), () => collector.plugin), { directory: WORK })
    const root = yield* world.session(WORK, { title: "LV-2b size" })
    const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (session) => !session.running)

    yield* world.prompt(root, "Run tools")
    yield* world.until(idle, 60_000)
    yield* world.rpc(QUESTIONS.id, "answer", { sessionID: root, answers: [{ id: "q1", answer: "3000" }], via: "page" })
    yield* world.until(idle, 60_000)
    if (stripped) stripSynthetic(world, root)
    yield* world.prompt(root, "Summarize now")
    yield* world.until(idle, 60_000)

    const sheets = Option.flatMap(Option.fromUndefinedOr(world.storage.get(QUESTIONS.id)), (stored) => Option.fromUndefinedOr(stored.get(`session:${root}`)))
    return {
      root,
      requestBodies,
      records: collector.explicitRecordsIn(world),
      queue: jsonOf(yield* world.rpc(QUEUE.id, "get", { sessionID: root })),
      sheet: Option.getOrElse(sheets, (): Schema.Json => ({})),
    }
  })

const bytesIn = (bodies: ReadonlyArray<string>): number => bodies.reduce((sum, body) => sum + new TextEncoder().encode(body).length, 0)

seeded("T7: the model's request is the same bytes with the records written as with them stripped, and the records written are the widened ones", ({ seed, expect }) =>
  Effect.gen(function* () {
    const written = yield* scenario(seed, false)
    const stripped = yield* scenario(seed, true)

    // The size law: the records add 0 bytes to what the model is sent.
    expect(written.requestBodies.length).toBeGreaterThanOrEqual(4)
    expect(bytesIn(written.requestBodies) - bytesIn(stripped.requestBodies)).toBe(0)
    expect(written.requestBodies).toEqual(stripped.requestBodies)
    expect(written.records.length).toBeGreaterThanOrEqual(3)

    // Held over the widened records: what the run wrote folds to the stores' own reads, every field.
    const folded = storesObserved(written.records)
    expect(fieldsOf(entryOf(folded.queues, written.root, {}), ["revision", "items"])).toEqual(fieldsOf(written.queue, ["revision", "items"]))
    expect(fieldsOf(entryOf(folded.questions, written.root, {}), ["next", "rows", "kept"])).toEqual(fieldsOf(written.sheet, ["next", "rows", "kept"]))
  }),
)
