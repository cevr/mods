// @reads cmd/anthropic-auth cmd/idle-compact cmd/memory cmd/orchestrate cmd/questions mods
// accept: deep (24.6 s alone on a quiet host: 1-minute load 4.8–5.2 on 12 cores; its caches live 10 s and expire twice in real time, in a real OpenCode server)
// A session resumed after its prompt cache expired starts from its derived checkpoint, in real OpenCode (the fork's
// `serve --service`, from source) with the plugins that make and take it, on the fake Anthropic, which reports the
// prompt size each prompt names. One server, five sessions, each with a long transcript, on a 10 s cache:
//
// - `cold`: a subagent past 64k tokens, with one subagent handed back, one still running and a question open, given
//   new input after its cache expired: its next request is the checkpoint, the turns kept beside it and the input, and
//   no summary is asked of the model. The checkpoint names each of those rows once. Past 64k and cold a second time, it
//   starts from a new checkpoint, which still holds the task it was given and names no row twice.
// - `warm`: the same size, resumed inside its cache's lifetime; `small`: at the 64k floor, resumed after it: each sends
//   its transcript, what it sent before unchanged. `root`: a root past 64k, resumed after it, starts from its derived
//   checkpoint too, with the owner's last messages word for word and no subagent task section.
import { describe } from "bun:test"
import { Array as Arr, Clock, Effect, FileSystem, Option, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
import { CACHE_END, CacheEnd } from "../mods/idle-compact/cache-end.ts"
import { linesUnder, rowOf, SECTIONS, storedHeading, UNREAD } from "../mods/log-view/checkpoint-grammar.ts"
import { anthropicAuthPlugin } from "../testbeds/anthropic-auth.ts"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { fakeAccount, startFakeAnthropic, type FakeAnswer, type FakeRequestInfo } from "./fake-anthropic.ts"
import { hangGuard } from "./hang-guard.ts"
import { ledgerOptions } from "./ledger.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { ready } from "./service.ts"

const HOUR = 3_600_000
const TTL_SECONDS = 10
/** A prompt past the size a cold resume folds at, and one at it. */
const LARGE = 120_000
const AT_LIMIT = 64_000
/** The words an early answer of every session holds: in a request only while it carries the transcript. */
const EARLY = "EARLY-ANSWER"
/** An answer of about 100k tokens, so what is early lies outside the turns kept beside a checkpoint. */
const FILLER = "and so the long work went on ".repeat(14_000)
const NEW_INPUT = "round two: go on from your checkpoint"
const QUESTION = "Ship the row on Friday?"
const ENDS = "HELPER-TASK answer once"
const RUNS = "RUNNER-TASK never answer"

/** The host's answer to an rpc call, holding idle compaction's. */
const CacheEndAnswer = Schema.Struct({ output: CacheEnd })

const plugins = `${anthropicAuthPlugin}/..`
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Message {
  readonly id: string
  readonly type: string
  readonly status?: string
  readonly summary?: string
  readonly metadata?: { readonly checkpoint?: string }
}
/** As much of the fork's client as the test uses; the fork is found at run time, so it is typed here. */
interface Client {
  readonly session: {
    readonly create: (input: { title: string; agent: string; parentID?: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
    readonly context: (input: { sessionID: string }) => Promise<ReadonlyArray<Message>>
    readonly list: (input: { parentID: string }) => Promise<{ readonly data: ReadonlyArray<{ readonly id: string; readonly title?: string }> }>
  }
  readonly rpc: { readonly call: (input: { rpcID: string; method: string; location: { directory: string }; input: object }) => Promise<object> }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}

type Body = FakeRequestInfo["body"]
const decodeMessages = Schema.decodeUnknownOption(Schema.Array(Schema.Json))
const messagesOf = (body: Body) => Option.getOrElse(decodeMessages(body["messages"]), (): ReadonlyArray<Schema.Json> => [])
const isTurn = (body: Body) => Array.isArray(body["tools"]) && body["tools"].length > 0
const isSummary = (body: Body) => toJson(messagesOf(body)).includes("summarize the conversation above")
/** What a session's every prompt and its checkpoint hold: whose request it is. */
const mark = (name: string) => `[[${name}]]`

const large = { input: 100, read: 0 }
/** The answer to a request, by the newest message's words. */
const answer = ({ body }: FakeRequestInfo): FakeAnswer => {
  const newest = toJson(messagesOf(body).at(-1))
  if (newest.includes("tool_result")) return { kind: "ok", text: "noted" }
  if (newest.includes("start the helper")) return { kind: "ok", tool: { name: "subagent", input: { agent: "general", description: "helper", prompt: ENDS } } }
  if (newest.includes("start the runner")) return { kind: "ok", tool: { name: "subagent", input: { agent: "general", description: "runner", prompt: RUNS } } }
  if (newest.includes("say it early")) return { kind: "ok", text: EARLY }
  return Option.match(Option.fromUndefinedOr([...newest.matchAll(/work to (\d+)/g)].at(-1)), {
    onNone: () => ({ kind: "ok", text: "done" }),
    onSome: (found) => ({ kind: "ok", text: FILLER, usage: { ...large, write: Number(found[1]) - large.input } }),
  })
}

/** The four sessions' last two requests around their resume, and what the cold one's checkpoint is made of. */
const resumed = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { fork } = yield* ENV
    const now = yield* Clock.currentTimeMillis
    const accounts = { only: fakeAccount() }
    const bodies: Array<Body> = []
    const fake = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startFakeAnthropic({
          accounts,
          script: (request) => {
            bodies.push(request.body)
            return answer(request)
          },
          stalls: ({ body }) => isTurn(body) && toJson(messagesOf(body)[0]).includes(RUNS),
        }),
      ),
      (started) => Effect.promise(() => started.stop()),
    )
    const home = `${root}/home`
    yield* fs.makeDirectory(`${home}/.config/opencode`, { recursive: true })
    yield* fs.makeDirectory(`${root}/work`)
    const work = yield* fs.realPath(scratchInput(`${root}/work`))
    yield* fs.writeFileString(
      `${home}/.config/opencode/opencode.json`,
      toJson({
        model: "anthropic/claude-opus-5-5",
        experimental: { subagent_depth: 5 },
        plugins: [
          anthropicAuthPlugin,
          // A Wednesday afternoon, so no Sabbath rule touches the run.
          { package: `${plugins}/orchestrate`, options: { now: "2026-11-04T15:00:00Z", codex: false, record: `${root}/record.db`, ...ledgerOptions(root) } },
          { package: `${plugins}/memory`, options: { path: `${root}/memory.db`, retention: false } },
          `${plugins}/questions`,
          // No root is above this threshold, so only a cold resume can compact one here.
          { package: `${plugins}/idle-compact`, options: { ttlSeconds: TTL_SECONDS, thresholdRatio: 1_000, thresholdTokens: 1_000_000_000 } },
        ],
      }),
    )
    const launch = forkLaunch(fork, process.execPath)
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      OPENCODE_DB: `${root}/opencode.db`,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      ANTHROPIC_BASE_URL: fake.url,
      ...launch.env,
    }
    const login = {
      id: "cred_only",
      integrationID: "anthropic",
      label: "Anthropic 1",
      active: true,
      value: { type: "oauth", methodID: "claude-max", refresh: accounts.only.refresh, access: accounts.only.access, expires: now + 8 * HOUR },
    }
    const imported = yield* spawner
      .spawn(forkProcessCommand([fork, work, ["auth", "import", "--standalone"], env], { stdin: Stream.make(new TextEncoder().encode(toJson([login]))), stdout: "ignore", stderr: "ignore" }))
      .pipe(Effect.flatMap((child) => child.exitCode), Effect.scoped)
    expect(Number(imported)).toBe(0)

    // The server runs in a process group of its own; the test's scope stops the group.
    yield* spawner.spawn(forkProcessCommand([fork, work, ["serve", "--service", "--port", "0"], env], { stdout: "ignore", stderr: "ignore" }))
    const service = yield* Effect.promise(() => ready(`${home}/.local/state/opencode/service-local.json`, () => "the cold resume test's server"))
    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    const client = module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } })

    const create = (name: string, agent: string, parentID: Option.Option<string>) =>
      Effect.promise(() => client.session.create({ title: name, agent, location: { directory: work }, ...Option.match(parentID, { onNone: () => ({}), onSome: (id) => ({ parentID: id }) }) })).pipe(Effect.map(({ id }) => ({ name, id })))
    const rest = (id: string) => Effect.promise(() => client.experimental.session.wait({ sessionID: id }))
    const say = (session: { readonly name: string; readonly id: string }, text: string) =>
      Effect.promise(() => client.session.prompt({ sessionID: session.id, text: `${mark(session.name)} ${text}` })).pipe(Effect.andThen(rest(session.id)))
    const work_ = (session: { readonly name: string; readonly id: string }, size: number) => Effect.andThen(say(session, "say it early"), say(session, `work to ${size}`))

    /** Returns once the session's cache has expired, as idle compaction, which judges the resume, says it. */
    const cacheExpired = (session: { readonly id: string }) =>
      Effect.promise(() => client.rpc.call({ rpcID: CACHE_END.id, method: "ended", location: { directory: work }, input: { sessionID: session.id } })).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CacheEndAnswer)),
        Effect.tap(({ output }) => Effect.sync(() => expect(output.state).toBe("expired"))),
      )

    const root_ = yield* create("root", "orchestrator", Option.none())
    // The subagents hand back to a root of their own, so nothing wakes `root` but the test.
    const parent = yield* create("parent", "orchestrator", Option.none())
    const child = (name: string) => create(name, "general", Option.some(parent.id))
    const [cold, warm, small] = [yield* child("cold"), yield* child("warm"), yield* child("small")]
    const childOf = (among: ReadonlyArray<{ readonly id: string; readonly title?: string }>, title: string) =>
      Option.getOrElse(Option.map(Arr.findFirst(among, (each) => (each.title ?? "").includes(title)), (each) => each.id), () => `no ${title}`)
    yield* say(cold, "start the helper")
    // The helper's report must be in before the next prompt: the host delivers in order of arrival, and a report
    // that lands after the prompt is the turn's newest message, so the runner would never be started.
    const first = yield* Effect.promise(() => client.session.list({ parentID: cold.id }))
    yield* rest(childOf(first.data, "helper"))
    yield* rest(cold.id)
    yield* say(cold, "start the runner")
    // A plugin asks the owner for it: the one way a subagent's own sheet holds a question to him while it rests.
    yield* Effect.promise(() => client.rpc.call({ rpcID: "dotfiles-opencode.questions", method: "askFor", location: { directory: work }, input: { sessionID: cold.id, plugin: "cold-resume-law", key: "ship", question: QUESTION, assume: "no" } }))
    const children = yield* Effect.promise(() => client.session.list({ parentID: cold.id }))
    yield* rest(childOf(children.data, "helper"))
    yield* rest(cold.id)
    yield* Effect.forEach([[cold, LARGE], [small, AT_LIMIT], [root_, LARGE]] as const, ([session, size]) => work_(session, size), { discard: true })
    yield* Effect.forEach([cold, small, root_], cacheExpired, { discard: true })
    yield* work_(warm, LARGE)

    const before = bodies.length
    yield* Effect.forEach([warm, cold, small, root_], (session) => say(session, NEW_INPUT), { discard: true })
    const after = bodies.slice(before)
    /** The session's requests of a turn, among some. */
    const turns = (among: ReadonlyArray<Body>, name: string) => among.filter((body) => isTurn(body) && !isSummary(body) && toJson(messagesOf(body)).includes(mark(name)))
    const around = (name: string) => ({
      last: messagesOf(Option.getOrElse(Arr.last(turns(bodies.slice(0, before), name)), () => ({}))),
      next: messagesOf(Option.getOrElse(Arr.head(turns(after, name)), () => ({}))),
    })
    const checkpoint = Effect.map(Effect.promise(() => client.session.context({ sessionID: cold.id })), (messages) => Arr.findFirst(messages, (message) => message.type === "compaction"))
    const compaction = yield* checkpoint
    // It works on past the size again, and is resumed after that cache expired too: a checkpoint made on a checkpoint.
    yield* say(cold, `work to ${LARGE}`)
    yield* cacheExpired(cold)
    const beforeSecond = bodies.length
    yield* say(cold, "round three")
    const second = { next: messagesOf(Option.getOrElse(Arr.head(turns(bodies.slice(beforeSecond), "cold")), () => ({}))), compaction: yield* checkpoint }
    return {
      summaries: bodies.filter(isSummary).length,
      sessions: { cold: around("cold"), warm: around("warm"), small: around("small"), root: around("root") },
      compaction,
      second,
      rootCompaction: yield* Effect.map(Effect.promise(() => client.session.context({ sessionID: root_.id })), (messages) => Arr.findFirst(messages, (message) => message.type === "compaction")),
      compactions: yield* Effect.forEach([warm, small, root_], ({ id }) =>
        Effect.map(Effect.promise(() => client.session.context({ sessionID: id })), (messages) => messages.filter((message) => message.type === "compaction").length),
      ),
      helper: childOf(children.data, "helper"),
      runner: childOf(children.data, "runner"),
    }
  })

/** A message as a request carries it, its cache breakpoints left out: they move with the newest turn. */
const words = (message: Schema.Json) => toJson(message).replaceAll(/,?"cache_control":\{[^}]*\}/g, "")

describe.skipIf(!forkRuns)("a subagent resumed after its cache expired (real OpenCode, fake Anthropic)", () => {
  const kept = keptScratch(forkRuns, "cold-resume-")

  it.scopedLive.layer(Platform)(
    "past 64k tokens a subagent or a root starts from its derived checkpoint, with no model asked; warm or at 64k it sends its transcript",
    () =>
      Effect.gen(function* () {
        const run = yield* resumed(kept.dir("run-"))
        const { cold, warm, small, root } = run.sessions
        // The transcripts, unchanged: every message of the request before, then more.
        for (const session of [warm, small]) {
          expect(session.last.length).toBeGreaterThan(2)
          expect(session.next.slice(0, session.last.length).map(words)).toEqual(session.last.map(words))
          expect(toJson(session.next)).toContain(EARLY)
          expect(toJson(session.next.at(-1))).toContain(NEW_INPUT)
        }
        expect(run.compactions).toEqual([0, 0, 1])
        // The root: the same fold, no model asked, the owner's last messages word for word and no subagent task section.
        const summaryOf = (compaction: Option.Option<Message>) => Option.getOrElse(Option.flatMap(compaction, (message) => Option.fromUndefinedOr(message.summary)), () => "")
        expect(toJson(root.last)).toContain(EARLY)
        const rootSent = toJson(root.next)
        expect(rootSent).not.toContain(EARLY)
        expect(rootSent).toContain(NEW_INPUT)
        expect(rootSent).toContain("[[root]] say it early")
        expect(rootSent).toContain("[[root]] work to 120000")
        expect(Option.map(run.rootCompaction, (message) => [message.status, message.metadata?.checkpoint])).toEqual(Option.some(["completed", "derived"]))
        expect(linesUnder(summaryOf(run.rootCompaction), storedHeading("The task this session was given"))).toEqual([])
        // The cold one: the checkpoint and the input, not the transcript, and no model asked for a summary.
        expect(run.summaries).toBe(0)
        expect(toJson(cold.last)).toContain(EARLY)
        const sent = toJson(cold.next)
        expect(sent).not.toContain(EARLY)
        expect(sent).toContain(NEW_INPUT)
        const summary = summaryOf(run.compaction)
        expect(sent).toContain(toJson(summary).slice(1, -1).slice(0, 2_000))
        expect(Option.map(run.compaction, (message) => [message.status, message.metadata?.checkpoint])).toEqual(Option.some(["completed", "derived"]))
        // Every row once: the handed-back child, the running one, the open question.
        const rows = (heading: string, among = summary) => linesUnder(among, heading).filter((line) => line.startsWith("- ")).map(rowOf)
        expect({ handed: rows(SECTIONS.handed), running: rows(SECTIONS.running), questions: rows(SECTIONS.questions) }).toEqual({
          handed: [`subagent:${run.helper}`],
          running: [`subagent:${run.runner}`],
          questions: ["question:q1"],
        })
        expect(linesUnder(summary, SECTIONS.questions).join("\n")).toContain(QUESTION)
        expect(linesUnder(summary, SECTIONS.turns).join("\n")).toContain("start the helper")
        expect([SECTIONS.questions, SECTIONS.queue, SECTIONS.units, SECTIONS.running, SECTIONS.handed, SECTIONS.jobs, SECTIONS.turns].flatMap((heading) => linesUnder(summary, heading).filter((line) => line.startsWith(UNREAD)))).toEqual([])
        // The second time: a new checkpoint, the task from before the first one in it, what still stands named once.
        const again = summaryOf(run.second.compaction)
        expect(Option.map(run.second.compaction, ({ id }) => id)).not.toEqual(Option.map(run.compaction, ({ id }) => id))
        expect(toJson(run.second.next)).not.toContain(FILLER)
        expect(toJson(run.second.next)).toContain("round three")
        expect(linesUnder(again, storedHeading("The task this session was given")).join("\n")).toContain("start the helper")
        expect({ running: rows(SECTIONS.running, again), questions: rows(SECTIONS.questions, again) }).toEqual({ running: [`subagent:${run.runner}`], questions: ["question:q1"] })
        yield* Effect.logInfo(`cold resume: ${toJson(warm.next).length} characters sent on the transcript, ${sent.length} from the checkpoint`)
      }),
    hangGuard("fork-turn"),
  )
})
