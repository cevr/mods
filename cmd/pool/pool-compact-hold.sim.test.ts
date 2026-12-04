// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A compaction's summary request never waits on a held login (fleet host, 2026-12-04: a 277k compaction's summary,
// refused on its old login with a 429 of the model's scope naming 14 hours, came back 39 minutes later). Refused on a
// login now held for its model, it goes again at once, placed on a login that serves the model, decided on the login
// it went out on (not the one the session's last turn went out on, whose answer slept the host's capped 15-minute
// retry-after); where every login is held for the model past a minute, it fails at once on the pool's words, never
// waiting out the hold in its hook; a hold that ends within the minute it waits out. One line says what became of it.
// Two made-up Anthropic logins, the auth plugin and the pool, against a scripted Anthropic that refuses the summary
// request with a 429 of the model's scope on the logins a case names, as often as it names.
import { Effect, Option, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-compact-hold.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/compact-hold"
/** How long the compaction may take: far less than the host's capped retry-after (15 minutes) or any hold here. */
const RUN_LIMIT_MS = 120_000
const MARK = "COMPACTING-SESSION"
const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const Decision = Schema.fromJsonString(Schema.Struct({ retry: Schema.Boolean, delay: Schema.optionalKey(Schema.Number) }))
const decision = Schema.decodeUnknownSync(Decision)
const isCompaction = (body: Provider.RequestInfo["body"]) => text(body).includes("summarize the conversation above")

/** A login that refuses the summary request `times` times with a 429 of the model's scope naming `seconds`. */
interface Refusal {
  readonly account: "first" | "second"
  readonly seconds: number
  readonly times: number
}

interface Case {
  readonly refusals: ReadonlyArray<Refusal>
  /** How long the session rests after its turn before the compaction. */
  readonly rest: number
  /** The first login's five-hour window from then on. */
  readonly window: number
}

/**
 * A session's one turn on the first login, a rest, then the owner's `/compact`: the requests the session sent (the
 * compaction's at seconds from its start), whether it came to rest within RUN_LIMIT_MS, the host's retry decisions
 * and the log.
 */
const run = (seed: number, scenario: Case) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second"])
    const sent: Array<readonly [string, string, number]> = []
    const left = new Map(scenario.refusals.map((refusal) => [refusal.account, refusal.times]))
    let compacting = false
    let window = 0.1
    let start = 0
    const fiveHourOf = (account: string) => {
      if (account === "first") return window
      return 0.1
    }
    const script = ({ account, body }: Provider.RequestInfo): Provider.Answer => {
      if (!text(body).includes(MARK)) return { kind: "ok", text: "Title" }
      if (!isCompaction(body)) {
        sent.push(["turn", account, 0])
        return { kind: "ok", text: `answered on ${account}`, usage: { input: 1_000, read: 0, write: 1_000 } }
      }
      sent.push(["compaction", account, Math.round((world.now() - start) / 1000)])
      const refusal = Option.filter(Option.fromUndefinedOr(scenario.refusals.find((each) => each.account === account)),
        (each) => compacting && Option.getOrElse(Option.fromUndefinedOr(left.get(each.account)), () => 0) > 0)
      return Option.match(refusal, {
        onNone: (): Provider.Answer => ({ kind: "ok", text: `SUMMARY ${MARK}`, usage: { input: 1_000, read: 0, write: 0 } }),
        onSome: (each): Provider.Answer => {
          left.set(each.account, Option.getOrElse(Option.fromUndefinedOr(left.get(each.account)), () => 0) - 1)
          return { kind: "transient-429", retryAfterSeconds: each.seconds }
        },
      })
    }
    const world = World.make({
      seed,
      model: MODEL,
      models: [{ ...MODEL, modelID: MODEL.id, limit: { context: 1_000_000 }, cost: [{ input: 4, output: 20, cache: { read: 0.2, write: 5 } }], settings: { cache: { ttl: "1h" } } }],
      script: () => World.say(""),
      anthropic: {
        accounts,
        script,
        quota: (account) => ({
          fiveHour: { utilization: fiveHourOf(account), resetAt: World.START + 3 * HOUR },
          sevenDay: { utilization: 0.2, resetAt: World.START + 72 * HOUR },
        }),
      },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account], index) => ({
          id: `cred_${name}`, label: `Anthropic ${index + 1}`, ...account, expires: World.START + 48 * HOUR,
        })),
      },
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* world.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, cacheLifeMs: HOUR, limitsFile: "/nonexistent/sim/limits.json" } })
    const root = yield* world.session(WORK, { title: "Root" })
    const session = yield* world.session(WORK, { parentID: root, title: "Worker" })
    const idle = () => world.sessions.get(session)?.running === false
    yield* world.prompt(session, `${MARK} the turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    window = scenario.window
    yield* world.advance(scenario.rest)
    compacting = true
    start = world.now()
    yield* world.compact(session)
    yield* world.until(idle, RUN_LIMIT_MS).pipe(Effect.ignore)
    const decisions = world.trace().split("\n").filter((entry) => entry.includes('"retry-decision"')).map((entry) => {
      const { retry, delay } = decision(entry)
      return { retry, delay }
    })
    return { sent, rested: idle(), tookMs: world.now() - start, decisions, logs: world.logs().map(line) }
  })

const said = (logs: ReadonlyArray<string>, words: string) => logs.filter((entry) => entry.includes(words))

seeded("a summary refused on a login other than its session's last turn's goes again at once, never sleeping the retry-after", ({ seed, expect }) =>
  Effect.gen(function* () {
    // Two hours on, the session's cache and run are gone and the first login is at the pace's hold line: the summary
    // goes out on the second login, while the session's last turn went out on the first.
    const { sent, rested, tookMs, decisions, logs } = yield* run(seed, { refusals: [{ account: "second", seconds: 14 * 3600, times: 1 }], rest: 2 * HOUR, window: 0.97 })
    expect(sent).toEqual([["turn", "first", 0], ["compaction", "second", 0]])
    // Decided on the login the summary went out on (held for the model now): at once, not the host's 15 minutes.
    expect(decisions).toEqual([{ retry: true, delay: 0 }])
    expect(said(logs, "goes again at once on a login that serves the model")).toHaveLength(1)
    // No login serves the model now (the first at its hold line): the summary fails at once, on the pool's words.
    expect(said(logs, "past the 60 s it may wait: it fails now")).toHaveLength(1)
    expect(rested).toBe(true)
    expect(tookMs).toBeLessThan(RUN_LIMIT_MS)
  }),
)

seeded("a summary every login refuses for its model fails at once on the pool's words, never waiting out the hold", ({ seed, expect }) =>
  Effect.gen(function* () {
    // The fleet's sequence: the old login refuses the summary for 14 hours; the new one, for 38 minutes.
    const { sent, rested, tookMs, logs } = yield* run(seed, {
      refusals: [{ account: "first", seconds: 14 * 3600, times: 1 }, { account: "second", seconds: 38 * 60, times: 1 }],
      rest: 60_000, window: 0.1,
    })
    expect(sent).toEqual([["turn", "first", 0], ["compaction", "first", 0], ["compaction", "second", 0]])
    expect(said(logs, "goes again at once on a login that serves the model")).toHaveLength(2)
    expect(said(logs, "past the 60 s it may wait: it fails now")).toHaveLength(1)
    expect(rested).toBe(true)
    expect(tookMs).toBeLessThan(RUN_LIMIT_MS)
  }),
)

seeded("a summary whose logins open within the minute waits for them in its hook and goes", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { sent, rested, logs } = yield* run(seed, {
      refusals: [{ account: "first", seconds: 14 * 3600, times: 1 }, { account: "second", seconds: 30, times: 1 }],
      rest: 60_000, window: 0.1,
    })
    expect(sent.map(([kind, account]) => [kind, account])).toEqual([["turn", "first"], ["compaction", "first"], ["compaction", "second"], ["compaction", "second"]])
    // The second login's 30 seconds waited out, no longer.
    const waited = sent.slice(3).map(([, , at]) => at)
    expect(waited).toHaveLength(1)
    expect(waited.every((at) => at >= 30 && at <= 60)).toBe(true)
    expect(said(logs, "it fails now")).toHaveLength(0)
    expect(rested).toBe(true)
  }),
)
