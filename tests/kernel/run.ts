/**
 * One kernel run in real OpenCode (the fork, embedded through its SDK), on the
 * scripted model, with the kernel plugin loaded from config as the owner would
 * load it. The test starts it in a child process whose HOME and XDG dirs are a
 * scratch dir: `bun tests/kernel/run.ts <spec.json>`. The work dir holds
 * hello.txt and pixel.png. It writes the session's
 * messages and the model's requests to `<base>/result.json`. On the stop
 * task it queues a prompt to the subagent once its turn stalls, and keeps
 * that subagent's inbox after the run. On the report task it waits on past the
 * parent's first turn, until the parent answered its subagent's report.
 *
 * @module
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { testHostOptions } from "../../scripts/test-host.ts"
import { join } from "node:path"
import { Effect, Option, Schedule, Schema } from "effect"
import { ledgerOptions } from "../ledger.ts"
import { externalInput, matchingInput, readScratchFileSync, scratchInput } from "../read-path.ts"
import { CONTINUE_TASK, HELLO, PIXEL_FILE, PIXEL_PNG, QUEUED_PROMPT, REPORT_TASK, SELF, serve, type Seen, STALL_TASK, STOP_TASK, isReport, isWoken } from "./sim.ts"

export interface Spec {
  readonly base: string
  readonly fork: string
  readonly plugin: string
  /** The `orchestrate` binary, named by the test: the run's HOME is a scratch home, where none is installed. */
  readonly ledgerBinary: string
  /** The first prompt: `kernel` runs the sim's two kernel calls. */
  readonly task: string
  readonly denyExecute: boolean
  /** The kernel's codeOnly option; absent keeps its default. */
  readonly codeOnly?: boolean
  /** Loads the orchestrate mod too, its Sabbath clock at this time (ISO 8601). */
  readonly orchestrate?: { readonly plugin: string; readonly now: string }
  /** Loads the memory mod too, its notes in the scratch `memory.db`. */
  readonly memory?: { readonly plugin: string }
  /** The model reads images too; absent, it reads text only. */
  readonly images?: boolean
  /** The kernel's default engine; absent keeps its default (Bun). */
  readonly engine?: string
  /** Loads the wakes too (cmd/wake, its handle registry), its backstop off. */
  readonly wake?: { readonly plugin: string }
}

export interface Result {
  readonly messages: unknown
  readonly seen: ReadonlyArray<Seen>
  /** The stop task's subagent's inbox after the run: what still waits to reach it. */
  readonly inbox: ReadonlyArray<unknown>
  /** The report task's worker's answers the model held until the parent's turn ended. */
  readonly waited: number
  /** The continue task: whether its first turn ended before the continuation's end reached the model. */
  readonly endedFirst?: boolean
}

/** As much of the fork's SDK as the run uses; the fork is found at run time, so it is typed here. */
interface Embedded {
  readonly sessions: {
    readonly create: (input: { location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string; delivery?: "queue" }) => Promise<unknown>
    readonly context: (input: { sessionID: string }) => Promise<unknown>
    readonly list: (input: { parentID: string }) => Promise<{ readonly data: ReadonlyArray<{ readonly id: string }> }>
    readonly inbox: { readonly list: (input: { sessionID: string }) => Promise<ReadonlyArray<unknown>> }
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
  readonly close: () => Promise<void>
}
interface Sdk {
  readonly OpenCode: { readonly create: (options: Record<string, unknown>) => Promise<Embedded> }
}
// These modules resolve in their own projects; decode their exports at the import boundary.
const importNativeModule = (file: string): Promise<object> => import(file)
const sdkFile = (fork: string) => externalInput(join(fork, "packages/sdk/src/index.ts"))
const loadNativeModule = <A>(file: string, contract: Schema.Codec<A>) =>
  Effect.tryPromise(() => importNativeModule(file)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(contract)))
export const loadKernelSdk = <A>(fork: string, contract: Schema.Codec<A>) =>
  loadNativeModule(sdkFile(fork), contract)
export const loadKernelRowFixture = <A>(contract: Schema.Codec<A>) =>
  loadNativeModule(matchingInput("mods/subagents/solid/native-row.fixture.ts"), contract)

if (import.meta.main) {
  const spec = JSON.parse(readScratchFileSync(process.argv[2]!, "utf8")) as Spec
  const base = scratchInput(spec.base)
  const work = join(base, "work")
  const config = join(base, "config")
  mkdirSync(work, { recursive: true })
  mkdirSync(config, { recursive: true })
  const file = join(work, "hello.txt")
  writeFileSync(file, `${HELLO}\n`)
  writeFileSync(join(work, PIXEL_FILE), Buffer.from(PIXEL_PNG, "base64"))

  const sim = serve(file)
  const content = {
    model: "sim/sim-model",
    providers: {
      sim: {
        name: "Sim",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${sim.server.port}/v1`, apiKey: "sim-key" },
        models: {
          "sim-model": {
            name: "Sim",
            capabilities: { tools: true, input: spec.images ? ["text", "image"] : ["text"], output: ["text"] },
            limit: { context: 128_000, output: 16_000 },
          },
        },
      },
    },
    plugins: [
      {
        package: matchingInput("cmd/kernel", spec.plugin),
        options: { denyExecute: spec.denyExecute, timeoutMs: 20_000, ...(spec.codeOnly === undefined ? {} : { codeOnly: spec.codeOnly }), ...Option.match(Option.fromUndefinedOr(spec.engine), { onNone: () => ({}), onSome: (engine) => ({ engine }) }) },
      },
      ...Option.toArray(Option.fromUndefinedOr(spec.wake)).map((wake) => ({ package: matchingInput("cmd/wake", wake.plugin), options: { backstop: "off" } })),
      ...(spec.orchestrate ? [{ package: matchingInput("cmd/orchestrate", spec.orchestrate.plugin), options: { now: spec.orchestrate.now, ...ledgerOptions(base, spec.ledgerBinary) } }] : []),
      ...(spec.memory ? [{ package: matchingInput("cmd/memory", spec.memory.plugin), options: { path: join(base, "memory.db") } }] : []),
    ],
  }

  const { OpenCode } = (await importNativeModule(sdkFile(spec.fork))) as Sdk
  const opencode = await OpenCode.create(testHostOptions({
    events: { persist: true },
    // The bundled model catalog only, as tests/compaction-prefix/run.ts says why.
    models: { fetch: false },
    config: { directory: config, project: false, content: JSON.stringify(content) },
  }))

  try {
    const session = await opencode.sessions.create({ location: { directory: work } })
    // A task names the session itself by `SELF`: a session that is no subagent of its own.
    await opencode.sessions.prompt({ sessionID: session.id, text: spec.task.replace(SELF, session.id) })
    const done = Effect.promise(() => opencode.experimental.session.wait({ sessionID: session.id }))
    // The run ends with the session's turn. The stop task's subagent gets a prompt queued behind its stalled turn,
    // which its stop must drop; after the run, what still waits in its inbox.
    const isLetter = (request: Seen) => request.task.endsWith(CONTINUE_TASK) && isWoken(request.last)
    let endedFirst = false
    const ran = Effect.gen(function* () {
      if (spec.task.endsWith(CONTINUE_TASK)) {
        yield* done
        // The turn ended; the continuation runs on with no cell open, and its end wakes the session into a turn.
        endedFirst = !sim.seen.some(isLetter)
        // The letter of the continuation's end reaches the model: the event that proves the wake.
        yield* sim.heard(isLetter)
        yield* done
        return []
      }
      if (spec.task.endsWith(REPORT_TASK)) {
        yield* done
        // The parent's turn ended; now its subagent answers, and its report wakes the parent into a turn of its own.
        sim.release()
        yield* Effect.sync(() => sim.seen.some((request) => request.task.endsWith(REPORT_TASK) && isReport(request.last))).pipe(
          Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (heard) => heard }),
        )
        yield* done
        return []
      }
      if (!spec.task.endsWith(STOP_TASK)) {
        yield* done
        return []
      }
      // The child asked for its shell, then for the answer that holds: it is mid-turn with its shell running.
      yield* Effect.sync(() => sim.seen.filter((request) => request.task.endsWith(STALL_TASK) && request.tools.length > 0).length >= 2).pipe(
        Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (stalled) => stalled }),
      )
      const children = (yield* Effect.promise(() => opencode.sessions.list({ parentID: session.id }))).data
      yield* Effect.forEach(children, (child) => Effect.promise(() => opencode.sessions.prompt({ sessionID: child.id, text: QUEUED_PROMPT, delivery: "queue" })))
      yield* done
      return (yield* Effect.forEach(children, (child) => Effect.promise(() => opencode.sessions.inbox.list({ sessionID: child.id })))).flat()
    })
    const inbox = await Effect.runPromise(ran)
    const result: Result = { messages: await opencode.sessions.context({ sessionID: session.id }), seen: sim.seen, inbox, waited: sim.waited(), endedFirst }
    writeFileSync(join(base, "result.json"), JSON.stringify(result, null, 2))
  } finally {
    await opencode.close()
    sim.server.stop(true)
  }
  process.exit(0)
}
