// @reads cmd/anthropic-auth cmd/orchestrate mods/orchestrate
// The compaction windows of a role and of a root, in real OpenCode (the fork's `serve --service`, from source) with
// the orchestrate plugin, on a 1M model of the fake Anthropic, which reports the prompt size each prompt names. An
// implementor session goes on past a step of 225,000 tokens and compacts before the first step after one past
// 229,500 (`ROLE_WINDOW` less the host's 15%); an orchestrator session past 235,000 does not compact.
import { describe } from "bun:test"
import { Clock, Effect, FileSystem, Option, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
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
/** The orchestrate plugin's directory, beside the auth plugin's in the repository. */
const orchestratePlugin = `${anthropicAuthPlugin}/../orchestrate`
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Message {
  readonly type: string
  readonly status?: string
}
/** As much of the fork's client as the test uses; the fork is found at run time, so it is typed here. */
interface Client {
  readonly session: {
    readonly create: (input: { title: string; agent: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
    readonly context: (input: { sessionID: string }) => Promise<ReadonlyArray<Message>>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}

/**
 * The answer to a request, which reports the prompt size its newest message asks for (`report 225000`); a summary's
 * request asks none, and gets a summary in the host's template.
 */
const answer = ({ body }: FakeRequestInfo): FakeAnswer => {
  const newest = Option.liftPredicate(body.messages, Array.isArray).pipe(Option.match({ onNone: () => "", onSome: (messages) => toJson(messages.at(-1)) }))
  return Option.match(Option.fromUndefinedOr([...newest.matchAll(/report (\d+)/g)].at(-1)), {
    onNone: () => ({ kind: "ok", text: "## Objective\n- the session's summary" }),
    onSome: (found) => ({ kind: "ok", text: "ok", usage: { input: 100, read: 0, write: Number(found[1]) - 100 } }),
  })
}

/** After each prompt of a session of `agent`, in order, how many compactions the session completed. */
const compactionsAfter = (root: string, sessions: Readonly<Record<string, ReadonlyArray<number>>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { fork } = yield* ENV
    const now = yield* Clock.currentTimeMillis
    const accounts = { only: fakeAccount() }
    const fake = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startFakeAnthropic({
          accounts,
          script: answer,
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
        plugins: [
          anthropicAuthPlugin,
          // A Wednesday afternoon, so no Sabbath rule touches the run.
          { package: orchestratePlugin, options: { now: "2026-11-04T15:00:00Z", codex: false, ...ledgerOptions(root) } },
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
    const service = yield* Effect.promise(() => ready(`${home}/.local/state/opencode/service-local.json`, () => "the compaction window test's server"))
    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    const client = module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } })

    return yield* Effect.forEach(Object.entries(sessions), ([agent, sizes]) =>
      Effect.gen(function* () {
        const session = yield* Effect.promise(() => client.session.create({ title: `${agent}'s window`, agent, location: { directory: work } }))
        const counts = yield* Effect.forEach(sizes, (size) =>
          Effect.promise(() => client.session.prompt({ sessionID: session.id, text: `report ${size}` })).pipe(
            Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID: session.id }))),
            Effect.andThen(Effect.promise(() => client.session.context({ sessionID: session.id }))),
            Effect.map((messages) => messages.filter((message) => message.type === "compaction" && message.status === "completed").length),
          ),
        )
        return [agent, counts] as const
      }),
    ).pipe(Effect.map((counted) => Object.fromEntries(counted)))
  })

describe.skipIf(!forkRuns)("the compaction window of a role and of a root (real OpenCode, fake Anthropic)", () => {
  const kept = keptScratch(forkRuns, "role-compaction-window-")

  it.scopedLive.layer(Platform)(
    "an implementor compacts on the first step past 229,500 tokens and not at 225,000; the orchestrator does not at 235,000",
    () =>
      Effect.gen(function* () {
        const counts = yield* compactionsAfter(kept.dir("windows-"), { implementor: [225_000, 230_000, 1_000], orchestrator: [225_000, 235_000, 1_000] })
        // The second prompt's step starts at 225,000: no compaction before it. The third's starts at 230,000.
        expect(counts).toEqual({ implementor: [0, 0, 1], orchestrator: [0, 0, 0] })
      }),
    hangGuard("fork-turn"),
  )
})
