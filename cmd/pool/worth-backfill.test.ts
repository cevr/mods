// Tests for cmd/pool/worth-backfill.ts: runs ONLY on temporary opencode.db
// and spends.db files generated inside each test's own scoped temp directory.
// Never opens, reads or copies any existing host database, auth store or pool state.
import { Database } from "bun:sqlite"
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import * as HostSpends from "@dotfiles/opencode-pool/opencode/spend-store"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { AccountId, ADMITTED, NO_RESETS, type Provider, ProviderId, recordsOf, rolling, type Spend, type Usage, UsageRecord } from "@dotfiles/opencode-pool/provider/domain"
import { PoolProvider, Providers, SpendStore } from "@dotfiles/opencode-pool/provider/service"
import type { StoredMessage } from "@dotfiles/opencode-pool/provider/worth"
import { type Args, argsOf, backfillMessages, cliLayer, formatLine, loadMessages, runCli, spendAndUsageLayer } from "./worth-backfill.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = 100 * DAY
const FIVE_HOURS = rolling(300)
const SEVEN_DAYS = rolling(10_080)

const PLUGIN_ID = "dotfiles-opencode.pool"
const KV_NAMESPACE = `plugin:${[...PLUGIN_ID].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:`
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const encodeUsageRecord = Schema.encodeSync(Schema.toCodecJson(UsageRecord))

const ANTHROPIC = ProviderId.make("anthropic")
const CHATGPT = ProviderId.make("chatgpt")
const ANTIGRAVITY = ProviderId.make("antigravity")
const GO = ProviderId.make("go")

const providerById = (id: ProviderId): Provider =>
  Option.getOrThrow(Option.fromUndefinedOr(PROVIDERS.find((each) => each.id === id)))

const usageRecordKey = (record: UsageRecord): string => {
  const part = (text: string | number) => encodeURIComponent(String(text))
  const reset = Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => "-")
  return `${KV_NAMESPACE}usage/${part(record.provider)}/${part(record.account)}/${part(record.window)}/${part(record.at)}/${part(record.reading.used)}/${part(reset)}`
}

interface SeedMessage {
  readonly id: string
  readonly sessionID: string
  readonly seq: number
  readonly created: number
  readonly completed?: number
  readonly integration: string
  readonly model: string
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: { readonly read: number; readonly write: number }
  }
}

const createSessionDb = (
  dbPath: string,
  messages: ReadonlyArray<SeedMessage>,
  options: {
    readonly chunkUses?: ReadonlyArray<readonly [string, number, string, string, string, number, number, number, number]>
    readonly legacyUses?: ReadonlyArray<{ readonly id: string; readonly credentialID: string }>
    readonly chunkSteps?: ReadonlyArray<readonly [number, string, string, number, string]>
    readonly usageRecords?: ReadonlyArray<UsageRecord>
  } = {},
) => {
  const db = new Database(dbPath, { create: true, strict: true })
  db.run(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  )`)
  db.run(`CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    time_created INTEGER NOT NULL DEFAULT 0,
    time_updated INTEGER NOT NULL DEFAULT 0
  )`)

  const insertMessage = db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'assistant', ?, ?, ?, ?)",
  )
  for (const msg of messages) {
    const time = Option.match(Option.fromUndefinedOr(msg.completed), {
      onNone: () => ({ created: msg.created }),
      onSome: (completed) => ({ created: msg.created, completed }),
    })
    const payload = Option.match(Option.fromUndefinedOr(msg.tokens), {
      onNone: () => ({ model: { providerID: msg.integration, id: msg.model }, time, text: "secret-message-text" }),
      onSome: (tokens) => ({ model: { providerID: msg.integration, id: msg.model }, tokens, time, text: "secret-message-text" }),
    })
    insertMessage.run(msg.id, msg.sessionID, msg.seq, msg.created, msg.created, encodeJson(payload))
  }

  const insertKv = db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)")
  const chunkUses = Option.getOrElse(Option.fromUndefinedOr(options.chunkUses), () => [])
  if (chunkUses.length > 0) insertKv.run(`${KV_NAMESPACE}chunk/use/w1/0`, encodeJson({ v: 1, entries: [...chunkUses] }))

  const legacyUses = Option.getOrElse(Option.fromUndefinedOr(options.legacyUses), () => [])
  for (const use of legacyUses) insertKv.run(`${KV_NAMESPACE}limits/use/${use.id}`, encodeJson({ credentialID: use.credentialID }))

  const chunkSteps = Option.getOrElse(Option.fromUndefinedOr(options.chunkSteps), () => [])
  if (chunkSteps.length > 0) insertKv.run(`${KV_NAMESPACE}chunk/step/anthropic/w1/0`, encodeJson({ v: 1, entries: [...chunkSteps] }))

  const usageRecords = Option.getOrElse(Option.fromUndefinedOr(options.usageRecords), () => [])
  for (const record of usageRecords) insertKv.run(usageRecordKey(record), encodeJson(encodeUsageRecord(record)))

  db.close()
}

const makeTestProvider = (
  provider: Provider,
  accountOf?: PoolProvider["Service"]["accountOf"],
): PoolProvider["Service"] => ({
  provider,
  accounts: () => Effect.succeed([]),
  usage: () => Effect.succeed({ at: 0, windows: [] }),
  observed: Stream.empty,
  limitOf: () => Option.none(),
  claim: () => Effect.succeed(NO_RESETS),
  gate: () => Effect.succeed(ADMITTED),
  ...Option.match(Option.fromUndefinedOr(accountOf), {
    onNone: () => ({}),
    onSome: (fn) => ({ accountOf: fn }),
  }),
})

const testProvidersLayer = (services: ReadonlyArray<PoolProvider["Service"]>) =>
  Layer.succeed(
    Providers,
    Providers.of({
      all: services,
      byId: (id) => Option.fromUndefinedOr(services.find((each) => each.provider.id === id)),
      ofIntegration: (integrationID) => Option.fromUndefinedOr(services.find((each) => each.provider.integrations.includes(integrationID))),
    }),
  )


const runWithCli = (args: Args) => Effect.provide(runCli(args), cliLayer(args))
const readSpends = (spendsPath: string, provider: ProviderId) =>
  Effect.provide(SpendStore.use((store) => store.since(provider, 0)), Layer.provide(HostSpends.layer(spendsPath), BunServices.layer))
const recordSpends = (spendsPath: string, spends: ReadonlyArray<Spend>) =>
  Effect.provide(SpendStore.use((store) => store.record(spends)), Layer.provide(HostSpends.layer(spendsPath), BunServices.layer))
const runWithLayers = (
  messages: ReadonlyArray<StoredMessage>,
  dryRun: boolean,
  db: Database,
  spendsPath: string,
  providers: Layer.Layer<Providers>,
) =>
  Effect.provide(
    backfillMessages(messages, dryRun),
    Layer.mergeAll(providers, Layer.provide(spendAndUsageLayer(db, spendsPath, dryRun), BunServices.layer)),
  )

describe("worth-backfill CLI arguments", () => {
  it.effect("parses flags and rejects unknown arguments or missing flag values", () =>
    Effect.sync(() => {
      expect(argsOf([])).toEqual(Option.some({ dryRun: false, json: false, db: Option.none(), limitsFile: Option.none(), spends: Option.none() }))
      expect(argsOf(["--dry-run", "--json", "--db", "/tmp/a.db", "--spends", "/tmp/s.db"])).toEqual(
        Option.some({ dryRun: true, json: true, db: Option.some("/tmp/a.db"), limitsFile: Option.none(), spends: Option.some("/tmp/s.db") }),
      )
      expect(argsOf(["--limits-file", "/tmp/limits.json"])).toEqual(
        Option.some({ dryRun: false, json: false, db: Option.none(), limitsFile: Option.some("/tmp/limits.json"), spends: Option.none() }),
      )
      expect(argsOf(["--db"])).toEqual(Option.none())
      expect(argsOf(["--unknown"])).toEqual(Option.none())
      expect(argsOf(["extra-arg"])).toEqual(Option.none())
    }),
  )
})

describe("worth-backfill at this head (before W4-W7 accountOf)", () => {
  it.scoped("reads all pool providers' messages read-only, marks all as nobody's until W4-W7, and prints counts only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "worth-backfill-head-" })
      const dbPath = paths.join(dir, "opencode.db")
      const spendsPath = paths.join(dir, "spends.db")
      const secretLogin = "secret-login-owner@example.com"

      createSessionDb(
        dbPath,
        [
          { id: "msg-a1", sessionID: "ses-1", seq: 1, created: T0, integration: "anthropic", model: "claude-opus-5-5", tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200, write: 20 } } },
          { id: "msg-c1", sessionID: "ses-2", seq: 1, created: T0 + MINUTE, integration: "openai", model: "gpt-6.1-sol", tokens: { input: 300, output: 40, reasoning: 0, cache: { read: 500, write: 10 } } },
          { id: "msg-g1", sessionID: "ses-3", seq: 1, created: T0 + 2 * MINUTE, integration: "opencode-go", model: "deepseek-v4.1-flash", tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } },
          { id: "msg-ag1", sessionID: "ses-4", seq: 1, created: T0 + 3 * MINUTE, integration: "antigravity", model: "gemini-2.5", tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } },
          { id: "msg-other", sessionID: "ses-5", seq: 1, created: T0 + 4 * MINUTE, integration: "openrouter", model: "other", tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } },
        ],
        {
          chunkUses: [["msg-a1", T0, "anthropic", secretLogin, "claude-opus-5-5", 100, 60, 200, 20]],
        },
      )

      const beforeBytes = yield* fs.readFile(dbPath)
      const args = Option.getOrThrow(argsOf(["--dry-run", "--db", dbPath, "--spends", spendsPath]))
      const rows = yield* runWithCli(args)

      expect(rows).toEqual([
        { provider: ANTHROPIC, read: 1, attributed: 1, nobodys: 0, intervalsGained: 0 },
        { provider: CHATGPT, read: 1, attributed: 0, nobodys: 1, intervalsGained: 0 },
        { provider: ANTIGRAVITY, read: 1, attributed: 0, nobodys: 1, intervalsGained: 0 },
        { provider: GO, read: 1, attributed: 0, nobodys: 1, intervalsGained: 0 },
      ])
      expect(yield* fs.exists(spendsPath)).toBe(false)
      expect(yield* fs.readFile(dbPath)).toEqual(beforeBytes)

      const printed = rows.map(formatLine).join("\n")
      expect(printed).not.toContain(secretLogin)
      expect(printed).not.toContain("secret-message-text")
      expect(printed).not.toContain("example.com")
    }).pipe(Effect.provide(BunServices.layer)),
  )
})

describe("worth-backfill with provider accountOf (W4-W7 contract)", () => {
  it.scoped("backfills attributed messages with reported kinds, gains intervals, commutes with live tally, and adds nothing on a second run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "worth-backfill-live-" })
      const dbPath = paths.join(dir, "opencode.db")
      const spendsPath = paths.join(dir, "spends.db")

      const A = AccountId.make("cred-a")
      const C = AccountId.make("cred-c")

      const anthUsage: ReadonlyArray<Usage> = [
        { at: T0, windows: [{ span: FIVE_HOURS, used: 0.1, resetsAt: T0 + 5 * HOUR }, { span: SEVEN_DAYS, used: 0.1, resetsAt: T0 + 7 * DAY }] },
        { at: T0 + HOUR, windows: [{ span: FIVE_HOURS, used: 0.25, resetsAt: T0 + 5 * HOUR }, { span: SEVEN_DAYS, used: 0.15, resetsAt: T0 + 7 * DAY }] },
        { at: T0 + 2 * HOUR, windows: [{ span: FIVE_HOURS, used: 0.4, resetsAt: T0 + 5 * HOUR }, { span: SEVEN_DAYS, used: 0.2, resetsAt: T0 + 7 * DAY }] },
        // Reset fall between T0 + 2h and T0 + 6h: dropped by intervalsOf
        { at: T0 + 6 * HOUR, windows: [{ span: FIVE_HOURS, used: 0.05, resetsAt: T0 + 11 * HOUR }, { span: SEVEN_DAYS, used: 0.25, resetsAt: T0 + 7 * DAY }] },
      ]
      const chatUsage: ReadonlyArray<Usage> = [
        { at: T0, windows: [{ span: FIVE_HOURS, used: 0.05, resetsAt: T0 + 5 * HOUR }] },
        { at: T0 + HOUR, windows: [{ span: FIVE_HOURS, used: 0.2, resetsAt: T0 + 5 * HOUR }] },
      ]
      const usageRecords = [
        ...anthUsage.flatMap((u) => recordsOf(ANTHROPIC, A, u)),
        ...chatUsage.flatMap((u) => recordsOf(CHATGPT, C, u)),
      ]

      createSessionDb(
        dbPath,
        [
          // Interval 1 (T0, T0+1h]: attributed via chunk/use
          { id: "msg-a1", sessionID: "ses-1", seq: 1, created: T0 + 10 * MINUTE, integration: "anthropic", model: "claude-opus-5-5", tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 200, write: 20 } } },
          // Interval 2 (T0+1h, T0+2h]: attributed via legacy limits/use
          { id: "msg-a2", sessionID: "ses-1", seq: 2, created: T0 + 70 * MINUTE, integration: "anthropic", model: "claude-opus-5-5", tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 300, write: 30 } } },
          // Unattributed message: nobody's
          { id: "msg-a3", sessionID: "ses-1", seq: 3, created: T0 + 80 * MINUTE, integration: "anthropic", model: "claude-opus-5-5", tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 50, write: 5 } } },
          // Aborted assistant message with no tokens: skipped
          { id: "msg-a-empty", sessionID: "ses-1", seq: 4, created: T0 + 85 * MINUTE, integration: "anthropic", model: "claude-opus-5-5" },
          // ChatGPT message in (T0, T0+1h] via chunk/use, with cacheWrite that ChatGPT does not report (zeroed)
          { id: "msg-c1", sessionID: "ses-2", seq: 1, created: T0 + 20 * MINUTE, integration: "openai", model: "gpt-6.1-sol", tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 800, write: 999 } } },
        ],
        {
          chunkUses: [
            ["msg-a1", T0 + 10 * MINUTE, "anthropic", "cred-a", "claude-opus-5-5", 100, 60, 200, 20],
            ["msg-c1", T0 + 20 * MINUTE, "openai", "cred-c", "gpt-6.1-sol", 400, 100, 800, 999],
          ],
          legacyUses: [{ id: "msg-a2", credentialID: "cred-a" }],
          usageRecords,
        },
      )

      // Pre-populate live tally with msg-a1 (already recorded before backfill)
      const liveSpendA1: Spend = {
        id: "msg-a1",
        provider: ANTHROPIC,
        account: A,
        family: "Opus",
        at: T0 + 10 * MINUTE,
        tokens: { input: 100, cacheWrite: 20, cacheRead: 200, output: 60 },
      }
      yield* recordSpends(spendsPath, [liveSpendA1])

      const { db, messages } = yield* loadMessages(dbPath)
      const anthProvider = providerById(ANTHROPIC)
      const chatProvider = providerById(CHATGPT)
      const providers = testProvidersLayer([
        makeTestProvider(anthProvider, (msg) => Option.map(msg.login, AccountId.make)),
        makeTestProvider(chatProvider, (msg) => Option.map(msg.login, AccountId.make)),
      ])

      const dryRunRows = yield* runWithLayers(messages, true, db, spendsPath, providers)
      // msg-a1 already filled interval 1 on 5h and 7d; msg-a2 fills interval 2 on 5h and 7d (+2);
      // 7d:Fable counts Fable only (0); ChatGPT gains 1 interval on 5h.
      expect(dryRunRows).toEqual([
        { provider: ANTHROPIC, read: 3, attributed: 2, nobodys: 1, intervalsGained: 2 },
        { provider: CHATGPT, read: 1, attributed: 1, nobodys: 0, intervalsGained: 1 },
      ])

      // Verify --dry-run did not add msg-a2 or msg-c1 to spends.db
      expect(yield* readSpends(spendsPath, ANTHROPIC)).toEqual([liveSpendA1])
      expect(yield* readSpends(spendsPath, CHATGPT)).toEqual([])

      // Run for real
      const firstRows = yield* runWithLayers(messages, false, db, spendsPath, providers)
      expect(firstRows).toEqual(dryRunRows)

      const anthAfterFirst = yield* readSpends(spendsPath, ANTHROPIC)
      const chatAfterFirst = yield* readSpends(spendsPath, CHATGPT)
      expect(anthAfterFirst.map((each) => each.id)).toEqual(["msg-a1", "msg-a2"])
      expect(chatAfterFirst).toEqual([
        { id: "msg-c1", provider: CHATGPT, account: C, family: "sol", at: T0 + 20 * MINUTE, tokens: { input: 400, cacheWrite: 0, cacheRead: 800, output: 100 } },
      ])

      // Run twice adds nothing
      const secondRows = yield* runWithLayers(messages, false, db, spendsPath, providers)
      expect(secondRows).toEqual([
        { provider: ANTHROPIC, read: 3, attributed: 2, nobodys: 1, intervalsGained: 0 },
        { provider: CHATGPT, read: 1, attributed: 1, nobodys: 0, intervalsGained: 0 },
      ])
      expect(yield* readSpends(spendsPath, ANTHROPIC)).toEqual(anthAfterFirst)
      expect(yield* readSpends(spendsPath, CHATGPT)).toEqual(chatAfterFirst)
    }).pipe(Effect.provide(BunServices.layer)),
  )


  it.scoped("handles chunk/step, legacy step, 7d:Fable model windows, >500 kv rows pagination, and missing kv table", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "worth-backfill-edge-" })
      const dbPath = paths.join(dir, "opencode.db")
      const spendsPath = paths.join(dir, "spends.db")
      const A = AccountId.make("cred-a")
      const FABLE_SEVEN = rolling(10_080)

      // Create >510 usage records to cross UsageStore PAGE=500 boundary, plus 7d:Fable readings
      const manyReadings: Array<UsageRecord> = []
      for (let i = 0; i < 510; i += 1) {
        manyReadings.push(
          ...recordsOf(ANTHROPIC, A, {
            at: T0 + i * MINUTE,
            windows: [
              { span: FIVE_HOURS, used: 0.01 + (i % 10) * 0.01, resetsAt: T0 + 10 * HOUR },
              { span: FABLE_SEVEN, model: "Fable", used: 0.01 + (i % 10) * 0.01, resetsAt: T0 + 7 * DAY },
            ],
          }),
        )
      }

      createSessionDb(
        dbPath,
        [
          // Attributed via chunk/step
          { id: "msg-step-1", sessionID: "ses-1", seq: 1, created: T0 + 30_000, completed: T0 + 45_000, integration: "anthropic", model: "claude-fable-5-1", tokens: { input: 200, output: 100, reasoning: 0, cache: { read: 500, write: 50 } } },
          // Attributed via legacy <pool>/step/
          { id: "msg-step-2", sessionID: "ses-1", seq: 2, created: T0 + 90_000, integration: "anthropic", model: "claude-opus-5-5", tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 100, write: 10 } } },
        ],
        {
          chunkSteps: [[T0 + 30_000, "ses-1", "cred-a", 0.01, "msg-step-1"]],
          usageRecords: manyReadings,
        },
      )

      // Also insert a legacy <pool>/step/ kv entry
      const rawDb = new Database(dbPath, { strict: true })
      rawDb
        .prepare("INSERT INTO kv (key, value) VALUES (?, ?)")
        .run(`${KV_NAMESPACE}anthropic/step/000001/ses-1`, encodeJson({ credentialID: "cred-a", messageID: "msg-step-2" }))
      rawDb.close()

      const { db, messages } = yield* loadMessages(dbPath)
      const anthProvider = providerById(ANTHROPIC)
      const providers = testProvidersLayer([makeTestProvider(anthProvider, (msg) => Option.map(msg.login, AccountId.make))])

      const rows = yield* runWithLayers(messages, false, db, spendsPath, providers)
      // msg-step-1 (Fable at T0+45s) fills (T0, T0+1m] on 5h AND 7d:Fable (+2);
      // msg-step-2 (Opus at T0+90s) fills (T0+1m, T0+2m] on 5h (+1), not 7d:Fable.
      expect(rows).toEqual([{ provider: ANTHROPIC, read: 2, attributed: 2, nobodys: 0, intervalsGained: 3 }])

      const stored = yield* readSpends(spendsPath, ANTHROPIC)
      expect(stored.map((each) => [each.id, each.family, each.at])).toEqual([
        ["msg-step-1", "Fable", T0 + 45_000],
        ["msg-step-2", "Opus", T0 + 90_000],
      ])

      // Database without a kv table still reads assistant messages cleanly
      const noKvPath = paths.join(dir, "no-kv.db")
      const noKvDb = new Database(noKvPath, { create: true, strict: true })
      noKvDb.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
      noKvDb
        .prepare("INSERT INTO session_message VALUES ('msg-nokv', 'ses-1', 'assistant', 1, ?, ?, ?)")
        .run(T0, T0, encodeJson({ model: { providerID: "anthropic", id: "claude-opus-5-5" }, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }))
      noKvDb.close()

      const noKvArgs = Option.getOrThrow(argsOf(["--dry-run", "--db", noKvPath, "--spends", spendsPath]))
      const noKvRows = yield* runWithCli(noKvArgs)
      expect(noKvRows[0]).toEqual({ provider: ANTHROPIC, read: 1, attributed: 0, nobodys: 1, intervalsGained: 0 })
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scoped("spawns the CLI with scratch HOME/XDG dirs, exits 0 on valid db, 2 on bad args, 1 on missing db", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "worth-backfill-cli-" })
      const dbPath = paths.join(dir, "opencode.db")
      const limitsPath = paths.join(dir, "state", "opencode-pool", "limits.json")
      const script = yield* paths.fromFileUrl(new URL("./worth-backfill.ts", import.meta.url))
      const env = {
        HOME: dir,
        TMPDIR: dir,
        XDG_DATA_HOME: paths.join(dir, "data"),
        XDG_STATE_HOME: paths.join(dir, "state"),
        XDG_CONFIG_HOME: paths.join(dir, "config"),
        XDG_CACHE_HOME: paths.join(dir, "cache"),
      }

      createSessionDb(dbPath, [
        { id: "msg-1", sessionID: "ses-1", seq: 1, created: T0, integration: "anthropic", model: "claude-sonnet-5-5", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 20, write: 0 } } },
      ])

      const ok = yield* spawner.string(
        ChildProcess.make("bun", [script, "--dry-run", "--db", dbPath, "--limits-file", limitsPath, "--json"], {
          env,
          extendEnv: true,
          stdin: "ignore",
          stderr: "pipe",
          forceKillAfter: "1 second",
        }),
      )
      const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ dryRun: Schema.Boolean, providers: Schema.Array(Schema.Unknown) })))(ok.trim())
      expect(parsed.dryRun).toBe(true)
      expect(parsed.providers).toHaveLength(4)

      const badArgs = yield* spawner.exitCode(
        ChildProcess.make("bun", [script, "--bogus"], { env, extendEnv: true, stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" }),
      )
      expect(Number(badArgs)).toBe(2)

      const missingDb = yield* spawner.exitCode(
        ChildProcess.make("bun", [script, "--dry-run", "--db", paths.join(dir, "missing.db"), "--limits-file", limitsPath], {
          env,
          extendEnv: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      )
      expect(Number(missingDb)).toBe(1)
      expect(yield* fs.exists(paths.join(dir, "missing.db"))).toBe(false)
    }).pipe(Effect.provide(BunServices.layer)),
  )
})

describe("worth-backfill on a provider that declares quota groups", () => {
  it.scoped("a group's window counts the families its provider's pattern names, as the live Worth Layer does (domain.ts countedBy)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "worth-backfill-groups-" })
      const dbPath = paths.join(dir, "opencode.db")
      const spendsPath = paths.join(dir, "spends.db")
      const A = AccountId.make("cred-g")
      const reading = (at: number, gemini: number, other: number): Usage => ({
        at,
        windows: [
          { span: FIVE_HOURS, model: "gemini", used: gemini, resetsAt: T0 + 5 * HOUR },
          { span: FIVE_HOURS, model: "claude-gpt", used: other, resetsAt: T0 + 5 * HOUR },
        ],
      })
      const usageRecords = [reading(T0, 0.1, 0.1), reading(T0 + HOUR, 0.2, 0.3), reading(T0 + 2 * HOUR, 0.3, 0.3)].flatMap((u) => recordsOf(ANTIGRAVITY, A, u))
      const tokens = { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } }

      createSessionDb(
        dbPath,
        [
          // Family "Gemini" (capital): the group "gemini" counts it by its pattern, though the names differ in case.
          { id: "msg-g1", sessionID: "ses-1", seq: 1, created: T0 + 10 * MINUTE, integration: "antigravity", model: "gemini-4-neon", tokens },
          { id: "msg-g2", sessionID: "ses-1", seq: 2, created: T0 + 70 * MINUTE, integration: "antigravity", model: "gemini-4-carbon", tokens },
          // Family "claude-sonnet-4-6": the group "claude-gpt" counts it, a family named like no window.
          { id: "msg-cl", sessionID: "ses-2", seq: 1, created: T0 + 20 * MINUTE, integration: "antigravity", model: "claude-sonnet-4-6", tokens },
        ],
        { usageRecords },
      )

      const { db, messages } = yield* loadMessages(dbPath)
      const providers = testProvidersLayer([makeTestProvider(providerById(ANTIGRAVITY), () => Option.some(A))])

      // 5h:gemini gains (T0, T0+1h] and (T0+1h, T0+2h]; 5h:claude-gpt gains (T0, T0+1h]: 3.
      // Comparing a family with the window's name counted none of them (0).
      const dryRunRows = yield* runWithLayers(messages, true, db, spendsPath, providers)
      expect(dryRunRows).toEqual([{ provider: ANTIGRAVITY, read: 3, attributed: 3, nobodys: 0, intervalsGained: 3 }])
      expect(yield* runWithLayers(messages, false, db, spendsPath, providers)).toEqual(dryRunRows)
      expect((yield* readSpends(spendsPath, ANTIGRAVITY)).map((each) => [each.id, each.family])).toEqual([
        ["msg-g1", "Gemini"],
        ["msg-cl", "claude-sonnet-4-6"],
        ["msg-g2", "Gemini"],
      ])
      expect(yield* runWithLayers(messages, false, db, spendsPath, providers)).toEqual([{ provider: ANTIGRAVITY, read: 3, attributed: 3, nobodys: 0, intervalsGained: 0 }])
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
