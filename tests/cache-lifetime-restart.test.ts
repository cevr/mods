// accept: deep (real OpenCode booted three times per case, one implementor turn before and one after a restart)
// Real OpenCode (the fork's `serve --service`, from source) with an Anthropic login, the Anthropic auth plugin, the
// pool and a scratch role (testbeds/cache-role: the implementor, its own lifetime 3 s, so its cache
// mark is past its keep window in seconds, as the pool's 1 h is in a day), against the fake Anthropic recording each
// request's cache_control ttl. A session whose prompt has grown past the provider's size line (anthropic/data.ts
// `cache.grown`, 80k) asks the hour on its next write after the server restarted past its mark's keep window: the
// pool sizes it by the session's stored usage, which the restart keeps. A small session asks its own lifetime.
import { describe } from "bun:test"
import { Clock, Data, Effect, Exit, FileSystem, Option, Schedule, Scope, Schema, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { Base64 } from "effect/encoding"
import { ChildProcessSpawner } from "effect/process"
import { forkLaunch } from "../testbeds/gamut/gamut.ts"
import { anthropicAuthPlugin, poolPlugin } from "../testbeds/anthropic-auth.ts"
import { fakeAccount, startFakeAnthropic, type FakeAnswer, type FakeRequestInfo } from "./fake-anthropic.ts"
import { ENV, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { forkProcessCommand } from "./scratch-child.ts"
import { ready } from "./service.ts"
import { hangGuard } from "./hang-guard.ts"

const HOUR = 3_600_000
/** The scratch role's own lifetime (role-plugin/server.ts): its mark's keep window, with the pool's 1 ms. */
const ROLE_LIFE_MS = 3_000
/** The scratch role's plugin directory, beside the pool's in the repository. */
const rolePlugin = `${poolPlugin}/../../testbeds/cache-role`
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

class NotYet extends Data.TaggedError("NotYet")<{ readonly left: number }> {}

interface Client {
  readonly session: {
    readonly create: (input: { title: string; agent?: string; location: { directory: string } }) => Promise<{ readonly id: string }>
    readonly prompt: (input: { sessionID: string; text: string }) => Promise<object>
  }
  readonly experimental: { readonly session: { readonly wait: (input: { sessionID: string }) => Promise<void> } }
}
interface ClientModule {
  readonly OpenCode: { readonly make: (options: { baseUrl: string; headers: { readonly authorization: string } }) => Client }
}

/** Every cache_control ttl a request body names, in order; a marker that names none is the provider's default, "5m". */
const ttlsOf = (json: string): ReadonlyArray<string> =>
  [...json.matchAll(/"cache_control":\{([^}]*)\}/g)].map((marker) => Option.getOrElse(Option.fromNullishOr(/"ttl":"([^"]+)"/.exec(marker[1] ?? "")?.[1]), () => "5m"))

/**
 * One implementor turn whose prompt reports `write` cache-written tokens, then the server stopped, the mark's keep
 * window passed, the server started again on the same store, and the session's next turn: the ttls each agent turn asked.
 */
const turnsAcrossRestart = (root: string, write: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { fork } = yield* ENV
    const now = yield* Clock.currentTimeMillis
    const accounts = { only: fakeAccount() }
    const turns: Array<ReadonlyArray<string>> = []
    const fake = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startFakeAnthropic({
          accounts,
          script: ({ body }: FakeRequestInfo): FakeAnswer => {
            if (!Array.isArray(body.tools) || body.tools.length === 0) return { kind: "ok", text: "Greeting" }
            turns.push(ttlsOf(toJson(body)))
            return { kind: "ok", text: "ok", usage: { input: 100, read: 0, write } }
          },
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
        model: "anthropic/claude-haiku-4-5",
        plugins: [anthropicAuthPlugin, { package: poolPlugin, options: { sweepMinutes: 0, cacheLifeMs: 1 } }, rolePlugin],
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

    const serviceFile = `${home}/.local/state/opencode/service-local.json`
    const module = yield* Effect.promise((): Promise<ClientModule> => import(externalInput(`${fork}/packages/client/src/promise/index.ts`)))
    const location = { directory: work }
    /** A server in a scope of its own (closing it stops its process group), and a client of it once it serves. */
    const boot = Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* spawner.spawn(forkProcessCommand([fork, work, ["serve", "--service", "--port", "0"], env], { stdout: "ignore", stderr: "ignore" })).pipe(Scope.provide(scope))
      const service = yield* Effect.promise(() => ready(serviceFile, () => "the cache test's server"))
      const client = module.OpenCode.make({ baseUrl: service.url, headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } })
      return { scope, client }
    })
    const turn = (client: Client, sessionID: string, text: string) =>
      Effect.promise(() => client.session.prompt({ sessionID, text })).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID }))))

    const first = yield* boot
    const session = yield* Effect.promise(() => first.client.session.create({ title: "cache lifetime across a restart", agent: "implementor", location }))
    yield* turn(first.client, session.id, "say hello")
    const before = turns.length
    yield* Scope.close(first.scope, Exit.void)
    yield* fs.remove(serviceFile).pipe(Effect.ignore)
    // The mark's keep window passes while the server is down (the clock read until it has): the restarted pool prunes
    // the mark when it starts.
    const written = yield* Clock.currentTimeMillis
    yield* Clock.currentTimeMillis.pipe(
      Effect.filterOrFail((at) => at > written + ROLE_LIFE_MS + 1_000, (at) => new NotYet({ left: written + ROLE_LIFE_MS + 1_000 - at })),
      Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
    )
    const second = yield* boot
    yield* turn(second.client, session.id, "say hello again")
    yield* Scope.close(second.scope, Exit.void)
    return { before: turns.slice(0, before), after: turns.slice(before) }
  })

describe.skipIf(!forkRuns)("a grown session's cache lifetime across a restart (real OpenCode, fake Anthropic)", () => {
  const kept = keptScratch(forkRuns, "cache-lifetime-restart-")

  it.scopedLive.layer(Platform)(
    "a session past the size line asks the hour on its next write after a restart past its mark's keep window",
    () =>
      Effect.gen(function* () {
        const { before, after } = yield* turnsAcrossRestart(kept.dir("grown-"), 90_100)
        expect(before.length).toBeGreaterThan(0)
        expect(before.flat().every((ttl) => ttl !== "1h")).toBe(true)
        expect(after.length).toBeGreaterThan(0)
        expect(Option.fromNullishOr(after[0]).pipe(Option.map((ttls) => ttls.every((ttl) => ttl === "1h") && ttls.length > 0))).toEqual(Option.some(true))
      }),
    hangGuard("fork-turn"),
  )

  it.scopedLive.layer(Platform)(
    "a small session asks its own lifetime after the same restart: no blanket hour",
    () =>
      Effect.gen(function* () {
        const { after } = yield* turnsAcrossRestart(kept.dir("small-"), 1_000)
        expect(after.length).toBeGreaterThan(0)
        expect(after.flat().some((ttl) => ttl === "1h")).toBe(false)
      }),
    hangGuard("fork-turn"),
  )
})
