// @reads cmd/* cmd/held
// The tools of a real OpenCode's requests (the fork's `serve --service`, from source) at the flags every run from fork
// source takes (scripts/release-flags.ts), against a fake Anthropic whose model takes a changed tool in the conversation.
// A tool's text changes between two prompts of a session. As the owner's build does, the second request offers the new
// text in its tool list and says nothing of tools between its messages. Where the fork has the `tool_updates` flag and a
// run names it on, the list stays the first one and the change goes between the messages, which is what the run would do
// if the flags left it out; with the held prompt's plugin (cmd/held) the session's tool texts stay as they were, so there
// is no change to send, and the plugin's own notice tells it.
import { describe } from "bun:test"
import { Effect, FileSystem, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
import { releaseFlags } from "../scripts/release-flags.ts"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { fakeAccount, type FakeRequestInfo, startFakeAnthropic } from "./fake-anthropic.ts"
import { hangGuard } from "./hang-guard.ts"
import { externalInput, matchingInput, scratchInput } from "./read-path.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { ready } from "./service.ts"

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

type Body = FakeRequestInfo["body"]

interface Client {
  readonly session: {
    readonly create: (input: { title: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}
interface FlagModule {
  readonly registry: Readonly<Record<string, string>>
}

/** A plugin with one tool a model is offered itself, whose text is what the file `words` holds when a server starts. */
const textPlugin = (words: string) => `import { readFileSync } from "node:fs"
import { Effect } from "effect"
export default {
  id: "dotfiles-opencode.test-tool-text",
  effect: (ctx) =>
    ctx.tool.transform((editor) =>
      editor.add({
        name: "note_save",
        description: "Saves a note, as " + readFileSync(${toJson(words)}, "utf8") + " says.",
        input: { type: "object", properties: {} },
        options: { codemode: false },
        execute: () => Effect.succeed({ content: "saved" }),
      })),
}
`

const FIRST = "text-one"
const SECOND = "text-two"

/** What two prompts of one session sent, its tool's text changed and the server started again between them. */
const twoRequests = (root: string, flags: string, plugins: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { fork } = yield* ENV
    const { registry } = yield* Effect.promise((): Promise<FlagModule> => import(externalInput(`${fork}/packages/schema/src/config/flag.ts`)))
    const known = Option.fromUndefinedOr(registry.tool_updates)
    const account = fakeAccount()
    const bodies: Array<Body> = []
    const fake = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startFakeAnthropic({
          accounts: { only: account },
          script: ({ body }) => {
            if (Array.isArray(body.tools) && body.tools.length > 0) bodies.push(body)
            return { kind: "ok", text: "Noted." }
          },
        })),
      (started) => Effect.promise(() => started.stop()),
    )
    const home = `${root}/home`
    const config = `${home}/.config/opencode`
    const tool = `${root}/tool`
    yield* Effect.forEach([config, tool, `${root}/work`], (dir) => fs.makeDirectory(dir, { recursive: true }))
    const work = yield* fs.realPath(scratchInput(`${root}/work`))
    yield* fs.writeFileString(`${tool}/package.json`, toJson({ name: "tool-text", version: "0.0.0", type: "module", exports: { "./server": "./server.ts" } }))
    yield* fs.writeFileString(`${tool}/server.ts`, textPlugin(`${root}/words`))
    yield* fs.writeFileString(
      `${config}/opencode.json`,
      toJson({
        model: "sim/claude-sim",
        providers: {
          sim: {
            name: "Sim",
            package: "@opencode/ai/providers/anthropic",
            settings: { baseURL: `${fake.url}/v1`, authToken: account.access },
            models: {
              "claude-sim": {
                name: "Sim",
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                limit: { context: 128_000, output: 16_000 },
                compatibility: Option.match(known, {
                  onNone: () => ({ supportsSystemUpdates: true }),
                  onSome: () => ({ supportsSystemUpdates: true, supportsToolUpdates: ["add", "remove", "replace"] }),
                }),
              },
            },
          },
        },
        plugins: [tool, ...plugins],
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
      ...launch.env,
      OPENCODE_FLAGS: flags,
    }
    const serviceFile = `${home}/.local/state/opencode/service-local.json`
    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    /** One server on `words`, stopped after `use`. */
    const booted = <A>(words: string, use: (client: Client) => Effect.Effect<A>) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(`${root}/words`, words)
        yield* spawner.spawn(forkProcessCommand([fork, work, ["serve", "--service", "--port", "0"], env], { stdout: "ignore", stderr: "ignore" }))
        const service = yield* Effect.promise(() => ready(serviceFile, () => "the release tools test's server"))
        return yield* use(module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } }))
      }).pipe(Effect.scoped, Effect.tap(() => Effect.ignore(fs.remove(serviceFile))))
    const turn = (client: Client, sessionID: string, text: string) =>
      Effect.promise(() => client.session.prompt({ sessionID, text })).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID }))))
    const sessionID = yield* booted(FIRST, (client) =>
      Effect.promise(() => client.session.create({ title: "tools", location: { directory: work } })).pipe(Effect.map(({ id }) => id), Effect.tap((id) => turn(client, id, "say hello"))),
    )
    yield* booted(SECOND, (client) => turn(client, sessionID, "say hello again"))
    return { known, seen: bodies.map((body) => toolsOf(body)) }
  })

/** Which text of the tool a request's list and its messages carry, and whether a tool change sits between them. */
const toolsOf = (body: Body) => {
  const [list, messages] = [toJson(body.tools), toJson(body.messages)]
  const texts = (json: string) => [FIRST, SECOND].filter((text) => json.includes(`as ${text} says`))
  return { list: texts(list), told: texts(messages), change: messages.includes("tool_addition") }
}

const BEFORE = { list: [FIRST], told: [], change: false }

describe.skipIf(!forkRuns)("the tools of a session's requests when a tool's text changes (real OpenCode, fake Anthropic)", () => {
  const kept = keptScratch(forkRuns, "release-tools-")

  it.scopedLive.layer(Platform)(
    "at the flags a run takes, the list itself carries the new text, as the owner's build sends it",
    () =>
      Effect.gen(function* () {
        const { seen } = yield* twoRequests(kept.dir("release-"), releaseFlags(""), [])
        expect(seen).toEqual([BEFORE, { list: [SECOND], told: [], change: false }])
      }),
    hangGuard("fork-turn"),
  )

  it.scopedLive.layer(Platform)(
    "a run that names tool_updates sends the change between the messages, where the fork has the flag",
    () =>
      Effect.gen(function* () {
        const { known, seen } = yield* twoRequests(kept.dir("named-"), releaseFlags("tool_updates"), [])
        expect(seen).toEqual([BEFORE, Option.match(known, { onNone: () => ({ list: [SECOND], told: [], change: false }), onSome: () => ({ list: [FIRST], told: [SECOND], change: true }) })])
      }),
    hangGuard("fork-turn"),
  )

  it.scopedLive.layer(Platform)(
    "with the held prompt's plugin and tool_updates named, the texts stay and the plugin's notice tells the change",
    () =>
      Effect.gen(function* () {
        const { seen } = yield* twoRequests(kept.dir("held-"), releaseFlags("tool_updates"), [matchingInput("cmd/*", "cmd/held")])
        expect(seen).toEqual([BEFORE, { list: [FIRST], told: [FIRST, SECOND], change: false }])
      }),
    hangGuard("fork-turn"),
  )
})
