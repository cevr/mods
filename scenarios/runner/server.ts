// The scratch server the kept scenarios run against: the compiled build (scenarios/runner/pair.ts) on a copy of its
// plugin tree's config, in a scratch home, on a free loopback port, answering only the scripted local model
// (sim/verify-model.ts). The owner's config, database, logins, pool state and agy logins are never read: HOME and every
// XDG folder are the scratch's, PATH holds only the system folders and the scratch's own `bin`, and every other
// outbound request goes to a proxy on a closed port. Two plugins stay out of the copy: `update`, which asks the
// owner's service on :8240, and `digest`, which reads the host's tailnet.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Array as Arr, Boolean as Bool, Clock, Context, Data, Exit, Layer, PubSub, Effect, FileSystem, Match, Option, Path, Ref, Schedule, Schema, Scope, Stream } from "effect"
import { Base64 } from "effect/encoding"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { chatResponse } from "../../sim/verify-model.ts"
import { launcherFlags } from "../../mods/update/filestore/launcher.ts"
import { make as fakeGo, SYNTHETIC_KEY, USAGE_PATH, type FakeGoMode, type FakeGoWindow } from "../../tests/fake-go.ts"
import type { Built } from "./pair.ts"
import { ScenarioFailed } from "./scenario.ts"
import { LEDGER_BINARY, ledgerOptions, OLD_LEDGER_BINARY } from "../../tests/ledger.ts"

/** How the agy of a start behaves: the fake agy, none on PATH, or a fake one older than the plugin. */
export type Agy = "fake" | "absent" | "old"

/** What a start may vary. */
export interface Knobs {
  readonly agy: Agy
  /** The agy logins folder: one login, `main`, signed in or signed out; or no login at all. */
  readonly login: Login
  /**
   * The `orchestrate` binary the ledger's plugins run: the host's (absent), a path with none (`missing`), or one too old
   * for the plugins' schema (`old`: `ORCHESTRATE_OLD_BIN`, a schema 9 one).
   */
  readonly ledger?: "present" | "missing" | "old"
  /** The orchestrate plugin's `checkpoint` option, how each agent's compaction makes its checkpoint: absent, the plugin's default (the orchestrator's the view of its log, every other agent's the model's summary). */
  readonly checkpoint?: Readonly<Record<string, "summary" | "derived">>
  /** The orchestrate plugin's `queue` option, when a land's batch closes: absent, the plugin's default (8 units or 10 min). */
  readonly queue?: false | { readonly count: number; readonly windowMs: number }
  /** The journal of the ledger's kept writes (`ledgerJournal`): absent, the plugins' default beside the scratch store. */
  readonly ledgerJournal?: string
  /** How soon the ledger's plugins try a ledger that failed again (`ledgerRetryMs`): absent, the shipped 30 s. */
  readonly ledgerRetryMs?: number
  /**
   * Whether `agy usage --json` reads (the default), fails as a fetch that cannot reach agy's server does, or hangs (an
   * agy that never answers).
   */
  readonly usage?: "reads" | "fails" | "hangs"
  /** The one login's label (`main` when not given): a login another label names has never been read. */
  readonly label?: string
  /** The fork's session search (`sqlite_fts`) and memory's sessions_search and sessions_read: on, as SESSION_SEARCH ships. */
  readonly sessionSearch: boolean
  /** Memory's session retention (`RETENTION_ON`): on, as it ships; `false`, off; `true`, a pass every `RETENTION_EVERY_MS` of one tree with the pass trigger. */
  readonly retention?: boolean
  /** With retention on, the days it keeps (a fraction keeps seconds); absent, the plugin's 30. */
  readonly retentionDays?: number
  /** With retention on, ms between passes; absent, `RETENTION_EVERY_MS`. */
  readonly retentionEveryMs?: number
  /** With retention on, the quiet after a start before the first pass, ms; absent, none (0): readiness alone guards. */
  readonly retentionStartQuietMs?: number
  /** Start in the scratch home and ask readiness there: no location is open on the project until a request opens it. */
  readonly cold?: boolean
  /** With retention on, trees a pass removes at most; absent, one. */
  readonly retentionTrees?: number
  /** The pool paces `opencode-go` on the OpenCode Go usage endpoint at this URL (`Server.go.url`); absent, it paces nothing. */
  readonly goUsage?: string
  /**
   * The pool paces `openai` on the ChatGPT usage endpoint at this URL (a scenario's own `tests/fake-chatgpt.ts`), its
   * logins pooled; absent, it paces no OpenAI login.
   */
  readonly chatgptUsage?: string
  /**
   * Start as the managed service starts (`serve --service`): the server that owns restart continuity, resuming at boot
   * the work a previous server left (SessionRestart). Absent, a plain `serve`, which resumes nothing.
   */
  readonly service?: boolean
  /**
   * The kernel's engine: absent, Bun for every agent (the tree installs psychoscript for all; the runner stays on Bun so
   * the kept scenarios keep covering it); `psycho-agent`, Bun for every agent but `psycho`, a primary agent the start
   * adds, and `worker`, which the kernel's `engines` map to "psychoscript"; `installed`, the kernel's options as the
   * tree writes them (scripts/daily.ts `kernelEntry`): psychoscript for every agent but `bun`.
   */
  readonly kernel?: "psycho-agent" | "installed"
  /** The host tool `held_call` (`HELD_CALL`), whose call stays open until the page it is given answers (kit.ts `gate`); absent, no such tool. */
  readonly heldCall?: true
}

/** A binary path with nothing at it: the ledger a `missing` start gives its plugins. */
export const MISSING_LEDGER_BINARY = "/nonexistent/loop-probe-x/orchestrate"
/**
 * The directory a start runs in and asks its readiness from: the project, or with `cold` the scratch home, so the
 * server's only location is one that is not the project's (a service started with no client on the project).
 */
const residentOf = (places: Places, knobs: Knobs) => Bool.match(knobs.cold === true, { onTrue: () => places.home, onFalse: () => places.project })

/** How often a scratch start with retention on runs a pass, ms; each pass removes one tree. */
export const RETENTION_EVERY_MS = 2000

/** The state of the one agy login a start writes. */
export type Login = "signed-in" | "signed-out" | "none"

export const DEFAULT_KNOBS: Knobs = { agy: "fake", login: "signed-in", sessionSearch: true }

/** The scripted model's id as an Opus, served under the `anthropic` provider: a verifier's model here. */
export const SIM_OPUS = "claude-opus-sim"

/** The scripted model as OpenCode Go's swarm model, served under the `opencode-go` provider. */
export const GO_FLASH = "deepseek-v4.1-flash"

/** How long a kernel cell waits on a call before it is cut into a handle. */
export const KERNEL_WAIT_MS = 4000

/** The cache lifetime of the `simshort` provider: a running call's status is due 30 s before it lapses. */
export const SHORT_TTL = "40s"

/** The plugins the scratch copy leaves out, by their entry's last folder. */
export const LEFT_OUT = ["update", "digest"] as const

export interface Server {
  readonly project: string
  readonly home: string
  /** The folder of the scratch ledger store the start's ledger plugins write (tests/ledger.ts `ledgerStoreIn`). */
  readonly ledgerDir: string
  readonly tree: string
  readonly entries: number
  /** Every log line the server wrote so far: its output and its log folder. */
  readonly logs: Effect.Effect<string>
  readonly knobs: Effect.Effect<Knobs>
  readonly pid: Effect.Effect<number>
  /** Stops the server (SIGTERM, as a service stop), runs `whileStopped` (its store closed), and starts it again with `knobs`. */
  readonly restart: (knobs: Knobs, whileStopped?: Effect.Effect<void, ScenarioFailed>) => Effect.Effect<void, ScenarioFailed>
  /**
   * Restarts as `opencode service restart` does: the running server hands its process daemon over (its shell commands
   * keep running), is stopped, and the next start takes the daemon back with the handoff.
   */
  readonly handOff: (knobs: Knobs) => Effect.Effect<void, ScenarioFailed>
  readonly get: (route: string) => Effect.Effect<string, ScenarioFailed>
  /** A GET as a client in `directory` sends it: it opens that location if none is open. */
  readonly getIn: (route: string, directory: string) => Effect.Effect<string, ScenarioFailed>
  readonly post: (route: string, body: Schema.Json) => Effect.Effect<string, ScenarioFailed>
  /** A PATCH, as a client's session update sends one (its title, metadata, archive). */
  readonly patch: (route: string, body: Schema.Json) => Effect.Effect<string, ScenarioFailed>
  /** As `post`, at another location: the folder the request names (`x-opencode-directory`). */
  readonly postAt: (directory: string, route: string, body: Schema.Json) => Effect.Effect<string, ScenarioFailed>
  /**
   * Sends `signal` to the server alone and waits until it has exited: no stop of its group follows, so what it started
   * and did not end itself is still there to be seen. The next `restart` ends the rest and starts it again.
   */
  readonly kill: (signal: "TERM" | "INT" | "KILL") => Effect.Effect<void, ScenarioFailed>
  /** Waits for the running start's process to exit (its own exit event, not a look at the process table); none running answers at once. */
  readonly exited: Effect.Effect<void>
  /** The scripted model's latest request bodies, oldest first: what the model was offered and sent. */
  readonly requests: Effect.Effect<ReadonlyArray<string>>
  /** The server's port, its scripted model's and its refusing proxy's: each start's own (the run checks them distinct). */
  readonly ports: { readonly server: number; readonly model: number; readonly proxy: number }
  /** The `authorization` header value the server takes (a probe process of a scenario's own sends it). */
  readonly authorization: string
  /** Every request that reached the refusing proxy (a provider's, which the scratch never lets out): none on a sound run. */
  readonly proxied: Effect.Effect<ReadonlyArray<string>>
  /** The fake OpenCode Go usage endpoint beside the scripted model (tests/fake-go.ts), for the synthetic key alone. */
  readonly go: {
    readonly url: string
    /** Sets what the endpoint answers for the synthetic key from now on. */
    readonly set: (window: FakeGoWindow) => Effect.Effect<void>
    /** When it answered each read, oldest first. */
    readonly reads: Effect.Effect<ReadonlyArray<number>>
    /** How the endpoint answers the synthetic key from now on: as the docs show, a 500, junk, or never. */
    readonly mode: (mode: FakeGoMode) => Effect.Effect<void>
    /** How many reads came with a key it does not know. */
    readonly unknown: Effect.Effect<number>
    /** The Flash model's turns, oldest first (the newest KEPT_REQUESTS): when, what it answered, the request's body. */
    readonly turns: Effect.Effect<ReadonlyArray<GoTurn>>
    /** The next Flash turn whose body `when` holds is refused once with a 429, as Go refuses past a limit. */
    readonly refuseOnce: (when: (body: string) => boolean) => Effect.Effect<void>
  }
}

const Json = Schema.fromJsonString(Schema.Json)
const encodeJson = Schema.encodeSync(Json)
const Entry = Schema.Union([Schema.String, Schema.Struct({ package: Schema.String, options: Schema.Record(Schema.String, Schema.Json) })])
type Entry = typeof Entry.Type
const TreeConfig = Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ plugins: Schema.Array(Entry) }), [Schema.Record(Schema.String, Schema.Json)]))
const Plugins = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.Struct({ status: Schema.String }) })) }))

class Stopped extends Data.TaggedError("Stopped")<{ readonly reason: string }> {}

/** A failure of `step`: the cause's own reason when it carries one (a `Stopped`), else its text. */
const failed = (step: string) => (cause: unknown) =>
  new ScenarioFailed({ step, reason: Option.getOrElse(Option.map(Option.liftPredicate(cause, (each): each is Stopped => each instanceof Stopped), (stopped) => stopped.reason), () => String(cause)) })

/** A link of a failure's cause chain, as far as it says: its name, its code (`ECONNRESET`), its message and its own cause. */
const Link = Schema.Struct({ name: Schema.optional(Schema.String), code: Schema.optional(Schema.String), message: Schema.optional(Schema.String), cause: Schema.optional(Schema.Unknown) })
type Link = typeof Link.Type
const decodeLink = Schema.decodeUnknownOption(Link)

/** The links of `error`'s cause chain under the error itself (its `cause`, that one's `cause`, …), at most five, each as its name, code and message, joined by ` <- `. */
export const causeChain = (error: HttpClientError.HttpClientError): string => {
  const said = (link: Link) => [link.name, link.code, link.message].flatMap((part) => Option.toArray(Option.fromUndefinedOr(part))).join(" ")
  const walk = (link: Option.Option<Link>, depth: number): ReadonlyArray<string> =>
    Option.match(Option.filter(link, () => depth < 5), { onNone: () => [], onSome: (each) => [said(each), ...walk(Option.flatMap(Option.fromUndefinedOr(each.cause), decodeLink), depth + 1)] })
  return walk(Option.flatMap(Option.fromUndefinedOr(error.cause), decodeLink), 0).join(" <- ")
}

/** The line the server logs for each request it answered. */
const ANSWERED = /^timestamp=\S+ level=INFO run=\S+ message="Sent HTTP response" /u

/**
 * Whether `output` (a chunk the server printed) says only that requests were answered: a wait's own read among them.
 * It is no change to read again on; taken as one, each read woke the next, about a thousand in one short wait, until
 * the host ran out of local ports.
 */
export const onlyAnswers = (output: string): boolean => {
  const lines = output.split("\n").filter((line) => line !== "")
  return lines.length > 0 && lines.every((line) => ANSWERED.test(line))
}

/**
 * `effect`'s fetches each on a socket of their own, never a kept one. The server (node:http in Bun) closes a kept
 * socket once it has idled about 6 s, and a scenario's wait ends on that bound (go-verify's `waitUntil`: its 5 s and
 * `until`'s last 1 s): a request sent in the same instant went out on the socket the server had just closed and was
 * reset before any answer (go-meters, fork a315cb00, 2026-12-07: ECONNRESET 0 ms after sending, 6002 ms after the last
 * answer). A prompt sent there may or may not have reached the server, so it can be neither trusted nor sent again; a
 * new loopback connection per request costs well under a millisecond and leaves no socket to go stale.
 */
export const freshSocket = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, FetchHttpClient.RequestInit, { keepalive: false })

/** An entry's plugin name: the last folder of its path. */
export const entryName = (entry: Entry): string => Option.getOrElse(Arr.last(packageOf(entry).split("/")), () => "")

const packageOf = (entry: Entry): string => Match.value(entry).pipe(Match.when(Match.string, (text) => text), Match.orElse((object) => object.package))
const optionsOf = (entry: Entry) => Match.value(entry).pipe(Match.when(Match.string, () => ({})), Match.orElse((object) => object.options))

/** Where a start's scratch parts are. */
export interface Places {
  readonly root: string
  readonly home: string
  readonly project: string
  readonly bin: string
  readonly logins: string
  readonly acp: string
  readonly logs: string
  /** The folder of the ledger store the start's plugins write: the root's own, or another start's to share its store. */
  readonly store: string
}

export const placesOf = (path: Path.Path, root: string, evidence: string, store: string = root): Places => ({
  root,
  store,
  home: path.join(root, "home"),
  project: path.join(root, "project"),
  bin: path.join(root, "bin"),
  logins: path.join(root, "agy-logins"),
  acp: path.join(root, "acp"),
  logs: evidence,
})

/** The agy command line a start gives the acp-agent plugin; absent leaves the plugin's own (`agy`, on no PATH here). */
const agyOptions = (knobs: Knobs, tree: string, bun: string): Record<string, Schema.Json> =>
  Match.value(knobs.agy).pipe(
    Match.when("absent", () => ({})),
    Match.orElse(() => ({ agy: [bun, `${tree}/opencode/scenarios/fake-agy.ts`] })),
  )

/** The ledger options of a start: the scratch store under its root, and the binary the knobs name. */
const ledgerOf = (places: Places, knobs: Knobs) => ({
  ...ledgerOptions(places.store, Match.value(knobs.ledger).pipe(Match.when("missing", () => MISSING_LEDGER_BINARY), Match.when("old", () => OLD_LEDGER_BINARY), Match.orElse(() => LEDGER_BINARY))),
  ...Option.match(Option.fromUndefinedOr(knobs.ledgerJournal), { onNone: () => ({}), onSome: (ledgerJournal) => ({ ledgerJournal }) }),
  ...Option.match(Option.fromUndefinedOr(knobs.ledgerRetryMs), { onNone: () => ({}), onSome: (ledgerRetryMs) => ({ ledgerRetryMs }) }),
})

/** The kernel's engine options of a start (`Knobs.kernel`): Bun for all, `psycho` and `worker` on psychoscript, or the tree's own. */
const kernelEngine = (knobs: Knobs): Record<string, Schema.Json> =>
  Match.value(knobs.kernel).pipe(
    Match.when("psycho-agent", () => ({ engine: "bun", engines: { [PSYCHO_AGENT]: "psychoscript", worker: "psychoscript" } })),
    Match.when("installed", () => ({})),
    Match.orElse(() => ({ engine: "bun", engines: {} })),
  )

/** The agent `Knobs.kernel` `psycho-agent` adds, whose sessions the kernel runs on psychoscript. */
export const PSYCHO_AGENT = "psycho"

const decodeAgents = Schema.decodeUnknownOption(Schema.Struct({ agents: Schema.Record(Schema.String, Schema.Json) }))

/** The config's agents with `added`, a primary agent of `description`. */
const withAgent = (config: typeof TreeConfig.Type, added: string, description: string) => ({
  agents: { ...Option.getOrElse(Option.map(decodeAgents(config), (each) => each.agents), () => ({})), [added]: { description, mode: "primary" } },
})

/** The config's agents with the ones a start adds (`Knobs.kernel` `psycho-agent`: `psycho`, a primary agent); none added, the config as it is. */
const agentsOf = (config: typeof TreeConfig.Type, knobs: Knobs): Record<string, Schema.Json> =>
  Match.value(knobs.kernel).pipe(
    Match.when("psycho-agent", () => withAgent(config, PSYCHO_AGENT, "The everyday agent, its kernel on psychoscript")),
    Match.orElse(() => ({})),
  )

/** The options a start sets on a plugin, over the tree's own. */
const overrides = (name: string, places: Places, knobs: Knobs, tree: string, bun: string): Record<string, Schema.Json> =>
  Match.value(name).pipe(
    Match.when("kernel", () => ({ waitMs: KERNEL_WAIT_MS, ...kernelEngine(knobs) })),
    Match.when("acp-agent", () => ({ logins: places.logins, dir: places.acp, bun, ...agyOptions(knobs, tree, bun) })),
    Match.when("wake", () => ({ backstop: "off" })),
    // Leaf is the fake that approves with notes; the acknowledgment's command is the tree's launcher.
    Match.when("leaf", () => ({ leaf: `${tree}/opencode/scenarios/fake-leaf-notes.sh`, bun, launcher: `${tree}/opencode/cmd/leaf/open.ts`, intervalMs: 500 })),
    // The ledger's plugins write and read a scratch store, never the host's: the binary's own, or none with `missing`.
    // The index trigger (mods/orchestrate/retention-index.ts `TRIGGER`): a scenario writes the entry it needs (kit.ts `publishIndex`).
    Match.when("orchestrate", () => ({ ...ledgerOf(places, knobs), indexTrigger: true, ...Option.match(Option.fromUndefinedOr(knobs.checkpoint), { onNone: () => ({}), onSome: (checkpoint) => ({ checkpoint: { ...checkpoint } }) }), ...Option.match(Option.fromUndefinedOr(knobs.queue), { onNone: () => ({}), onSome: (queue) => ({ queue }) }) })),
    Match.when("status", () => ledgerOf(places, knobs)),
    Match.when("memory", () =>
      Option.match(Option.fromUndefinedOr(knobs.retention), {
        onNone: () => ({}),
        onSome: (retention) =>
          Bool.match(retention, {
            onTrue: () => ({
              retention: true,
              retentionEveryMs: knobs.retentionEveryMs ?? RETENTION_EVERY_MS,
              retentionStartQuietMs: knobs.retentionStartQuietMs ?? 0,
              retentionTrees: knobs.retentionTrees ?? 1,
              // The pass trigger (cmd/memory/retention.ts `TRIGGER`): a scenario fires the pass it needs (kit.ts `firePass`).
              retentionTrigger: true,
              ...Option.match(Option.fromNullishOr(knobs.retentionDays), { onNone: () => ({}), onSome: (retentionDays) => ({ retentionDays }) }),
            }),
            onFalse: () => ({ retention: false }),
          }),
      }),
    ),
    // The scratch has no Claude login: `anthropic` here is the scripted model (`SIM_OPUS`), placed unpooled.
    // With `goUsage`, `opencode-go` is paced on the fake OpenCode Go endpoint (Server.go), never on opencode.ai.
    // With `chatgptUsage`, `openai` is paced on a scenario's fake ChatGPT endpoint, never on chatgpt.com.
    // With neither there is no login to read, so no sweep runs: each location's copy would find this host's Antigravity
    // profile missing a second after it opened, and the second to find it would leave its "needs a sign-in again" notice
    // on the newest root, which is then no longer quiet (retention-no-origin, 2026-12-31).
    Match.when("pool", () => {
      const paced = [
        ...Option.toArray(Option.map(Option.fromUndefinedOr(knobs.goUsage), (url) => ["opencode-go", url] as const)),
        ...Option.toArray(Option.map(Option.fromUndefinedOr(knobs.chatgptUsage), (url) => ["openai", url] as const)),
      ]
      return {
        providers: {},
        ...Bool.match(paced.length === 0, {
          onTrue: () => ({ sweepMinutes: 0 }),
          onFalse: () => ({ paced: Object.fromEntries(paced.map(([pool]) => [pool, pool])), usageURLs: Object.fromEntries(paced), resets: false }),
        }),
      }
    }),
    Match.orElse(() => ({})),
  )

/** The fixture plugin of `Knobs.heldCall`, in the plugin tree: no installed config names it. */
const HELD_CALL = "opencode/cmd/kernel/fixtures/held-call"

/** The tree's server config as a start writes it: without the left-out plugins, with the scratch's options and fixture (`entries`: the tree's own alone). */
export const serverConfig = (text: string, places: Places, knobs: Knobs, tree: string, bun: string) =>
  Effect.map(Schema.decodeUnknownEffect(TreeConfig)(text), (config) => {
    const kept = config.plugins.filter((entry) => !LEFT_OUT.some((name) => entryName(entry) === name))
    const plugins = kept.map((entry): Entry => {
      const extra = overrides(entryName(entry), places, knobs, tree, bun)
      if (Object.keys(extra).length === 0) return entry
      return { package: packageOf(entry), options: { ...optionsOf(entry), ...extra } }
    })
    const fixtures = Arr.filter([`${tree}/${HELD_CALL}`], () => knobs.heldCall === true)
    return { config: { ...config, plugins: [...plugins, ...fixtures], ...agentsOf(config, knobs) }, entries: plugins.filter((entry) => !packageOf(entry).startsWith("-")).length }
  })

/**
 * The scratch project's config: the scripted model under two providers, one with a short cache, and as an Opus under
 * `anthropic`, the only model orchestrate lets a verifier run on.
 */
const projectConfig = (modelPort: number) => {
  const model = { name: "Sim", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 1000000, output: 16000 } }
  const provider = (cache: Record<string, Schema.Json>) => ({
    name: "Sim",
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "fixture-only", ...cache },
    models: { "sim-model": model },
  })
  return {
    model: "sim/sim-model",
    enabled_providers: ["sim", "simshort", "anthropic", "opencode-go"],
    // A project's own experimental block (a key the fork ignores): it keeps the global config's subagent depth (the fork
    // merges experimental key by key), as an owner's project block does on the host (scenarios/kept/subagent-chain.ts).
    experimental: { codemode_vm: true },
    permissions: ["execute", "read", "subagent", "edit", "question", "webfetch"].map((action) => ({ action, resource: "*", effect: "allow" })),
    providers: {
      sim: provider({}),
      simshort: provider({ cache: { ttl: SHORT_TTL } }),
      anthropic: { ...provider({}), name: "Sim as Opus", models: { [SIM_OPUS]: model } },
      "opencode-go": { ...provider({}), name: "Sim as OpenCode Go", models: { [GO_FLASH]: model } },
    },
  }
}

/** The server's whole environment: no variable of the caller's reaches it. */
const serverEnv = (places: Places, password: string, knobs: Knobs, proxy: number) => ({
  HOME: places.home,
  XDG_CONFIG_HOME: `${places.home}/.config`,
  XDG_DATA_HOME: `${places.home}/.local/share`,
  XDG_STATE_HOME: `${places.home}/.local/state`,
  XDG_CACHE_HOME: `${places.home}/.cache`,
  TMPDIR: `${places.root}/tmp`,
  PATH: `${places.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
  LANG: "en_US.UTF-8",
  OPENCODE_SERVER_PASSWORD: password,
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  // Every log line on the server's stderr as well, as it is logged: the start's output is captured (each chunk a signal
  // `until` wakes on), while the log file is written in batches a second apart, and Bun's file watch reports no append
  // to an open file on macOS (only its first write), so a line there wakes no wait. `readLogs` reads each line once.
  OPENCODE_PRINT_LOGS: "1",
  // Session search on unless a knob turns it off, as the owner's hosts run it with SESSION_SEARCH
  // (mods/update/filestore/launcher.ts): the index builds in the scratch store and memory offers sessions_search and
  // sessions_read (scenarios/kept/recall.ts, recall-switch.ts). The list is the launcher's own, side threads in it.
  OPENCODE_FLAGS: launcherFlags(knobs.sessionSearch).join(","),
  HTTPS_PROXY: `http://127.0.0.1:${proxy}`,
  HTTP_PROXY: `http://127.0.0.1:${proxy}`,
  NO_PROXY: "127.0.0.1,localhost",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "scratch",
  GIT_AUTHOR_EMAIL: "scratch@invalid",
  GIT_COMMITTER_NAME: "scratch",
  GIT_COMMITTER_EMAIL: "scratch@invalid",
  BUN_INSTALL_CACHE_DIR: `${places.root}/bun-cache`,
  ...Match.value(knobs.agy).pipe(Match.when("old", () => ({ FAKE_AGY_OLD: "1" })), Match.orElse(() => ({}))),
  ...Match.value(knobs.usage).pipe(Match.when("fails", () => ({ FAKE_AGY_USAGE_FAILS: "1" })), Match.when("hangs", () => ({ FAKE_AGY_USAGE_HANGS: "1" })), Match.orElse(() => ({}))),
  // Each fake agy start, with its pid (scenarios/fake-agy-log.ts), in the scratch home.
  FAKE_AGY_LOG: `${places.home}/fake-agy.log`,
})

/** The process daemon's handoff as the running server answers it: the ticket the next start takes, or none. */
const HandoffAnswer = Schema.fromJsonString(Schema.Struct({ handoff: Schema.NullOr(Schema.Json) }))

/** One request to the Flash model: when, the status it was answered with, its body. */
export interface GoTurn {
  readonly at: number
  readonly status: number
  readonly body: string
}

/** The fake OpenCode Go beside the scripted model: its usage endpoint, its Flash turns, and the refusals asked of it. */
interface GoSide {
  readonly usage: ReturnType<typeof fakeGo>
  readonly turns: Ref.Ref<ReadonlyArray<GoTurn>>
  readonly refusals: Ref.Ref<ReadonlyArray<(body: string) => boolean>>
}

/**
 * A word a tool's output carries to fail the turn it is in: the scripted model answers the next request holding it
 * with a provider error the host does not retry (400), so the turn fails as a provider's refusal fails it. A
 * subagent's report that quotes it (a parent's request) is answered as usual.
 */
export const PROVIDER_FAIL = "PROVIDER_FAIL_NEXT"
const failsTurn = (body: string) => body.includes(PROVIDER_FAIL) && !/background-result kind=\\*"subagent/.test(body)

/** How many of the model's latest request bodies a run keeps for its scenarios to read (`Server.requests`). */
const KEPT_REQUESTS = 400

/** The scripted model's answer to one chat request; its body is kept, the newest KEPT_REQUESTS of them. A usage read goes to the fake Go endpoint. */
const model = (served: Ref.Ref<number>, bodies: Ref.Ref<ReadonlyArray<string>>, go: GoSide, asked: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.url.startsWith(USAGE_PATH)) {
      const authorization = Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => "")
      const answer = yield* go.usage.serve({ path: USAGE_PATH, method: request.method, authorization }, yield* Clock.currentTimeMillis)
      return HttpServerResponse.fromWeb(yield* Effect.as(asked, answer))
    }
    if (!request.url.endsWith("/chat/completions")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* request.text
    yield* Ref.update(bodies, (kept) => [...kept, body].slice(-KEPT_REQUESTS))
    const flash = body.includes(`"model":"${GO_FLASH}"`)
    const refusal = yield* Ref.modify(go.refusals, (asked) => Match.value(Arr.findFirstIndex(asked, (when) => flash && when(body))).pipe(
      Match.tag("Some", ({ value }) => [true, Arr.remove(asked, value)] as const),
      Match.orElse(() => [false, asked] as const),
    ))
    const at = yield* Clock.currentTimeMillis
    if (flash) yield* Ref.update(go.turns, (kept) => [...kept, { at, status: Match.value(refusal).pipe(Match.when(true, () => 429), Match.orElse(() => 200)), body }].slice(-KEPT_REQUESTS))
    if (refusal)
      return yield* HttpServerResponse.json({ error: { message: "Rate limit exceeded", type: "rate_limit_error", code: "rate_limited" } }, { status: 429, headers: { "retry-after": "5" } })
    if (failsTurn(body))
      return yield* HttpServerResponse.json({ error: { message: "Scripted failure", type: "invalid_request_error", code: "scripted_failure" } }, { status: 400 })
    const count = yield* Ref.updateAndGet(served, (n) => n + 1)
    return HttpServerResponse.text(chatResponse(body, `scn${count}`).join(""), { contentType: "text/event-stream" })
  }).pipe(Effect.orDie)

/** A loopback listener on `port` (0: whichever the OS gives), for the caller's scope. */
export const listenerAt = (port: number) => Layer.build(BunHttpServer.layer({ hostname: "127.0.0.1", port }))

/** A loopback listener of its own on a free port, for the caller's scope. */
export const listener = listenerAt(0)

export const portOf = (server: { readonly address: Parameters<typeof HttpServer.formatAddress>[0] }) => Number(HttpServer.formatAddress(server.address).split(":").at(-1))

/**
 * Starts the scripted model on `port` (a port the run holds) in the caller's scope; answers its port and the request
 * bodies it was sent. Each usage read of the fake Go it answers runs `asked` (the runner's change signal, so a wait on
 * `go.reads` wakes).
 */
export const modelServerOn = (port: number, asked: Effect.Effect<void> = Effect.void) => Effect.gen(function* () {
  const served = yield* Ref.make(0)
  const bodies = yield* Ref.make<ReadonlyArray<string>>([])
  const go: GoSide = { usage: fakeGo(), turns: yield* Ref.make<ReadonlyArray<GoTurn>>([]), refusals: yield* Ref.make<ReadonlyArray<(body: string) => boolean>>([]) }
  const services = yield* listenerAt(port)
  yield* HttpServer.serveEffect(model(served, bodies, go, asked)).pipe(Effect.provideContext(services))
  return {
    port: portOf(Context.get(services, HttpServer.HttpServer)),
    requests: Ref.get(bodies),
    go: {
      url: `http://127.0.0.1:${port}${USAGE_PATH}`,
      set: (window: FakeGoWindow) => Effect.sync(() => { go.usage.accounts.set(SYNTHETIC_KEY, window) }),
      reads: Effect.sync(() => [...go.usage.reads]),
      mode: (mode: FakeGoMode) => Effect.sync(() => { go.usage.meter.mode = mode }),
      unknown: Effect.sync(() => go.usage.unknown.length),
      turns: Ref.get(go.turns),
      refuseOnce: (when: (body: string) => boolean) => Ref.update(go.refusals, (asked) => [...asked, when]),
    },
  }
})

/**
 * The refusing proxy a start's HTTP_PROXY and HTTPS_PROXY name: it answers every request 403 (a CONNECT for HTTPS
 * included) and keeps its first line, so a request that would have left for a provider is seen, never sent.
 */
export const refusingProxyOn = (port: number) => Effect.gen(function* () {
  const seen = yield* Ref.make<ReadonlyArray<string>>([])
  const services = yield* listenerAt(port)
  const refuse = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    yield* Ref.update(seen, (kept) => [...kept, `${request.method} ${request.url}`])
    return HttpServerResponse.text("refused by the scenario proxy", { status: 403 })
  })
  yield* HttpServer.serveEffect(refuse).pipe(Effect.provideContext(services))
  return { port: portOf(Context.get(services, HttpServer.HttpServer)), seen: Ref.get(seen) }
})

/** The scripted model on a free port of its own, for the caller's scope. */
export const modelServer = modelServerOn(0)

/** The refusing proxy on a free port of its own, for the caller's scope. */
export const refusingProxy = refusingProxyOn(0)

/**
 * The run's register of the loopback ports its starts hold, made once by the run (main.ts): a port is held here before
 * any server binds it and let go when the start that holds it ends (its server stopped, every restart done), so two
 * starts of one run never plan one port and a number a finished start held is free for the next start. A start that
 * came up on a number the OS handed back would otherwise be refused it ("port N is held by another start of this run",
 * retention-no-origin and ledger-retention, 2026-12-07).
 */
export type Ports = Ref.Ref<ReadonlySet<number>>

/** `port` is one another live start of this run already holds: `freePort` asks the OS for another number. */
export class PortTaken extends Data.TaggedError("PortTaken")<{ readonly port: number }> {}

/** Holds `port` for the run until the caller's scope ends: the start, and every restart of it, keeps that number. */
export const hold = (ports: Ports, port: number): Effect.Effect<void, PortTaken, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.flatMap(Ref.modify(ports, (held) => [held.has(port), new Set([...held, port])] as const), (taken) => Bool.match(taken, { onTrue: () => Effect.fail(new PortTaken({ port })), onFalse: () => Effect.void })),
    () => Ref.update(ports, (held) => new Set([...held].filter((each) => each !== port))),
  )

/** How often `freePort` asks the OS for another number: one this run holds is not free, and nothing waits on it. */
const PORT_ATTEMPTS = 10

/**
 * A free loopback port (never 8240) no other live start of this run holds, held for the caller's scope: a listener on
 * port 0 tells it, and lets it go, before anything binds it. A number another start already holds is not free, so the
 * next pick asks the OS again; a number held through all the picks is named, never slept on.
 */
export const freePort = (ports: Ports): Effect.Effect<number, ScenarioFailed, Scope.Scope> =>
  Effect.suspend(() =>
    Effect.scoped(Effect.gen(function* () {
      const services = yield* listener
      return portOf(Context.get(services, HttpServer.HttpServer))
    })).pipe(
      Effect.flatMap((port) => Bool.match(port === 8240, { onTrue: () => Effect.fail(new PortTaken({ port })), onFalse: () => Effect.as(hold(ports, port), port) })),
      Effect.retry({ times: PORT_ATTEMPTS, while: (failure) => failure instanceof PortTaken }),
    ),
  ).pipe(
    Effect.mapError((failure) => Match.value(failure).pipe(
      Match.when(Match.instanceOf(PortTaken), (taken) => new ScenarioFailed({ step: "port", reason: `port ${taken.port} is held by another start of this run` })),
      Match.orElse((other) => new ScenarioFailed({ step: "port", reason: String(other) })),
    )),
  )

/** Runs a command to its end; fails naming the step on a non-zero exit. */
export const exec = (step: string, command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd: options.cwd, env: options.env, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds" }))
    const [out, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    if (code !== 0) return yield* new ScenarioFailed({ step, reason: `${command} ${args.join(" ")} exit ${code}: ${out.slice(-1500)}` })
    return out
  }).pipe(Effect.scoped, Effect.mapError(failed(step)))

/**
 * The start's config as an unbound build takes it: the document the start writes beside its link (`opencode.json`) and
 * the tree's `cli.json` text, as the delivered binding would load them.
 */
const configEnv = (places: Places) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${places.bin}/opencode.plugins/config/cli.json`)).pipe(
    Effect.map((cli) => ({ OPENCODE_CONFIG: `${places.bin}/opencode.plugins/config/opencode.json`, OPENCODE_CLI_CONFIG_CONTENT: cli })),
    Effect.mapError(failed("server config")),
  )

/**
 * Where the cached build unpacks its native libraries (Bun writes each embedded `.dylib`/`.node` to its temp folder,
 * named by content): one folder beside the build, shared by every start of it, so a start writes no new library file
 * for macOS to check, after the first.
 */
const nativeDirOf = (built: Built) => `${built.binary}.native`

/** The pty helper the pair cache keeps beside a build (scenarios/runner/pair.ts; a build of recipe 2 on). */
export const ptyOf = (binary: string) => `${binary}-pty`

/** The ripgrep the build embeds, kept beside the build in the pair cache (pair.ts): `<build>-rg`. */
export const rgOf = (binary: string) => `${binary}-rg`

/**
 * The kept pty helper, when there, as the start's OPENCODE_PTY_BIN: else the build writes its embedded copy into the
 * start's home, a new executable each start.
 */
const ptyEnv = (built: Built) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(ptyOf(built.binary))).pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((there): Record<string, string> => Bool.match(there, { onTrue: () => ({ OPENCODE_PTY_BIN: ptyOf(built.binary) }), onFalse: () => ({}) })),
  )

/** The scratch home and project, once per run, before the server's first start. */
const prepare = Effect.fn("scenarios.prepare")(function* (places: Places, built: Built, modelPort: number, work: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.forEach([places.home, places.project, places.bin, places.acp, `${places.root}/tmp`, `${places.root}/bun-cache`], (dir) => fs.makeDirectory(dir, { recursive: true }), { discard: true })
  yield* fs.symlink(built.bun, `${places.bin}/bun`)
  yield* Effect.forEach(Option.toArray(work), (binary) => fs.symlink(binary, `${places.bin}/work`), { discard: true })
  yield* Effect.forEach(["ssh", "tailscale"], (name) => fs.symlink("/usr/bin/false", `${places.bin}/${name}`), { discard: true })
  // The cached build itself, by a link: a copy is a new executable, which macOS checks (Gatekeeper, a dialog on the
  // owner's screen) on its first run. The cached build has no tree beside it, so it is unbound (the fork's
  // packages/cli/src/adjacent-config.ts) and takes its config from OPENCODE_CONFIG and OPENCODE_CLI_CONFIG_CONTENT,
  // loaded where an adjacent binding would be (`configEnv`).
  yield* fs.symlink(built.binary, `${places.bin}/opencode`)
  // The kept ripgrep, by a link, as `rg` on the start's PATH: a build that embeds one (upstream #66856) copies it into
  // the start's home when no rg is on PATH, a new executable each run. A build that embeds none has none kept.
  const rg = rgOf(built.binary)
  const kept = yield* fs.exists(rg).pipe(Effect.orElseSucceed(() => false))
  yield* Effect.when(fs.symlink(rg, `${places.bin}/rg`), Effect.succeed(kept))
  yield* fs.makeDirectory(nativeDirOf(built), { recursive: true })
  yield* fs.makeDirectory(`${places.bin}/opencode.plugins/config`, { recursive: true })
  yield* fs.copyFile(`${built.tree}/config/cli.json`, `${places.bin}/opencode.plugins/config/cli.json`)
  yield* fs.writeFileString(`${places.project}/opencode.json`, `${encodeJson(projectConfig(modelPort))}\n`)
  // The global config as daily writes it on a from-scratch host (scripts/daily.ts `hostServer`, pinned in
  // mods/update/filestore/stage.test.ts A2): the subagent depth, unbounded so only the pool bounds a tree.
  yield* fs.makeDirectory(`${places.home}/.config/opencode`, { recursive: true })
  yield* fs.writeFileString(`${places.home}/.config/opencode/opencode.json`, `${encodeJson({ autoupdate: false, experimental: { subagent_depth: "unbounded" } })}\n`)
  yield* fs.writeFileString(`${places.project}/README.md`, "# scratch project\n")
  const env = serverEnv(places, "", DEFAULT_KNOBS, 9)
  yield* exec("project", "git", ["init", "-q", "-b", "main"], { cwd: places.project, env })
  yield* exec("project", "git", ["add", "-A"], { cwd: places.project, env })
  yield* exec("project", "git", ["commit", "-qm", "init"], { cwd: places.project, env })
}, Effect.mapError(failed("prepare")))

/** The agy logins folder for `knobs`: one login, `main` (signed in as the fake agy keeps it: a marker in its gemini dir), or none. */
const writeLogins = Effect.fn("scenarios.writeLogins")(function* (places: Places, knobs: Knobs) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(places.logins, { recursive: true, force: true })
  yield* fs.makeDirectory(places.logins, { recursive: true, mode: 0o700 })
  if (knobs.login === "none") return
  const marker = `${places.logins}/${knobs.label ?? "main"}/.gemini/antigravity-cli`
  yield* fs.makeDirectory(marker, { recursive: true })
  if (knobs.login === "signed-in") yield* fs.writeFileString(`${marker}/fake-agy-signed-in`, "")
}, Effect.mapError(failed("logins")))

/** Every log line the server wrote: its captured output and the files in its log folder. */
/** A log line's run id (the fork's packages/util/src/observability/logging.ts formatter: `run=<id>`). */
const RUN = /^timestamp=\S+ level=\S+ run=(\S+) /gm
const RUN_OF = /^timestamp=\S+ level=\S+ run=(\S+) /

const readLogs = (places: Places) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const folder = `${places.home}/.local/share/opencode/log`
    // The log files alone, not what else lands there (the stall plugin's profiles): a reader that slices by length
    // needs the server's own log last.
    const named = (yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))).filter((name) => name.endsWith(".log"))
    const own = (yield* fs.readDirectory(places.logs).pipe(Effect.orElseSucceed(() => []))).filter((name) => name.startsWith("server-")).map((name) => `${places.logs}/${name}`)
    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
    const printed = yield* Effect.forEach(own, read)
    // The server's runs print each line (OPENCODE_PRINT_LOGS) as well as filing it: a filed line of a run that prints
    // is left out, so each line is read once; another process's lines (a CLI the server starts) come from the files.
    const runs = new Set([...printed.join("\n").matchAll(RUN)].map((match) => match[1] ?? ""))
    const filed = yield* Effect.forEach(named.map((name) => `${folder}/${name}`), read)
    const others = filed.map((text) => text.split("\n").filter((line) => !runs.has(RUN_OF.exec(line)?.[1] ?? "")).join("\n"))
    return [...printed, ...others].join("\n")
  })

/** Starts the build once and serves the scenarios; the run's scope stops it. */
export const startServer = Effect.fn("scenarios.startServer")(function* (built: Built, places: Places, work: Option.Option<string>, ports: Ports, signal: Effect.Effect<void>) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const client = yield* HttpClient.HttpClient
  const outer = yield* Effect.scope
  // Every port this start needs is held by the run before any server binds it, and let go with this start's scope (the
  // server stopped, every restart done): the model's, the refusing proxy's and the server's own.
  const modelPort = yield* freePort(ports)
  const proxyPort = yield* freePort(ports)
  const port = yield* freePort(ports)
  const scripted = yield* modelServerOn(modelPort, signal).pipe(Effect.mapError(failed("model")))
  const proxy = yield* refusingProxyOn(proxyPort).pipe(Effect.mapError(failed("proxy")))
  yield* prepare(places, built, modelPort, work)
  const password = Base64.encode(`scratch-${port}-${modelPort}`)
  const auth = `Basic ${Base64.encode(`opencode:${password}`)}`
  const treeText = yield* fs.readFileString(`${built.tree}/config/opencode.json`).pipe(Effect.mapError(failed("tree config")))
  const knobsRef = yield* Ref.make(DEFAULT_KNOBS)
  const live = yield* Ref.make<Option.Option<{ readonly scope: Scope.Closeable; readonly pid: number; readonly exited: Effect.Effect<void> }>>(Option.none())
  const starts = yield* Ref.make(0)
  // The process daemon's handoff the next start takes (`OPENCODE_PTY_HANDOFF`), once.
  const handoff = yield* Ref.make(Option.none<string>())
  const entries = yield* Ref.make(0)
  // When this server last answered a request (0: never): how long the client's kept sockets sat idle before a failure.
  const answered = yield* Ref.make(0)

  /**
   * A request that failed below HTTP, said whole: the error, its own cause (the fetch error's name, code and message),
   * how long after the server's last answer it was sent and how long it took to fail, and the loopback sockets of this
   * client and the live server on the port at that moment (lsof: which pairs are open, which the server has closed).
   */
  const transportNote = (error: HttpClientError.HttpClientError, sent: number) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const last = yield* Ref.get(answered)
      const pids = [process.pid, ...Option.toArray(Option.map(yield* Ref.get(live), (each) => each.pid))]
      const sockets = yield* exec("lsof", "/usr/sbin/lsof", ["-nP", "-a", "-p", pids.join(","), `-iTCP@127.0.0.1:${port}`], { cwd: places.root, env: {} }).pipe(
        Effect.map((out) => out.trim().split("\n").slice(1).map((line) => line.replace(/\s+/gu, " ")).join("; ")),
        Effect.orElseSucceed(() => "none listed"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      )
      const idle = Bool.match(last === 0, { onTrue: () => "no answer before it", onFalse: () => `${sent - last} ms after the server's last answer` })
      return `${error.message}; cause: ${causeChain(error)}; sent ${idle}, failed ${now - sent} ms after it was sent (pids: client, then server: ${pids.join(", ")}); sockets on :${port}: ${sockets}`
    })

  const request = (method: "GET" | "POST" | "PATCH", route: string, body: Option.Option<Schema.Json>, directory: string = places.project) =>
    Effect.gen(function* () {
      const base = HttpClientRequest.make(method)(`http://127.0.0.1:${port}${route}`).pipe(
        HttpClientRequest.setHeaders({ authorization: auth, "x-opencode-directory": encodeURIComponent(directory), "content-type": "application/json" }),
      )
      const ask = Option.match(body, { onNone: () => base, onSome: (json) => HttpClientRequest.bodyText(base, encodeJson(json), "application/json") })
      const sent = yield* Clock.currentTimeMillis
      const response = yield* freshSocket(client.execute(ask)).pipe(Effect.timeout("20 seconds"), Effect.catchTag("HttpClientError", (error) => Effect.flatMap(transportNote(error, sent), (note) => Effect.fail(new Stopped({ reason: note })))))
      const text = yield* response.text
      yield* Ref.set(answered, yield* Clock.currentTimeMillis)
      if (response.status >= 300) return yield* new Stopped({ reason: `${route.split("?")[0]} HTTP ${response.status} ${text.slice(0, 300)}` })
      return text
    }).pipe(Effect.mapError(failed(`${method} ${route.split("?")[0]}`)))

  /**
   * Ready: the plugin list answers with every tree plugin settled (active or failed). It is asked on each sign of the
   * start's progress, a line of its output or a file written in its home (its log among them), never on a timer.
   */
  const ready = (want: number, directory: string, progress: PubSub.PubSub<true>) =>
    Effect.gen(function* () {
      const moved = yield* PubSub.subscribe(progress)
      // Once the server answers, its event stream is a sign too: a plugin that settles sends `plugin.updated`, which no
      // log line or file need follow. Joined once, before the next ask, so no settle falls between the two.
      const joined = yield* Ref.make(false)
      const last = yield* Ref.make("none (some plugin had not settled)")
      const join = Effect.when(
        Effect.gen(function* () {
          const ask = HttpClientRequest.get(`http://127.0.0.1:${port}/api/event`).pipe(HttpClientRequest.setHeaders({ authorization: auth, "x-opencode-directory": encodeURIComponent(directory), accept: "text/event-stream" }))
          const response = yield* client.execute(ask)
          yield* Effect.forkScoped(response.stream.pipe(Stream.runForEach(() => PubSub.publish(progress, true)), Effect.ignore))
        }).pipe(Effect.ignore),
        Ref.modify(joined, (was) => [!was, true] as const),
      )
      const settled = request("GET", "/api/plugin", Option.none(), directory).pipe(
        Effect.tapError((failure) => Ref.set(last, failure.reason)),
        Effect.tap(() => join),
        Effect.flatMap((text) => Schema.decodeUnknownEffect(Plugins)(text).pipe(Effect.mapError(failed("plugins")))),
        Effect.map((plugins) => plugins.data.filter((each) => each.id.startsWith("dotfiles-opencode.")).length >= want && plugins.data.every((each) => ["active", "failed"].includes(each.state.status))),
        Effect.orElseSucceed(() => false),
      )
      const loop: Effect.Effect<void, never, Scope.Scope> = Effect.flatMap(settled, (done) => Effect.suspend(() => Bool.match(done, { onTrue: () => Effect.void, onFalse: () => PubSub.take(moved).pipe(Effect.andThen(loop)) })))
      yield* loop.pipe(Effect.timeoutOrElse({ duration: "120 seconds", orElse: () => Effect.flatMap(Ref.get(last), (met) => Effect.fail(new ScenarioFailed({ step: "ready", reason: `the server was not ready within 120 s; its last failed ask: ${met}` }))) }))
    }).pipe(Effect.scoped)

  /**
   * The server's event stream (`/api/event`), each chunk a signal: what a scenario's `until` wakes on to read again,
   * in place of a timer. It ends with the start's scope.
   */
  const events = Effect.gen(function* () {
    const ask = HttpClientRequest.get(`http://127.0.0.1:${port}/api/event`).pipe(HttpClientRequest.setHeaders({ authorization: auth, "x-opencode-directory": encodeURIComponent(places.project), accept: "text/event-stream" }))
    const response = yield* client.execute(ask)
    yield* response.stream.pipe(Stream.runForEach(() => signal))
  }).pipe(Effect.ignore)

  const start = (knobs: Knobs) =>
    Effect.gen(function* () {
      const written = yield* serverConfig(treeText, places, knobs, built.tree, built.bun).pipe(Effect.mapError(failed("server config")))
      yield* fs.writeFileString(`${places.bin}/opencode.plugins/config/opencode.json`, `${encodeJson(written.config)}\n`).pipe(Effect.mapError(failed("server config")))
      yield* writeLogins(places, knobs)
      const n = yield* Ref.updateAndGet(starts, (count) => count + 1)
      const scope = yield* Scope.fork(outer)
      const env = { ...serverEnv(places, password, knobs, proxy.port), ...(yield* configEnv(places)), BUN_TMPDIR: nativeDirOf(built), ...(yield* ptyEnv(built)) }
      // The managed service reads its password from its own config, never the environment: the scratch one is set there.
      if (knobs.service === true) yield* exec("service password", `${places.bin}/opencode`, ["service", "set", "password", password], { cwd: places.root, env }).pipe(Effect.mapError(failed("service password")))
      const taken = yield* Ref.getAndSet(handoff, Option.none())
      const command = ChildProcess.make(`${places.bin}/opencode`, ["serve", ...Bool.match(knobs.service === true, { onFalse: () => [], onTrue: () => ["--service"] }), "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: residentOf(places, knobs),
        env: { ...env, ...Option.match(taken, { onNone: () => ({}), onSome: (ticket) => ({ OPENCODE_PTY_HANDOFF: ticket }) }) },
        extendEnv: false,
        stdin: "ignore",
        forceKillAfter: "5 seconds",
      })
      const progress = yield* PubSub.sliding<true>(1)
      const moved = PubSub.publish(progress, true).pipe(Effect.andThen(signal))
      yield* fs.makeDirectory(places.home, { recursive: true }).pipe(Effect.ignore)
      yield* fs.watch(places.home, { recursive: true }).pipe(Stream.runForEach(() => moved), Effect.ignore, Effect.forkIn(scope))
      const handle = yield* spawner.spawn(command).pipe(Scope.provide(scope), Effect.mapError(failed("serve")))
      const printed = yield* fs.open(`${places.logs}/server-${n}.log`, { flag: "w" }).pipe(Scope.provide(scope), Effect.mapError(failed("server log")))
      // Kept, then a sign: a wait that reads the logs on it finds the line there.
      yield* handle.all.pipe(
        Stream.runForEach((chunk) => printed.writeAll(chunk).pipe(Effect.andThen(Bool.match(onlyAnswers(new TextDecoder().decode(chunk)), { onTrue: () => Effect.void, onFalse: () => moved })))),
        Effect.ignore,
        Effect.forkIn(scope),
      )
      // The process's exit, awaited once and shared: a stop or a kill waits on it instead of looking again and again. How
      // it ended is kept beside the start's log (`server-<n>.exit`: `exit <code>`, or `signal <name>` for a process a
      // signal ended, which the spawner answers as a failure), so a server that ends on its own, mid-prompt and silent,
      // says how it ended.
      const ending = handle.exitCode.pipe(
        Effect.map((code) => `exit ${code}`),
        Effect.catch((failure) => Effect.succeed(Option.getOrElse(Option.map(Option.fromNullishOr(/signal: '(\w+)'/u.exec(`${String(failure)} ${String(failure.cause)}`)), (found) => `signal ${found[1]}`), () => `failed ${String(failure).slice(0, 300)}`))),
      )
      const exited = yield* Effect.cached(
        ending.pipe(Effect.flatMap((how) => fs.writeFileString(`${places.logs}/server-${n}.exit`, `pid ${handle.pid} ${how}\n`)), Effect.ignore),
      )
      yield* Effect.forkIn(exited, scope)
      yield* Ref.set(live, Option.some({ scope, pid: handle.pid, exited }))
      yield* Ref.set(knobsRef, knobs)
      yield* Ref.set(entries, written.entries)
      yield* ready(written.entries - 1, residentOf(places, knobs), progress)
      yield* events.pipe(Effect.forkIn(scope))
    })

  /** SIGTERM to the server alone, as a service stop sends; its group goes when the scope closes. */
  const stop = Effect.gen(function* () {
    const current = yield* Ref.getAndSet(live, Option.none())
    yield* Effect.forEach(Option.toArray(current), (each) =>
      Effect.gen(function* () {
        yield* exec("stop", "/bin/kill", ["-TERM", String(each.pid)], { cwd: places.root, env: {} }).pipe(Effect.ignore)
        yield* each.exited.pipe(Effect.timeoutOption("10 seconds"))
        yield* Scope.close(each.scope, Exit.void)
      }), { discard: true })
  })
  yield* Effect.addFinalizer(() => stop)
  yield* start(DEFAULT_KNOBS)
  const server: Server = {
    project: places.project,
    home: places.home,
    ledgerDir: places.store,
    tree: built.tree,
    entries: yield* Ref.get(entries),
    logs: readLogs(places).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    knobs: Ref.get(knobsRef),
    pid: Effect.map(Ref.get(live), (current) => Option.getOrElse(Option.map(current, (each) => each.pid), () => 0)),
    restart: (knobs, whileStopped = Effect.void) => stop.pipe(Effect.andThen(whileStopped), Effect.andThen(start(knobs)), Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    handOff: (knobs) =>
      Effect.gen(function* () {
        const answer = yield* request("POST", "/api/experimental/persistent-pty/handoff", Option.some({}))
        const ticket = yield* Schema.decodeUnknownEffect(HandoffAnswer)(answer).pipe(Effect.mapError(failed("handoff")))
        yield* Ref.set(handoff, Option.map(Option.fromNullishOr(ticket.handoff), (each) => encodeJson(each)))
        yield* stop
        yield* start(knobs)
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    get: (route) => request("GET", route, Option.none()),
    getIn: (route, directory) => request("GET", route, Option.none(), directory),
    post: (route, body) => request("POST", route, Option.some(body)),
    patch: (route, body) => request("PATCH", route, Option.some(body)),
    postAt: (directory, route, body) => request("POST", route, Option.some(body), directory),
    kill: (signal) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(live)
        yield* Effect.forEach(Option.toArray(current), (each) =>
          exec("kill", "/bin/kill", [`-${signal}`, String(each.pid)], { cwd: places.root, env: {} }).pipe(
            Effect.andThen(each.exited.pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail("still running") }))),
            Effect.asVoid,
            Effect.mapError(() => new ScenarioFailed({ step: "kill", reason: `the server ${each.pid} did not exit on SIG${signal}` })),
          ), { discard: true })
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    exited: Effect.flatMap(Ref.get(live), (current) => Option.match(current, { onNone: () => Effect.void, onSome: (each) => each.exited })),
    requests: scripted.requests,
    ports: { server: port, model: modelPort, proxy: proxy.port },
    authorization: auth,
    proxied: proxy.seen,
    go: scripted.go,
  }
  return server
})
