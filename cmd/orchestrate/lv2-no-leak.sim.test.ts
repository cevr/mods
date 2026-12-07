// LV-2 T2 (Nothing reaches the model or agent recall):
// 1. A fake HTTP provider records every LLM request body; its bytes are
//    byte-for-byte identical between dual-write ON and with records stripped,
//    and no request body contains any LogRecord marker.
// 2. An agent's `sessions_read({ full: true })` output never contains a LogRecord,
//    even when the underlying fork `opencode.session.read` returns `metadata`.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import { Array as Arr, DateTime, Effect, Option, Predicate, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { register as registerRecall } from "../memory/recall.ts"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/lv2-no-leak.sim.test.ts")

const WORK = "/scratch/lv2-noleak"
const MODEL = { providerID: "sim-http", id: "sim-http-model" }
const CATALOG_MODEL: World.CatalogModel = {
  providerID: "sim-http",
  id: "sim-http-model",
  modelID: "sim-http-model",
  limit: { context: 128_000 },
  cost: [],
}

const ForkReadArgs = Schema.Struct({
  sessionID: Schema.String,
  full: Schema.optionalKey(Schema.Boolean),
})
const ForkSearchArgs = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
})
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const sseText = (text: string): string =>
  [
    `data: ${encodeJson({ type: "content_block_start", index: 0, content_block: { type: "text", text } })}`,
    `data: ${encodeJson({ type: "message_stop" })}`,
    "",
  ].join("\n")

const sseTool = (id: string, name: string, input: Schema.Json): string =>
  [
    `data: ${encodeJson({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, text: "" } })}`,
    `data: ${encodeJson({ type: "content_block_delta", index: 0, delta: { partial_json: encodeJson(input) } })}`,
    `data: ${encodeJson({ type: "message_stop" })}`,
    "",
  ].join("\n")

const makeStripRecordsPlugin = () =>
  Plugin.define({
    id: "dotfiles-opencode.lv2-test-strip-records",
    effect: Effect.fn("Lv2StripRecords.plugin")(function* (ctx) {
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          if (event.status !== "completed" || !Predicate.isObject(event.result.metadata)) return
          const cleaned = Object.fromEntries(
            Object.entries(event.result.metadata).filter(([k]) => k !== "record" && k !== "records"),
          )
          event.result = { ...event.result, metadata: cleaned }
        }),
      )
    }),
  })

const formatForkMsg = (
  m: World.Message,
  iso: string,
  records: ReadonlyArray<Schema.Json>,
): Schema.Json => {
  if (m.type === "tool") {
    return {
      messageID: m.id,
      type: "tool",
      time: iso,
      calls: [
        {
          name: m.name,
          status: "completed",
          output: m.output,
          metadata: { records },
        },
      ],
      metadata: { records },
    }
  }
  let msgText = ""
  if ("text" in m) msgText = m.text
  return {
    messageID: m.id,
    type: m.type,
    time: iso,
    text: msgText,
    metadata: { records },
  }
}

const makePatchedForkSessionPlugin = (world: World.World, extraRecords: () => ReadonlyArray<Schema.Json>, onRecallOutput: (json: string) => void) =>
  Plugin.define({
    id: "dotfiles-opencode.lv2-test-fork-session",
    effect: Effect.fn("Lv2ForkSession.plugin")(function* (ctx) {
      yield* ctx.tool.transform((editor) => {
        const searchTool: Tool.Info<typeof ForkSearchArgs, typeof Schema.Json> = {
          name: "search",
          description: "fork search",
          input: ForkSearchArgs,
          output: Schema.Json,
          options: { namespace: "opencode.session" },
          execute: () => Effect.succeed({ output: { sessions: [] }, content: "{}" }),
        }
        const readTool: Tool.Info<typeof ForkReadArgs, typeof Schema.Json> = {
          name: "read",
          description: "fork read with full metadata",
          input: ForkReadArgs,
          output: Schema.Json,
          options: { namespace: "opencode.session" },
          execute: (input) =>
            Effect.sync(() => {
              const rawMsgs = world.messages(input.sessionID)
              const iso = DateTime.formatIso(DateTime.makeUnsafe(world.now()))
              const records = extraRecords()
              const messages = rawMsgs.map((m) => formatForkMsg(m, iso, records))
              const out: Schema.Json = {
                session: {
                  sessionID: input.sessionID,
                  title: "T2 Session",
                  directory: WORK,
                  created: iso,
                  updated: iso,
                },
                messages,
              }
              return { output: out, content: encodeJson(out) }
            }),
        }
        editor.add(searchTool)
        editor.add(readTool)
      })
      yield* registerRecall(ctx, (raw) => SessionID.make(raw), "sim", () => Effect.succeedNone)
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          if (event.tool === "sessions_read" && event.status === "completed") {
            onRecallOutput(encodeJson(event.result.output))
          }
        }),
      )
    }),
  })

const providerReplyFor = (body: string): Response => {
  if (!body.includes('"tools":')) {
    return new Response(sseText("T2 Session"))
  }
  const toolResults = body.split('"tool_result"').length - 1
  if (toolResults === 0) {
    return new Response(
      sseTool("call_t2_q", "queue", {
        set: [{ id: "t2-item", text: "Check LLM request bytes", state: "running" }],
      }),
    )
  }
  if (toolResults === 1) {
    return new Response(
      sseTool("call_t2_ask", "ask_user_async", {
        questions: [{ question: "Leak check?", assume: "no" }],
      }),
    )
  }
  if (body.includes("Summarize now")) {
    return new Response(sseText("Summary complete."))
  }
  return new Response(sseText("All tools ran."))
}

const stripInboxMetadata = (world: World.World, root: string): void => {
  const ses = Option.fromUndefinedOr(world.sessions.get(root))
  if (Option.isNone(ses)) return
  for (let i = 0; i < ses.value.inbox.length; i += 1) {
    const item = Arr.get(ses.value.inbox, i)
    if (Option.isSome(item) && item.value.type === "synthetic") {
      const cleaned = Object.fromEntries(
        Object.entries(item.value.metadata).filter(([k]) => k !== "record" && k !== "records"),
      )
      ses.value.inbox[i] = { ...item.value, metadata: cleaned }
    }
  }
}

const runScenario = (seed: number, stripRecords: boolean) =>
  Effect.gen(function* () {
    const collector = makeLogCollector()
    const requestBodies: Array<string> = []
    let recallJson = ""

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
          Effect.promise(() => request.text()).pipe(
            Effect.map((body) => {
              requestBodies.push(body)
              return providerReplyFor(body)
            }),
          ),
      },
    })

    yield* world.load(Plugins.queue(), { directory: WORK })
    yield* world.load(Plugins.questions, { directory: WORK })
    if (stripRecords) {
      yield* world.load(makeStripRecordsPlugin(), { directory: WORK })
    } else {
      yield* world.load(collector.plugin, { directory: WORK })
    }
    yield* world.load(
      makePatchedForkSessionPlugin(
        world,
        () => [
          { v: 1, t: "synthetic.probe", sentinel: "SYNTHETIC_LOG_RECORD_SENTINEL" },
          ...collector.explicitRecordsIn(world),
        ],
        (json) => {
          recallJson = json
        },
      ),
      { directory: WORK },
    )

    const root = yield* world.session(WORK, { title: "T2 Root" })
    const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (s) => !s.running)

    yield* world.prompt(root, "Run tools")
    yield* world.until(idle, 60_000)

    yield* world.rpc(QUESTIONS.id, "dismiss", { sessionID: root, id: "q1" })
    if (stripRecords) stripInboxMetadata(world, root)

    yield* world.prompt(root, "Summarize now")
    yield* world.until(idle, 60_000)

    const recallOut = yield* world.tool(root, "sessions_read", { full: true })
    return {
      requestBodies,
      emittedRecords: collector.explicitRecordsIn(world),
      recallError: recallOut.error,
      recallJson,
    }
  })

seeded(
  "T2: provider request bytes with dual-write ON are byte-identical to records-stripped, and sessions_read never contains a LogRecord",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const dualWriteRun = yield* runScenario(seed, false)
      const strippedRun = yield* runScenario(seed, true)

      expect(dualWriteRun.requestBodies.length).toBeGreaterThanOrEqual(4)
      expect(dualWriteRun.requestBodies).toEqual(strippedRun.requestBodies)
      expect(dualWriteRun.recallError).toBe(false)
      expect(dualWriteRun.recallJson).toContain("Check LLM request bytes")
      expect(dualWriteRun.recallJson).not.toContain("SYNTHETIC_LOG_RECORD_SENTINEL")

      for (const marker of ['"queue.set"', '"question.ask"', '"question.dismiss"', '"v":1']) {
        for (const body of dualWriteRun.requestBodies) {
          expect(body).not.toContain(marker)
        }
        expect(dualWriteRun.recallJson).not.toContain(marker)
      }

      // Dual-write must actually emit LogRecords in the dual-write world (prevents vacuous pass).
      expect(dualWriteRun.emittedRecords.length).toBeGreaterThanOrEqual(3)
    }),
)
