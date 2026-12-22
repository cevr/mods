// accept: one real OpenCode boot, two scripted sessions of 30 steps
// Real OpenCode (the fork's `serve --service`, from source) with the kernel plugin against the fake Anthropic. The same
// scripted implementor session, 30 kernel cells of which four print the same 200-line file, runs twice: in a root
// session, whose answers are today's, and in a subagent's, which is shown a long run once (mods/kernel/shown.ts). The
// tokens are counted from the requests the provider received, as its prompt cache bills them: what repeats the request
// before is read, the rest is written. Both fall for the subagent, and in both sessions every request's messages begin
// with the messages of the one before it, byte for byte, so the cached prefix is whole.
import { describe } from "bun:test"
import { Array as Arr, Clock, Console, Effect, FileSystem, Option, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { anthropicAuthPlugin, poolPlugin } from "../testbeds/anthropic-auth.ts"
import { fakeAccount, type FakeAnswer, type FakeRequestInfo, offeredTool, startFakeAnthropic } from "./fake-anthropic.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { ready } from "./service.ts"
import { hangGuard } from "./hang-guard.ts"

const HOUR = 3_600_000
const STEPS = 30
/** The steps that print the file. */
const PRINTS = [3, 10, 17, 24]
const CHARS_PER_TOKEN = 4
const kernelPlugin = `${poolPlugin}/../kernel`
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Client {
  readonly session: {
    readonly create: (input: { title: string; parentID?: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}

/** A request's messages as the cache compares them, one text each: the cache markers move and are no part of it. */
const messagesOf = (body: FakeRequestInfo["body"]): ReadonlyArray<string> =>
  Option.getOrElse(Option.liftPredicate(body.messages, Array.isArray), () => []).map((message) => toJson(message).replaceAll(/,?"cache_control":\{[^}]*\}/g, ""))

const chars = (messages: ReadonlyArray<string>) => messages.reduce((sum, message) => sum + message.length, 0)

/** What a session's requests cost in cache tokens, and the first request that did not begin with the one before it. */
const costOf = (requests: ReadonlyArray<ReadonlyArray<string>>) => {
  const pairs = Arr.zip([[], ...requests], requests)
  return {
    read: Math.round(pairs.reduce((sum, [before]) => sum + chars(before), 0) / CHARS_PER_TOKEN),
    write: Math.round(pairs.reduce((sum, [before, now]) => sum + chars(now) - chars(before), 0) / CHARS_PER_TOKEN),
    broken: Arr.findFirstIndex(pairs, ([before, now]) => before.some((message, at) => message !== now[at])),
  }
}

/** The cell a step runs: the file, or a few lines of its own. */
const cellOf = (step: number) => {
  if (PRINTS.includes(step)) return 'console.log(await Bun.file("module.ts").text())'
  return `console.log("step ${step}: the check passed")`
}

/** The script run in a root session and in a subagent of it: each one's requests, as messages. */
const requestsOf = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { fork } = yield* ENV
    const now = yield* Clock.currentTimeMillis
    const accounts = { only: fakeAccount() }
    const requests: Array<ReadonlyArray<string>> = []
    const fake = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startFakeAnthropic({
          accounts,
          script: ({ body }: FakeRequestInfo): FakeAnswer =>
            Option.match(Option.fromUndefinedOr(offeredTool(body, "kernel")), {
              onNone: (): FakeAnswer => ({ kind: "ok", text: "A title" }),
              onSome: (kernel): FakeAnswer => {
                const messages = messagesOf(body)
                requests.push(messages)
                const step = messages.filter((message) => message.includes('"type":"tool_result"')).length + 1
                if (step > STEPS) return { kind: "ok", text: "done" }
                return { kind: "ok", tool: { name: kernel, input: { code: cellOf(step), description: `Step ${step}` } } }
              },
            }),
        }),
      ),
      (started) => Effect.promise(() => started.stop()),
    )
    const home = `${root}/home`
    yield* fs.makeDirectory(`${home}/.config/opencode`, { recursive: true })
    yield* fs.makeDirectory(`${root}/work`)
    const work = yield* fs.realPath(scratchInput(`${root}/work`))
    yield* fs.writeFileString(`${work}/module.ts`, Arr.makeBy(200, (line) => `export const value${line} = ${line} * 2`).join("\n"))
    yield* fs.writeFileString(
      `${home}/.config/opencode/opencode.json`,
      toJson({
        model: "anthropic/claude-haiku-4-5",
        plugins: [anthropicAuthPlugin, { package: poolPlugin, options: { sweepMinutes: 0 } }, kernelPlugin],
      }),
    )
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_STATE_HOME: `${home}/.local/state`,
      XDG_CACHE_HOME: `${home}/.cache`,
      OPENCODE_DB: `${root}/opencode.db`,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      ANTHROPIC_BASE_URL: fake.url,
      ...forkLaunch(fork, process.execPath).env,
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

    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    yield* spawner.spawn(forkProcessCommand([fork, work, ["serve", "--service", "--port", "0"], env], { stdout: "ignore", stderr: "ignore" }))
    const service = yield* Effect.promise(() => ready(`${home}/.local/state/opencode/service-local.json`, () => "the repeated output test's server"))
    const client = module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } })
    const location = { directory: work }
    const runIn = (parent: { readonly parentID?: string }) =>
      Effect.gen(function* () {
        const from = requests.length
        const session = yield* Effect.promise(() => client.session.create({ title: "implementor", location, ...parent }))
        yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "Work through the steps." }))
        yield* Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))
        return { id: session.id, requests: requests.slice(from) }
      })
    const today = yield* runIn({})
    const once = yield* runIn({ parentID: today.id })
    return { today: today.requests, once: once.requests }
  })

describe.skipIf(!forkRuns)("a run of output shown once (real OpenCode, fake Anthropic)", () => {
  const kept = keptScratch(forkRuns, "repeated-output-")

  it.scopedLive.layer(Platform)(
    "a subagent that prints one file four times writes and reads less cache, and its cached prefix is whole",
    () =>
      Effect.gen(function* () {
        const { today, once } = yield* requestsOf(kept.dir("scratch-"))
        const before = costOf(today)
        const after = costOf(once)
        yield* Console.log(`repeated output, ${STEPS} steps: cache write ${before.write} -> ${after.write} tokens, cache read ${before.read} -> ${after.read} tokens`)
        expect([today.length, once.length]).toEqual([STEPS + 1, STEPS + 1])
        expect([before.broken, after.broken]).toEqual([Option.none(), Option.none()])
        expect(after.write).toBeLessThan(before.write)
        expect(after.read).toBeLessThan(before.read)
        expect(once.at(-1)?.filter((message) => message.includes("[200 lines, shown earlier in this session")).length).toBe(1)
      }),
    hangGuard("fork-turn"),
  )
})
