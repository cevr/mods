import { Duration, Effect, Layer, Match, Option, Predicate, Redacted, Schedule, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { readPublished, readText } from "../filestore/files.ts"
import type { Listed } from "../health.ts"
import { Placement } from "../placement.ts"
import { buildOf, parseRecord } from "../record.ts"
import { Service, UpdateFailed } from "../service.ts"
import type { Settings } from "../settings.ts"
import { treeOf } from "../trees.ts"
import { run } from "./run.ts"
import { describeSession, type Env, environOf, sessionHeal, type SessionHost } from "@dotfiles/opencode-wake/session-env"
import { sessionHost } from "@dotfiles/opencode-wake/process/session-host"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { env as inheritedEnv } from "bun"

const PluginList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      source: Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }),
      state: Schema.Struct({ status: Schema.String, error: Schema.optionalKey(Schema.String) }),
    }),
  ),
})
const decodePlugins = Schema.decodeUnknownOption(Schema.fromJsonString(PluginList))

const PoolStatus = Schema.Struct({ output: Schema.Record(Schema.String, Schema.Struct({ accounts: Schema.Array(Schema.Struct({ credentialID: Schema.String })) })) })
const decodePool = Schema.decodeUnknownOption(Schema.fromJsonString(PoolStatus))

const Config = Schema.Struct({ plugins: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ package: Schema.String })])) })
const decodeConfig = Schema.decodeUnknownOption(Schema.fromJsonString(Config))

/** Where a server config names a model, each read on its own so one odd entry hides no other. */
const DefaultModel = Schema.Struct({ model: Schema.String })
const AgentModels = Schema.Struct({ agents: Schema.Record(Schema.String, Schema.Unknown) })
const AgentModel = Schema.Struct({ model: Schema.String })
const PluginEntries = Schema.Struct({ plugins: Schema.Array(Schema.Unknown) })
const PlannerModel = Schema.Struct({ options: Schema.Struct({ planner: Schema.Struct({ model: Schema.String }) }) })
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Credentials as the integration list (`/api/integration`) names them: no secret, only the connections. */
const IntegrationList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, connections: Schema.Array(Schema.Unknown) })) })
const decodeIntegrations = Schema.decodeUnknownOption(Schema.fromJsonString(IntegrationList))

const providerOf = (model: string): Option.Option<string> => Option.liftPredicate(model.split("/")[0] ?? "", (provider) => provider !== "" && model.includes("/"))

/** The models one server config names: its default, each agent's by id, and each plugin's `planner` model. */
const modelsOf = (text: string) => {
  const json = decodeJson(text)
  return {
    model: Option.map(Option.flatMap(json, Schema.decodeUnknownOption(DefaultModel)), (config) => config.model),
    agents: Option.match(Option.flatMap(json, Schema.decodeUnknownOption(AgentModels)), {
      onNone: () => [],
      onSome: (config) => Object.entries(config.agents).flatMap(([id, agent]) => Option.toArray(Schema.decodeUnknownOption(AgentModel)(agent)).map((each) => [id, each.model] as const)),
    }),
    planners: Option.toArray(Option.flatMap(json, Schema.decodeUnknownOption(PluginEntries))).flatMap((config) =>
      config.plugins.flatMap((entry) => Option.toArray(Schema.decodeUnknownOption(PlannerModel)(entry)).map((each) => each.options.planner.model)),
    ),
  }
}

/**
 * The providers the models in effect use, over server configs in the fork's load order (lowest first:
 * the global one, then the build's tree's), as `provider/model` names them: the default model and each
 * agent's (the orchestrate roles') from the last config that sets it, as the fork folds them (core
 * `Config.latest`, `config/plugin/agent.ts`: an agent's field from a later document replaces the
 * earlier), and every plugin's `planner` model (orchestrate's). A role model the owner set in the global
 * config and the tree's overrides counts for nothing.
 */
export const providersOf = (texts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const each = texts.map(modelsOf)
  const model = each.reduce<Option.Option<string>>((last, config) => Option.orElse(config.model, () => last), Option.none())
  const agents = new Map(each.flatMap((config) => config.agents))
  const models = [...Option.toArray(model), ...agents.values(), ...each.flatMap((config) => config.planners)]
  return [...new Set(models.flatMap((model) => Option.toArray(providerOf(model))))]
}

/** The providers whose pool lists at least one account. */
export const pooledOf = (text: string): ReadonlyArray<string> =>
  Option.match(decodePool(text), { onNone: () => [], onSome: (status) => Object.entries(status.output).filter(([, pool]) => pool.accounts.length > 0).map(([provider]) => provider) })

/** The integrations with a stored credential or a key in the environment; none when the list does not read. */
export const connectedOf = (text: string): Option.Option<ReadonlyArray<string>> =>
  decodeIntegrations(text).pipe(Option.map((list) => list.data.filter((integration) => integration.connections.length > 0).map((integration) => integration.id)))

/** The plugins a listing names, by where they load from and whether they failed. */
export const listedOf = (text: string): Option.Option<ReadonlyArray<Listed>> =>
  decodePlugins(text).pipe(
    Option.map((list) =>
      list.data.map((plugin) => ({
        path: Option.fromNullishOr(plugin.source.path).pipe(Option.filter(() => plugin.source.type === "local")),
        failed: Option.liftPredicate(plugin.state.error ?? "failed", () => plugin.state.status === "failed"),
      })),
    ),
  )

const decodePlacement = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ output: Placement })))

/** Where the service runs, in the update plugin's `placement` answer; none for text that is not one. */
export const answeredPlacement = (text: string): Option.Option<Placement> => decodePlacement(text).pipe(Option.map((answer) => answer.output))

/** How many accounts the pool's status answer holds, over every pool. */
export const accountsOf = (text: string): Option.Option<number> =>
  decodePool(text).pipe(Option.map((status) => Object.values(status.output).reduce((sum, pool) => sum + pool.accounts.length, 0)))

/** The local server plugins a server config names: the entries that are absolute paths. */
export const configuredOf = (text: string): ReadonlyArray<string> =>
  Option.match(decodeConfig(text), {
    onNone: () => [],
    onSome: (config) => config.plugins.map((entry) => Match.value(entry).pipe(Match.when(Predicate.isString, (path) => path), Match.orElse((object) => object.package))).filter((path) => path.startsWith("/")),
  })

/** The registration `opencode serve --service` writes: where it listens, and its password. */
const Registration = Schema.Struct({ url: Schema.String, password: Schema.optionalKey(Schema.String) })
const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Registration))

/**
 * Where the restart runs and what environment it gives the service: `env` with the user's session names
 * the inherited environment and `env` both lack (`sessionHeal`), since the restarted service and every
 * job it starts inherit the handoff's environment, which is the old service's: one that came up from cron
 * would otherwise pass on a cron environment at every install. `said` is the log line of the heal.
 */
export const restartPlace = (settings: Settings, env: Readonly<globalThis.Record<string, string>>, inherited: Env, host: SessionHost) => {
  const heal = sessionHeal({ ...inherited, ...env }, host)
  return { place: { cwd: settings.checkout, env: { ...env, ...heal.added } }, said: heal.said }
}

const RegisteredPid = Schema.Struct({ pid: Schema.Number })
const decodePid = Schema.decodeUnknownOption(Schema.fromJsonString(RegisteredPid))

/** The registered service's process id, from its registration text; none when it names none. */
export const pidOf = (text: string): Option.Option<number> => Option.map(decodePid(text), (registered) => registered.pid)

/**
 * How the registered service's own environment stands (`describeSession`), from its `/proc/<pid>/environ`:
 * on Linux only, none when the registration or the file does not read.
 */
export const sessionOf = (platform: string, registration: string, read: (path: string) => Effect.Effect<Option.Option<string>> = readText): Effect.Effect<Option.Option<string>> =>
  Effect.gen(function* () {
    if (platform !== "linux") return Option.none<string>()
    const pid = Option.flatMap(yield* read(registration), pidOf)
    if (Option.isNone(pid)) return Option.none<string>()
    return Option.map(yield* read(`/proc/${pid.value}/environ`), (text) => describeSession(environOf(text)))
  })

/** The service's registration file: `${XDG_STATE_HOME ?? ~/.local/state}/opencode/service.json` (the fork's `service-probe.ts` `fallback`). */
export const registrationFile = (state: Option.Option<string>, home: string): string => `${Option.getOrElse(state, () => `${home}/.local/state`)}/opencode/service.json`

/** How long one ask may take: a service that boots under load answers late, and the health check reads again. */
export const ASK_TIMEOUT = Duration.seconds(30)

/** An answer of the service: its status and its body. */
interface Answer {
  readonly status: number
  readonly text: string
}

/** One ask of the service, in the resident location. */
export interface Ask {
  readonly step: string
  readonly method: "GET" | "POST"
  readonly path: string
  readonly body: Option.Option<string>
}

export const get = (step: string, path: string): Ask => ({ step, method: "GET", path, body: Option.none() })
const rpc = (step: string, id: string): Ask => ({ step, method: "POST", path: `/api/rpc/${id}`, body: Option.some(`{"input":{}}`) })

/** The asks that boot the resident location and wait for its plugins (`/api/model` waits up to 5 s for them, then answers 503). */
export const BOOT = get("load the resident location", "/api/location")
const ACTIVATED = get("wait for the resident location's plugins", "/api/model")

/**
 * The registered service's reader: asks over HTTP to the address and with the password the
 * service registers (`registration`), in the `resident` location, never through `opencode api`
 * (its `Service.ensure` stops a service that misses three 2 s probes). The handoff's health check
 * and the plugin's watchdog (`resident.ts`) read the service through it.
 */
export const asker = (client: HttpClient.HttpClient, registration: string, resident: string) => {
  /** One ask: its answer, whatever its status; a service that is not registered or does not answer fails the step. */
  const ask = Effect.fn("Service.ask")(function* (asked: Ask) {
    const found = Option.flatMap(yield* readText(registration), decodeRegistration)
    if (Option.isNone(found)) return yield* new UpdateFailed({ step: asked.step, message: `no service is registered in ${registration}` })
    const request = HttpClientRequest.make(asked.method)(new URL(asked.path, found.value.url), { headers: { "x-opencode-directory": encodeURIComponent(resident) } })
    const authed = Option.match(Option.fromNullishOr(found.value.password), {
      onNone: () => request,
      onSome: (password) => HttpClientRequest.basicAuth(request, "opencode", Redacted.make(password)),
    })
    const sent = Option.match(asked.body, { onNone: () => authed, onSome: (body) => HttpClientRequest.bodyText(authed, body, "application/json") })
    return yield* client.execute(sent).pipe(
      Effect.flatMap((response) => response.text.pipe(Effect.map((text): Answer => ({ status: response.status, text })))),
      Effect.timeoutOrElse({ duration: ASK_TIMEOUT, orElse: () => Effect.fail(new UpdateFailed({ step: asked.step, message: `no answer in ${Duration.format(ASK_TIMEOUT)}` })) }),
      Effect.catchTag("HttpClientError", (failed) => Effect.fail(new UpdateFailed({ step: asked.step, message: failed.message }))),
    )
  })
  /** An ask that must succeed: its body, or the step failed with what the service said. */
  const answered = (asked: Ask) =>
    ask(asked).pipe(
      Effect.filterOrFail(
        (answer) => answer.status >= 200 && answer.status < 300,
        (answer) => new UpdateFailed({ step: asked.step, message: `${answer.status} ${answer.text.slice(0, 300)}` }),
      ),
      Effect.map((answer) => answer.text),
    )
  return { ask, answered }
}

/**
 * The service as the handoff reaches it. The restart goes through the launcher (`service restart`).
 * Every read goes to the registered service over HTTP, never through `opencode api`: that client
 * runs the fork's `Service.ensure`, which stops a service that misses three 2 s probes, so on a
 * loaded host the health check's own reads killed the service it was waiting for, every minute
 * (workbox, 2026-11-12). A read first boots the resident location and waits for its plugins to
 * finish activating, so a plugin list read mid-activation is never taken for a plugin that did
 * not load.
 */
/**
 * The server configs the installed build reads, by the record's text: the global one, and the build's
 * tree's (`<build>.plugins/config/opencode.json`, which the fork's adjacent binding adds over it) when
 * the record names a build. The global config lists no plugin of ours (the handoff refuses one that
 * does), so only the tree's names our plugins, and a check of the global alone would check none of them.
 */
export const serverConfigsOf = (server: string, recordText: Option.Option<string>): ReadonlyArray<string> => [
  server,
  ...Option.toArray(Option.map(Option.flatMap(Option.flatMap(recordText, parseRecord), buildOf), (build) => `${treeOf(build.command[0])}/config/opencode.json`)),
]

/** What the configs (their texts in load order, absent ones none) name together: their local plugins, and the providers their models in effect use (`providersOf`), each once. */
export const configuredBy = (texts: ReadonlyArray<string>) => ({
  configured: [...new Set(texts.flatMap(configuredOf))],
  providers: providersOf(texts),
})

/** The digest page's health line on this host's loopback (the digest plugin's `GET /health`, unauthenticated there). */
export const DIGEST_HEALTH = "http://127.0.0.1:8240/health"

/**
 * The digest's health line, once its listener answers: tried for about ten seconds after the restart (the plugin
 * binds as it starts), each try five seconds at most; none when it never answers 200.
 */
export const digestHealth = (client: HttpClient.HttpClient, url: string = DIGEST_HEALTH): Effect.Effect<Option.Option<string>> =>
  client.get(url).pipe(
    Effect.flatMap((answer) => Effect.flatMap(answer.text, (text) => Option.match(Option.liftPredicate(text.trim(), () => answer.status === 200), { onNone: () => Effect.fail(answer.status), onSome: Effect.succeed }))),
    Effect.timeout(Duration.seconds(5)),
    Effect.retry({ schedule: Schedule.spaced(Duration.seconds(2)), times: 5 }),
    Effect.map(Option.some),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

export const layer = (settings: Settings, env: Readonly<globalThis.Record<string, string>>, registration: string) => {
  const server = settings.config.find((path) => path.endsWith("/opencode.json")) ?? ""
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const host = yield* sessionHost(process.platform)
      const { place, said } = restartPlace(settings, env, inheritedEnv, host)
      const { ask, answered } = asker(client, registration, settings.resident)
      /** An ask that may fail: its body when it succeeds, none otherwise. */
      const optional = (asked: Ask) =>
        ask(asked).pipe(Effect.map((answer) => Option.liftPredicate(answer.text, () => answer.status >= 200 && answer.status < 300)), Effect.orElseSucceed(() => Option.none<string>()))
      /** The resident location booted and its plugins active, or a failed step that says which is not. */
      const ready = answered(BOOT).pipe(
        Effect.andThen(ask(ACTIVATED)),
        Effect.flatMap((answer) => {
          if (answer.status === 503) return Effect.fail(new UpdateFailed({ step: ACTIVATED.step, message: "its plugins are still activating" }))
          return Effect.void
        }),
      )
      const pool = optional(rpc("ask the pool", "dotfiles-opencode.pool/status"))
      /** The providers with an account in the pool (its answer) or a stored credential. */
      const loginsWith = Effect.fn("Service.logins")(function* (answer: Option.Option<string>) {
        const connected = connectedOf(yield* answered(get("list the integrations", "/api/integration")))
        if (Option.isNone(connected)) return yield* new UpdateFailed({ step: "list the integrations", message: "the integration list does not read" })
        return [...new Set([...Option.match(answer, { onNone: () => [], onSome: pooledOf }), ...connected.value])]
      })
      return Service.of({
        restart: run("restart the service", [settings.launcher, "service", "restart"], place).pipe(Effect.asVoid),
        read: Effect.gen(function* () {
          yield* ready
          const plugins = yield* answered(get("list the plugins", "/api/plugin"))
          const listed = listedOf(plugins)
          if (Option.isNone(listed)) return yield* new UpdateFailed({ step: "list the plugins", message: plugins.slice(0, 500) })
          const answer = yield* pool
          const texts = yield* Effect.forEach(serverConfigsOf(server, yield* readPublished("read the installed record", settings.record)), readText)
          const { configured, providers } = configuredBy(texts.flatMap(Option.toArray))
          return {
            configured,
            listed: listed.value,
            accounts: Option.flatMap(answer, accountsOf),
            providers,
            logins: yield* loginsWith(answer),
            placement: Option.flatMap(yield* optional(rpc("ask where the service runs", "dotfiles-opencode.update/placement")), answeredPlacement),
          }
        }),
        logins: ready.pipe(Effect.andThen(pool), Effect.flatMap(loginsWith)),
        digest: digestHealth(client),
        environment: said,
        session: sessionOf(host.platform, registration),
      })
    }),
  ).pipe(Layer.provide(Layer.merge(FetchHttpClient.layer, BunFileSystem.layer)))
}
