// Real OpenCode (the fork's `serve --service`, from source) on the scripted model, with the server plugins that write a
// request's front as an install loads them (mods/update/trees.ts SERVER_PLUGINS: the kernel, Prime and the held
// prompt, in that order) and a scratch plugin whose agent prompt and direct tool are the texts an install changes.
// Each boot is a new server on the same store, over the plugin sources of the next install. A live session's next
// request keeps the bytes of its last one, is told of the change once behind them, and takes the new texts when it
// compacts; a new session takes them at once, and so does one that switches its model or agent, and every session when
// the change is marked breaking.
import { describe } from "bun:test"
import { Array as Arr, Effect, Exit, FileSystem, Option, Scope, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
import { poolPlugin } from "../testbeds/anthropic-auth.ts"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { SERVER_PLUGINS } from "../mods/update/trees.ts"
import { serve, type ChatMessage, type Seen } from "./compaction-prefix/sim.ts"
import { hangGuard } from "./hang-guard.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { ready } from "./service.ts"

/** This checkout, from the pool plugin's directory in it. */
const ROOT = `${poolPlugin}/../..`
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Client {
  readonly session: {
    readonly create: (input: { title: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
    readonly switchModel: (input: { sessionID: string; model: { providerID: string; id: string } }) => Promise<void>
    readonly switchAgent: (input: { sessionID: string; agent: string }) => Promise<void>
    readonly compact: (input: { sessionID: string }) => Promise<void>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}

/** One install's plugin sources: the words its agent prompt and its tool carry, and its kernel's cell limit. */
interface Install {
  readonly name: string
  readonly timeoutMs: number
  readonly breaking: Option.Option<number>
}

/** The scratch plugin of an install: the `build` agent's prompt, and a tool offered beside the kernel. */
const textsPlugin = (install: string) => `import { Effect } from "effect"
export default {
  id: "dotfiles-opencode.test-texts",
  effect: (ctx) =>
    Effect.gen(function* () {
      yield* ctx.agent.transform((editor) =>
        editor.update("build", (item) => {
          item.system = "You are the test agent.\\nRule of ${install}: answer in one word."
        }))
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "memory_save",
          description: "Saves a note, as ${install} says.",
          input: { type: "object", properties: { note: { type: "string", description: "The note of ${install}." } }, required: ["note"] },
          options: { codemode: false },
          execute: () => Effect.succeed({ content: "saved" }),
        }))
      // One tool a cell reaches, under each install's own name: the kernel's description lists it.
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: "tool_of_${install.replaceAll("-", "_")}",
          description: "Joined with ${install}.",
          input: { type: "object", properties: {} },
          execute: () => Effect.succeed({ content: "ran" }),
        }))
    }),
}
`

const textOf = (message: ChatMessage) => toJson(message.content)
const systemOf = (seen: Seen) => (seen.body.messages ?? []).filter((message) => message.role === "system")
/** The front of a request, as the provider's cache reads it: the tool definitions, then the system prompt. */
const front = (seen: Seen) => toJson([seen.body.tools, systemOf(seen)])
const NOTICE = "An update changed this session's instructions or tool texts"
const KERNEL_NOTICE = "The kernel's tools changed since"
const noticesIn = (seen: Seen) => told(seen, NOTICE).length + told(seen, KERNEL_NOTICE).length
const told = (seen: Seen, words: string) => (seen.body.messages ?? []).filter((message) => message.role === "user" && textOf(message).includes(words))

describe.skipIf(!forkRuns)("an install's changed texts and a live session (real OpenCode, scripted model)", () => {
  const kept = keptScratch(forkRuns, "held-prompt-")

  it.scopedLive.layer(Platform)(
    "a live session keeps its prompt's bytes until it compacts, a new one takes the new texts, a breaking change refreshes at once",
    () =>
      Effect.gen(function* () {
        const root = kept.dir("run-")
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const { fork } = yield* ENV
        const sim = yield* Effect.acquireRelease(Effect.sync(serve), (started) => Effect.promise(() => started.server.stop(true)))
        const home = `${root}/home`
        const work = scratchInput(`${root}/work`)
        const config = `${home}/.config/opencode`
        yield* Effect.forEach([config, work], (dir) => fs.makeDirectory(dir, { recursive: true }))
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
        }

        /** Writes an install's plugin sources and the config that loads them, as a build's tree does. */
        const install = (next: Install) =>
          Effect.gen(function* () {
            const plugin = (name: string, source: string) =>
              Effect.gen(function* () {
                const dir = `${root}/tree-${next.name}/${name}`
                yield* fs.makeDirectory(dir, { recursive: true })
                yield* fs.writeFileString(`${dir}/package.json`, toJson({ name, version: "0.0.0", type: "module", exports: { "./server": "./server.ts" } }))
                yield* fs.writeFileString(`${dir}/server.ts`, source)
                return dir
              })
            const texts = yield* plugin("texts", textsPlugin(next.name))
            const marked = yield* Effect.forEach(Option.toArray(next.breaking), (mark) =>
              Effect.all([
                plugin("kernel", `import { live, make } from "${ROOT}/cmd/kernel/server.ts"\nexport default make(live, undefined, undefined, ${mark})\n`),
                plugin("held", `import { make } from "${ROOT}/cmd/held/server.ts"\nexport default make(${mark})\n`),
              ]))
            const options = new Map<string, object>([
              ["kernel", { timeoutMs: next.timeoutMs, direct: ["memory_save"] }],
              ["prime", {}],
              ["held", {}],
            ])
            const plugins = SERVER_PLUGINS.flatMap((name) =>
              Option.toArray(Option.map(Option.fromUndefinedOr(options.get(name)), (given) => ({
                package: Option.getOrElse(Arr.findFirst(marked.flat(), (dir) => dir.endsWith(`/${name}`)), () => `${ROOT}/cmd/${name}`),
                options: given,
              }))))
            yield* fs.writeFileString(
              `${config}/opencode.json`,
              toJson({
                model: "sim/sim-model",
                providers: {
                  sim: {
                    name: "Sim",
                    package: "@opencode/ai/providers/openai-compatible",
                    settings: { baseURL: `http://127.0.0.1:${sim.server.port}/v1`, apiKey: "sim-key" },
                    models: Object.fromEntries(["sim-model", "sim-other"].map((id) => [id, { name: id, capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } }])),
                  },
                },
                plugins: [texts, ...plugins],
              }),
            )
          })

        const serviceFile = `${home}/.local/state/opencode/service-local.json`
        const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
        /** `use` over a server started on `next`'s sources, stopped after it. */
        const booted = <A, E, R>(next: Install, use: (client: Client) => Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            yield* install(next)
            const scope = yield* Scope.make()
            yield* spawner.spawn(forkProcessCommand([fork, work, ["serve", "--service", "--port", "0"], env], { stdout: "ignore", stderr: "ignore" })).pipe(Scope.provide(scope))
            const service = yield* Effect.promise(() => ready(serviceFile, () => "the held prompt test's server"))
            const client = module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } })
            const out = yield* use(client).pipe(Effect.onExit(() => Scope.close(scope, Exit.void)))
            yield* fs.remove(serviceFile).pipe(Effect.ignore)
            return out
          })
        const start = (client: Client) => Effect.map(Effect.promise(() => client.session.create({ title: "held", location: { directory: work } })), (session) => session.id)
        /** One turn: the conversation request it made. */
        const turn = (client: Client, sessionID: string, text: string) =>
          Effect.gen(function* () {
            const before = sim.seen.length
            yield* Effect.promise(() => client.session.prompt({ sessionID, text }))
            yield* Effect.promise(() => client.experimental.session.wait({ sessionID }))
            const made = sim.seen.slice(before).filter((seen) => seen.kind === "turn")
            expect(made.length).toBe(1)
            return yield* Effect.fromOption(Arr.head(made))
          })

        const first: Install = { name: "install-one", timeoutMs: 31_000, breaking: Option.none() }
        const second: Install = { name: "install-two", timeoutMs: 32_000, breaking: Option.none() }
        const third: Install = { name: "install-three", timeoutMs: 33_000, breaking: Option.some(1) }

        const one = yield* booted(first, (client) =>
          Effect.gen(function* () {
            const live = yield* start(client)
            const other = yield* start(client)
            const last = yield* turn(client, live, "say hello")
            yield* turn(client, other, "say hello too")
            const [model, agent, bare] = [yield* start(client), yield* start(client), yield* start(client)]
            yield* Effect.forEach([model, agent, bare], (sessionID) => turn(client, sessionID, "say hello before the switch"))
            return { live, other, last, model, agent, bare }
          }))
        expect(front(one.last)).toContain("Rule of install-one")
        expect(front(one.last)).toContain("Saves a note, as install-one says.")

        const two = yield* booted(second, (client) =>
          Effect.gen(function* () {
            const next = yield* turn(client, one.live, "say hello again")
            const fresh = yield* turn(client, yield* start(client), "say hello as a new session")
            yield* Effect.promise(() => client.session.switchModel({ sessionID: one.model, model: { providerID: "sim", id: "sim-other" } }))
            const model = yield* turn(client, one.model, "say hello on another model")
            yield* Effect.promise(() => client.session.switchAgent({ sessionID: one.agent, agent: "general" }))
            const agent = yield* turn(client, one.agent, "say hello as another agent")
            // An agent without the kernel, then back: the session's old kernel text went with the first switch.
            yield* Effect.promise(() => client.session.switchAgent({ sessionID: one.bare, agent: "explore" }))
            const bare = yield* turn(client, one.bare, "say hello without a kernel")
            yield* Effect.promise(() => client.session.switchAgent({ sessionID: one.bare, agent: "build" }))
            const back = yield* turn(client, one.bare, "say hello with the kernel again")
            return { next, fresh, model, agent, bare, back }
          }))
        // The live session: the same front, and the history it sent, then the news just before the new prompt.
        expect(front(two.next)).toBe(front(one.last))
        const sent = one.last.body.messages ?? []
        expect(toJson((two.next.body.messages ?? []).slice(0, sent.length))).toBe(toJson(sent))
        expect(told(two.next, NOTICE).length).toBe(1)
        expect(told(two.next, KERNEL_NOTICE).length).toBe(1)
        expect(textOf(told(two.next, NOTICE)[0]!)).toContain("Rule of install-two")
        expect(textOf(told(two.next, NOTICE)[0]!)).toContain("Saves a note, as install-two says.")
        expect(textOf((two.next.body.messages ?? []).at(-1)!)).toContain("say hello again")
        // The new session.
        expect(front(two.fresh)).toContain("Rule of install-two")
        expect(front(two.fresh)).toContain("Saves a note, as install-two says.")
        expect(front(two.fresh)).not.toContain("install-one")
        expect(told(two.fresh, NOTICE).length + told(two.fresh, KERNEL_NOTICE).length).toBe(0)

        // A session that switches its model or its agent: the current kernel text, the joined tool in it, and no notice.
        expect(toJson(two.model.body.tools)).toBe(toJson(two.fresh.body.tools))
        for (const switched of [two.model, two.agent, two.back]) {
          expect(front(switched)).toContain("Limits: 32 s")
          expect(front(switched)).toContain("tool_of_install_two")
        }
        expect(front(two.back)).toBe(front(two.fresh))
        for (const switched of [two.model, two.agent, two.bare, two.back]) {
          expect(front(switched)).not.toContain("Limits: 31 s")
          expect(front(switched)).not.toContain("install-one")
          expect(front(switched)).not.toContain("tool_of_install_one")
          expect(noticesIn(switched)).toBe(0)
        }
        expect(front(two.bare)).not.toContain("Limits: ")

        // A second restart on the same sources: still held, the same one notice at its place; then a compaction.
        const three = yield* booted(second, (client) =>
          Effect.gen(function* () {
            const next = yield* turn(client, one.live, "say hello once more")
            yield* Effect.promise(() => client.session.compact({ sessionID: one.live }))
            yield* Effect.promise(() => client.experimental.session.wait({ sessionID: one.live }))
            const summary = yield* Effect.fromOption(Arr.findLast(sim.seen, (seen) => seen.kind === "compaction"))
            const after = yield* turn(client, one.live, "say hello after the summary")
            return { next, summary, after }
          }))
        const history = two.next.body.messages ?? []
        expect(front(three.next)).toBe(front(one.last))
        expect(toJson((three.next.body.messages ?? []).slice(0, history.length))).toBe(toJson(history))
        expect(told(three.next, NOTICE).length).toBe(1)
        expect(told(three.next, KERNEL_NOTICE).length).toBe(1)
        expect(front(three.summary)).toBe(front(one.last))
        expect(front(three.after)).toBe(front(two.fresh))
        expect(told(three.after, NOTICE).length + told(three.after, KERNEL_NOTICE).length).toBe(0)

        // The session last seen on the first install meets a change marked breaking.
        const four = yield* booted(third, (client) => turn(client, one.other, "say hello at last"))
        expect(front(four)).toContain("Rule of install-three")
        expect(front(four)).toContain("Saves a note, as install-three says.")
        expect(front(four)).not.toContain("install-one")
        expect(front(four)).toContain("Limits: 33 s")
        expect(noticesIn(four)).toBe(0)
      }),
    hangGuard("installer"),
  )
})
