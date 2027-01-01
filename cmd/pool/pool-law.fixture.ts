// One pool law for every provider (mods/pool/SPEC.md): the law every provider's pool owes, stated once and run
// against each provider's adapter (anthropic, openai, opencode-go, antigravity) with TWO fake accounts. An adapter
// builds a bench: the provider's own fake backend and the path a start takes on it; the law reads only the bench,
// so it names no provider. A provider whose starts do not pass the pool's placement goes red here, at the clause
// it breaks: there is no exemption list.
//
// (a) placed:    over a run of starts with both accounts usable, each account serves some (neither starves)
// (b) skipped:   an account at a hold line serves nothing; the other serves every start
// (c) refused:   an account that refuses the model (a 4xx that is neither 401 nor 429) fails over: the start is
//                served on the other, the refusal is remembered for that account and model, and the account still
//                serves other models; an unclassified 4xx is logged with its status and error type
// (d) held-wake: every account held: the start is held until the earliest opening, sends nothing before it, and is
//                woken exactly once then
// (e) added:     an account added while the server runs serves a start with no restart
// (g) limit:     an account refused for a limit that names its end (a 429) gives way to the other in the same start and
//                is not tried before that end; with no other account its start is held until then
// (h) each hold: beside an account whose usage read is refused, that start is held until the limit's end, no later,
//                and its reason names each login's own hold
// (i) connected: a start held on the only account goes out on an account connected meanwhile, woken exactly once
// (f) available: pool_available's line for the model says what the next start gets (runs: served; held: held, the
//                same time, the start's own reason), and never says runs right after a start was held
import { Array as Arr, Data, Effect, Option, Schema } from "effect"
import { timeText } from "@dotfiles/opencode-pool/available"
import { Pace } from "@dotfiles/opencode-pool/pace"
import { HeldSendAnswer } from "@dotfiles/opencode-pool/refuse"
import { line } from "../../sim/runtime.ts"
import { type Seeded, simulationRunner } from "../../sim/seed.ts"
import { SIM_MODEL } from "../../sim/world.ts"
import type * as World from "../../sim/world.ts"

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const POOL = "dotfiles-opencode.pool"
/** What a served start's turn answers. */
export const ANSWER = "law-answer-served"
/** The body text of an unclassified refusal: no log line may carry it. */
export const BODY_TEXT = "law-body-text-7c1a"
/** How long after an opening time a wake may come (the pool's own slack and the host's turn). */
export const WAKE_WITHIN_MS = 3 * MINUTE

export type Account = "a" | "b"
const ACCOUNTS: ReadonlyArray<Account> = ["a", "b"]
const OTHER: Readonly<Record<Account, Account>> = { a: "b", b: "a" }
export const other = (account: Account): Account => OTHER[account]

/** A month window of an account: its use (0 to 100) and its own reset. */
export interface Month {
  readonly used: number
  readonly resetAt: number
}

/** An account's room as its fake backend reports it: the short window's use (0 to 100) and reset, and its month where the provider has one. */
export interface Room {
  readonly short: number
  readonly opensAt: number
  readonly month: Option.Option<Month>
}

/** A refusal of the law's model by one account: a 4xx that is neither 401 nor 429, saying the account may not use it. */
export interface Refusal {
  readonly account: Account
  readonly status: number
  /** The error type the body names. */
  readonly type: string
  /** The body's message. */
  readonly message: string
  /** When the limit it names ends (epoch ms): the answer's `retry-after` says so, and the account answers again from then. */
  readonly until?: number
}

export interface Setup {
  readonly a: Room
  /** None: the host starts with account A alone. */
  readonly b: Option.Option<Room>
  readonly refusal: Option.Option<Refusal>
}

/** The refusal `account` answers a request of the law's model with now: none past the end its limit names. */
export const refusing = (setup: Setup, account: Option.Option<Account>, now: number): Option.Option<Refusal> =>
  Option.filter(setup.refusal, (each) => Option.contains(account, each.account) && Option.match(Option.fromUndefinedOr(each.until), { onNone: () => true, onSome: (until) => now < until }))
/** A refusal's answer headers: the `retry-after` of a limit that names its end. */
export const refusalHeaders = (refusal: Refusal, now: number): Readonly<Record<string, string>> =>
  Option.match(Option.fromUndefinedOr(refusal.until), { onNone: () => ({}), onSome: (until) => ({ "retry-after": String(Math.ceil((until - now) / 1000)) }) })

/** One model request a fake account received. */
export interface Received {
  /** The session whose request it was. */
  readonly session: string
  readonly account: Account
  readonly model: string
  readonly at: number
}

/** What a start got. */
export type Got = Data.TaggedEnum<{
  /** Its turn answered, on this account. */
  Served: { readonly account: Account }
  /** Its turn ended held: nothing more is sent until then. */
  Held: { readonly until: number; readonly reason: string }
  /** Its turn ended in an error. */
  Failed: { readonly message: string }
}>
export const Got = Data.taggedEnum<Got>()

export interface Started {
  readonly session: string
  readonly got: Got
  /** The requests the fakes received for it. */
  readonly sent: ReadonlyArray<Received>
}

/** The start's own decision, asked and not taken. */
export type Launch = { readonly ok: true } | { readonly ok: false; readonly retryAt: number; readonly reason: string }

/** A provider's pool on a fake backend with the law's two accounts: all the law reads. */
export interface Bench {
  readonly now: () => number
  readonly advance: (ms: number) => Effect.Effect<void, unknown>
  /** One start of `model`: a new child session's first turn, to its rest. */
  readonly start: (model: string) => Effect.Effect<Started, unknown>
  /** Every model request the fake accounts received so far. */
  readonly received: () => ReadonlyArray<Received>
  /** How many turns of the session have begun. */
  readonly turns: (session: string) => number
  /** Whether the session's newest turn answered. */
  readonly answered: (session: string) => boolean
  /** pool_available's verdict line for `model`, as an orchestrator reads it: none when the answer has no line for it. */
  readonly available: (model: string) => Effect.Effect<Option.Option<string>, unknown>
  /** What a start of `model` would get now, asked of the start's own decision and not taken. */
  readonly launch: (model: string) => Effect.Effect<Launch, unknown>
  /** The account's backend reports this room from now on. */
  readonly meter: (account: Account, room: Room) => Effect.Effect<void, unknown>
  /** The owner adds account B while the server runs (no restart): its login and its backend's room. */
  readonly add: (room: Room) => Effect.Effect<void, unknown>
  /** `add`, as a client signs in: the host tells the plugins of the new login at once. */
  readonly connect: (room: Room) => Effect.Effect<void, unknown>
  /** The account's usage read is refused (a 401) from now on, its model requests not; none where the provider's usage is no read of the login's own. */
  readonly refuseUsage: Option.Option<(account: Account) => Effect.Effect<void, unknown>>
  /** Every log line so far. */
  readonly logs: () => ReadonlyArray<string>
  /** The accounts' keys, tokens and labels: no log line may carry one. */
  readonly secrets: ReadonlyArray<string>
}

export interface Adapter {
  /** The provider, as the report names it. */
  readonly name: string
  /** When the bench's clock starts. */
  readonly epoch: number
  /** The model the law starts, and another of the same provider. */
  readonly model: string
  readonly otherModel: string
  /** Whether its accounts report a month window. */
  readonly month: boolean
  /** The refusals its backend can answer for the law's model on `account`: each a 4xx that is neither 401 nor 429. */
  readonly refusals: (account: Account) => ReadonlyArray<Refusal>
  /** An answer its pool has no rule for: status 422, the error type `law_unclassified_error`, the body text BODY_TEXT. */
  readonly unclassified: (account: Account) => Refusal
  readonly bench: (seed: number, setup: Setup) => Effect.Effect<Bench, unknown>
  /** What one run of a law runs within, when its bench is not a world's: its clock and its scope. */
  readonly within?: (body: Effect.Effect<void, unknown>) => Effect.Effect<void, unknown>
}

export const UNCLASSIFIED_TYPE = "law_unclassified_error"

/** Usable: the short window barely used, resetting in four hours. */
export const open = (epoch: number): Room => ({ short: 5, opensAt: epoch + 4 * HOUR, month: Option.none() })
/** At its hold line: the short window 95% used until `opensAt`. */
export const atLine = (opensAt: number): Room => ({ short: 95, opensAt, month: Option.none() })
/** Past its own month line: `used` of a month that resets at `resetAt`, the short window usable. */
export const pastMonth = (epoch: number, used: number, resetAt: number): Room => ({ ...open(epoch), month: Option.some({ used, resetAt }) })

const two = (a: Room, b: Room, refusal: Option.Option<Refusal> = Option.none()): Setup => ({ a, b: Option.some(b), refusal })
const SPLIT: Readonly<Record<Account, (its: Room, others: Room, refusal: Option.Option<Refusal>) => Setup>> = {
  a: (its, others, refusal) => two(its, others, refusal),
  b: (its, others, refusal) => two(others, its, refusal),
}
/** Two accounts: `account` with room `its`, the other with `others`. */
const split = (account: Account, its: Room, others: Room, refusal: Option.Option<Refusal> = Option.none()): Setup => SPLIT[account](its, others, refusal)

// ── The benches on the simulated world (sim/world.ts): anthropic, openai, opencode-go ──

const decodePace = Schema.decodeUnknownSync(Pace)
const decodeHeld = Schema.decodeUnknownOption(HeldSendAnswer)
const HELD = "the request is held"

/** What a world bench is made from: the world with the pool loaded on it, and the provider's own fakes. */
export interface WorldBench {
  readonly world: World.World
  readonly directory: string
  readonly providerID: string
  readonly received: () => ReadonlyArray<Received>
  readonly meter: Bench["meter"]
  readonly add: Bench["add"]
  readonly connect: Bench["connect"]
  readonly refuseUsage: Bench["refuseUsage"]
  readonly secrets: ReadonlyArray<string>
  /** Told the model of the start about to be prompted: the fakes name it in what they received. */
  readonly starting: (model: string) => void
}

/** A bench on the world: a start is a child session's first turn, the launch decision the pool's `reserveLaunch`. */
export const worldBench = (made: WorldBench): Effect.Effect<Bench, unknown> =>
  Effect.gen(function* () {
    const { world } = made
    // The parent runs on the world's own unpooled model: its turn on a child's report reaches no fake account.
    const parent = yield* world.session(made.directory, { title: "No auxiliary title request", model: SIM_MODEL })
    const counter = { launches: 0 }
    const texts = (session: string) => world.messages(session).map(line)
    const running = (session: string) => Option.exists(Option.fromUndefinedOr(world.sessions.get(session)), (entry) => entry.running)
    const answered = (session: string) => Option.exists(Arr.last(texts(session)), (text) => text.includes(ANSWER))
    const gotOf = (session: string, sent: ReadonlyArray<Received>) =>
      Effect.gen(function* () {
        const served = Option.filter(Arr.last(sent), () => answered(session))
        if (Option.isSome(served)) return Got.Served({ account: served.value.account })
        const last = Option.getOrElse(Arr.last(texts(session)), () => "")
        const held = Option.flatMap(decodeHeld(yield* world.rpc(POOL, "heldSend", { sessionID: session })), (answer) => Option.fromUndefinedOr(answer.hold))
        if (last.includes(HELD) && Option.isSome(held)) return Got.Held({ until: held.value.retryAt, reason: last })
        return Got.Failed({ message: last })
      })
    return {
      now: world.now,
      advance: world.advance,
      start: (model) =>
        Effect.gen(function* () {
          const session = yield* world.session(made.directory, { parentID: parent, title: "a start", model: { providerID: made.providerID, id: model } })
          made.starting(model)
          yield* world.prompt(session, "do the work")
          yield* world.until(() => !running(session), 2 * MINUTE)
          const sent = made.received().filter((each) => each.session === session)
          return { session, got: yield* gotOf(session, sent), sent }
        }),
      received: made.received,
      turns: (session) => world.trace().split("\n").filter((entry) => entry.includes("session.execution.started") && entry.includes(session)).length,
      answered,
      available: (model) =>
        Effect.map(world.tool(parent, "pool_available", { models: [`${made.providerID}/${model}`] }), (answer) =>
          Option.fromUndefinedOr(String(answer.output).split("\n").find((row) => row.startsWith("  ") && row.slice(2, row.indexOf(": ")).split(", ").includes(`${made.providerID}/${model}`)))),
      launch: (model) =>
        Effect.gen(function* () {
          counter.launches += 1
          const pace = decodePace(yield* world.rpc(POOL, "reserveLaunch", { providerID: made.providerID, model, sessionID: parent, launchID: `law-${counter.launches}` }))
          if (pace.ok) return { ok: true as const }
          return { ok: false as const, retryAt: pace.retryAt, reason: pace.reason }
        }),
      meter: made.meter,
      add: made.add,
      connect: made.connect,
      refuseUsage: made.refuseUsage,
      logs: () => world.logs().map((entry) => line(entry)),
      secrets: made.secrets,
    } satisfies Bench
  })

// ── The law ──

export const LAWS = ["placed", "skipped", "refused", "refused-kept", "refused-logged", "held-wake", "added", "available", "available-fresh"] as const
/** What a pool owes an owner with a second login while the first is refused: run over every provider in one file (pool-law-second-login.test.ts). */
export const SECOND_LOGIN_LAWS = ["limit-moves", "limit-alone", "usage-refused", "connected-wakes"] as const
export type LawName = (typeof LAWS)[number] | (typeof SECOND_LOGIN_LAWS)[number]

type Run = Seeded
const served = (started: Started) => Got.$match(started.got, { Served: ({ account }) => account, Held: () => "held", Failed: ({ message }) => `failed: ${message}` })
const accountOf = (seed: number): Account => Arr.getUnsafe(ACCOUNTS, seed % ACCOUNTS.length)

const placed = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const bench = yield* adapter.bench(seed, two(open(adapter.epoch), open(adapter.epoch)))
    const starts = yield* Effect.forEach(Arr.range(1, 6), () => bench.start(adapter.model))
    expect(starts.map(served).filter((got) => got !== "a" && got !== "b")).toEqual([])
    const on = (account: Account) => bench.received().filter((each) => each.account === account).length
    // Neither starves while usable.
    expect({ a: on("a") > 0, b: on("b") > 0 }).toEqual({ a: true, b: true })
  })

const skipped = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const held = accountOf(seed)
    const bench = yield* adapter.bench(seed, split(held, atLine(adapter.epoch + 2 * HOUR), open(adapter.epoch)))
    // The start's own decision reads the meters first, as a first start does.
    expect(yield* bench.launch(adapter.model)).toEqual({ ok: true })
    const starts = yield* Effect.forEach(Arr.range(1, 3), () => bench.start(adapter.model))
    expect(starts.map(served)).toEqual(Arr.makeBy(3, () => other(held)))
    expect(bench.received().filter((each) => each.account === held)).toEqual([])
  })

const refused = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.forEach(adapter.refusals(accountOf(seed)), (refusal) =>
    Effect.gen(function* () {
      const bench = yield* adapter.bench(seed, two(open(adapter.epoch), open(adapter.epoch), Option.some(refusal)))
      const starts = yield* Effect.forEach(Arr.range(1, 4), () => bench.start(adapter.model))
      // Each start is served on the other account: none ends in the provider's error.
      expect([refusal.status, ...starts.map(served)]).toEqual([refusal.status, ...Arr.makeBy(4, () => other(refusal.account))])
      // Remembered for this account and model: once refused, no later start tries it first.
      const tried = bench.received().filter((each) => each.account === refusal.account && each.model === adapter.model).length
      expect([refusal.status, tried <= 1]).toEqual([refusal.status, true])
    }), { discard: true })

const refusedKept = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.forEach(adapter.refusals(accountOf(seed)), (refusal) =>
    Effect.gen(function* () {
      // The other account is at its hold line: only the refusing one can serve.
      const opensAt = adapter.epoch + 2 * HOUR
      const bench = yield* adapter.bench(seed, split(refusal.account, open(adapter.epoch), atLine(opensAt), Option.some(refusal)))
      const before = yield* bench.start(adapter.otherModel)
      const refusedStart = yield* bench.start(adapter.model)
      const after = yield* bench.start(adapter.otherModel)
      // A refusal of one model holds that model on that account, never the account: it serves the other model before and after.
      expect([refusal.status, served(before), served(after)]).toEqual([refusal.status, refusal.account, refusal.account])
      // No account can serve the refused model now: the start is held until the other account opens, not ended in error.
      expect([refusal.status, Got.$match(refusedStart.got, { Served: () => "served", Held: ({ until }) => `held ${until >= opensAt && until <= opensAt + WAKE_WITHIN_MS}`, Failed: ({ message }) => `failed: ${message}` })]).toEqual([refusal.status, "held true"])
    }), { discard: true })

const refusedLogged = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const refusal = adapter.unclassified(accountOf(seed))
    const bench = yield* adapter.bench(seed, two(open(adapter.epoch), open(adapter.epoch), Option.some(refusal)))
    yield* Effect.forEach(Arr.range(1, 2), () => bench.start(adapter.model))
    expect(bench.received().some((each) => each.account === refusal.account)).toBe(true)
    const logged = bench.logs().filter((entry) => entry.includes(String(refusal.status)) && entry.includes(refusal.type))
    // Logged once it is seen, with its status and error type, the account as acct:<12-hex> only, and no body text.
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.every((entry) => /acct:[0-9a-f]{12}/u.test(entry))).toBe(true)
    const all = bench.logs().join("\n")
    expect(all).not.toContain(refusal.message)
    for (const secret of bench.secrets) expect(all).not.toContain(secret)
  })

const heldWake = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const first = accountOf(seed)
    const opens = adapter.epoch + 2 * HOUR + (seed % 7) * MINUTE
    const bench = yield* adapter.bench(seed, split(first, atLine(opens), atLine(opens + HOUR)))
    const launch = yield* bench.launch(adapter.model)
    // Held until the earliest opening time, not the latest.
    expect(launch.ok).toBe(false)
    if (!launch.ok) expect(launch.retryAt >= opens && launch.retryAt <= opens + WAKE_WITHIN_MS).toBe(true)
    const started = yield* bench.start(adapter.model)
    expect(Got.$match(started.got, { Served: () => "served", Held: ({ until }) => `held ${until >= opens && until <= opens + WAKE_WITHIN_MS}`, Failed: ({ message }) => `failed: ${message}` })).toBe("held true")
    expect(started.sent).toEqual([])
    const turns = bench.turns(started.session)
    const sent = bench.received().length
    // Not early.
    yield* bench.advance(opens - 1_000 - bench.now())
    expect([bench.turns(started.session) - turns, bench.received().length - sent]).toEqual([0, 0])
    // The window resets at its time: the backend reports the account open again.
    yield* bench.meter(first, open(opens))
    yield* bench.advance(1_000 + WAKE_WITHIN_MS)
    // Not never: woken then, served on the account that opened.
    expect(bench.turns(started.session) - turns).toBe(1)
    expect(bench.answered(started.session)).toBe(true)
    const woken = bench.received().slice(sent)
    expect(woken.length).toBeGreaterThan(0)
    expect(woken.every((each) => each.account === first && each.at >= opens)).toBe(true)
    // Not twice.
    yield* bench.advance(30 * MINUTE)
    expect(bench.turns(started.session) - turns).toBe(1)
    expect(bench.received().length - sent).toBe(woken.length)
  })

/** How long after a login is added the pool lists it at the latest (mods/pool/opencode/logins.ts CREDENTIALS_LIFE_MS, and a second). */
const LISTED_WITHIN_MS = 31_000

const added = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const opens = adapter.epoch + 2 * HOUR
    const bench = yield* adapter.bench(seed, { a: atLine(opens), b: Option.none(), refusal: Option.none() })
    expect((yield* bench.launch(adapter.model)).ok).toBe(false)
    yield* bench.add(open(adapter.epoch))
    yield* bench.advance(LISTED_WITHIN_MS)
    expect(yield* bench.launch(adapter.model)).toEqual({ ok: true })
    const starts = yield* Effect.forEach(Arr.range(1, 2), () => bench.start(adapter.model))
    expect(starts.map(served)).toEqual(["b", "b"])
    expect(bench.received().filter((each) => each.account === "a")).toEqual([])
  })

/** The rooms of one generated host: both usable, one at its hold line, both at theirs, and (a provider with a month) both past their own month lines. */
const generated = (adapter: Adapter, seed: number): Setup => {
  const epoch = adapter.epoch
  const kinds: ReadonlyArray<Setup> = [
    two(open(epoch), open(epoch)),
    two(atLine(epoch + 2 * HOUR), open(epoch)),
    two(atLine(epoch + 3 * HOUR), atLine(epoch + 2 * HOUR)),
    // Each past its OWN month line, from its own reset: 10% used a day into its month, 60% used half way.
    ...Arr.filter([two(pastMonth(epoch, 10, epoch + 29 * DAY), pastMonth(epoch, 60, epoch + 15 * DAY))], () => adapter.month),
  ]
  return Arr.getUnsafe(kinds, seed % kinds.length)
}

/** The line pool_available owes for a held start: the launch's own time and reason. */
const heldLine = (said: string, launch: Extract<Launch, { readonly ok: false }>) => `${said.slice(0, said.indexOf(": "))}: held until ${timeText(launch.retryAt)}: ${launch.reason}`

/** The verdict a line says: runs, held until a time for a reason, or neither. */
const saidOf = (row: Option.Option<string>) => Option.getOrElse(row, () => "no line for the model")

const available = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const bench = yield* adapter.bench(seed, generated(adapter, seed))
    // A first start's decision reads the meters; the answer below is asked a minute later, on read meters.
    yield* bench.launch(adapter.model)
    yield* bench.advance(61_000)
    const said = saidOf(yield* bench.available(adapter.model))
    const launch = yield* bench.launch(adapter.model)
    const started = yield* bench.start(adapter.model)
    const got = Got.$match(started.got, { Served: () => "runs", Held: () => "held", Failed: ({ message }) => `failed: ${message}` })
    // What the answer said is what the start's own decision said, and what the start then got.
    const verdict = Option.getOrElse(Option.map(Option.liftPredicate(launch, (each) => !each.ok), () => "held"), () => "runs")
    expect([seed % 4, verdict, got]).toEqual([seed % 4, verdict, verdict])
    if (launch.ok) expect([seed % 4, said.includes(": runs")]).toEqual([seed % 4, true])
    // Held: the same time, and the start's own reason (which names the window that holds each account).
    if (!launch.ok) expect([seed % 4, said]).toEqual([seed % 4, heldLine(said, launch)])
    // Asked again right after a held start, inside the same minute: never "runs".
    yield* bench.advance(5_000)
    const again = saidOf(yield* bench.available(adapter.model))
    if (got === "held") expect([seed % 4, again.includes(": runs"), again.includes(": held until ")]).toEqual([seed % 4, false, true])
  })

/** How old the readings are when the accounts pass their lines, minutes: inside the answer's minute-old evidence, and past what a start reads again. */
const STALE_MINUTES = [2, 6, 31] as const

const availableFresh = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const epoch = adapter.epoch
    const bench = yield* adapter.bench(seed, two(open(epoch), open(epoch)))
    yield* bench.launch(adapter.model)
    const stale = Arr.getUnsafe(STALE_MINUTES, seed % STALE_MINUTES.length)
    yield* bench.advance(stale * MINUTE)
    // Since the last reading every account passed a line of its own: its month line from its own reset, or its hold line.
    const month = adapter.month && seed % 2 === 1
    yield* bench.meter("a", Option.getOrElse(Option.liftPredicate(pastMonth(epoch, 10, epoch + 29 * DAY), () => month), () => atLine(epoch + 3 * HOUR)))
    yield* bench.meter("b", Option.getOrElse(Option.liftPredicate(pastMonth(epoch, 60, epoch + 15 * DAY), () => month), () => atLine(epoch + 4 * HOUR)))
    // Asked on the old readings (whatever it says); then a start is made on the readings the pool holds or reads.
    yield* bench.available(adapter.model)
    yield* bench.advance(5_000)
    const started = yield* bench.start(adapter.model)
    const got = Got.$match(started.got, { Served: () => "runs", Held: () => "held", Failed: ({ message }) => `failed: ${message}` })
    // Asked again in the same minute: what the next start's own decision says, its time and its reason.
    yield* bench.advance(5_000)
    const said = saidOf(yield* bench.available(adapter.model))
    const launch = yield* bench.launch(adapter.model)
    const verdict = Option.getOrElse(Option.map(Option.liftPredicate(launch, (each) => !each.ok), () => "held"), () => "runs")
    // A start that was held read the meters: the next start's decision is held too, never an older reading's "runs".
    expect([stale, month, got, verdict]).toEqual([stale, month, got, got])
    if (launch.ok) expect([stale, month, said.includes(": runs")]).toEqual([stale, month, true])
    // Held: the same time and the start's own reason; never "runs", never "unknown: a start reads the meters first".
    if (!launch.ok) expect([stale, month, said]).toEqual([stale, month, heldLine(said, launch)])
  })

/** A 429 of the law's model on `account` that names its end. */
const limited = (account: Account, until: number): Option.Option<Refusal> =>
  Option.some({ account, status: 429, type: "rate_limit_error", message: "limit reached", until })

/** What a start got in a word: its account, held until `at` (within the pool's own slack) or another time, or its error. */
const gotBy = (at: number) => (started: Started) =>
  Got.$match(started.got, {
    Served: ({ account }) => `${account}`,
    Held: ({ until }) => Option.getOrElse(Option.map(Option.liftPredicate(until, (time) => time >= at && time <= at + WAKE_WITHIN_MS), () => "held"), () => `held until ${timeText(until)}`),
    Failed: ({ message }) => `failed: ${message}`,
  })

const limitMoves = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const until = adapter.epoch + 2 * HOUR
    const first = accountOf(seed)
    const bench = yield* adapter.bench(seed, split(first, open(adapter.epoch), open(adapter.epoch), limited(first, until)))
    const starts = yield* Effect.forEach(Arr.range(1, 4), () => bench.start(adapter.model))
    // The start that met the limit went out on the other login too: no start ends held or in the provider's error.
    expect(starts.map(gotBy(until))).toEqual(Arr.makeBy(4, () => other(first)))
    yield* bench.advance(until - 5 * MINUTE - bench.now())
    expect(yield* bench.launch(adapter.model)).toEqual({ ok: true })
    expect(gotBy(until)(yield* bench.start(adapter.model))).toBe(other(first))
    const onFirst = bench.received().filter((each) => each.account === first)
    // Placement may choose the other login from the first start on; refused once, it is not tried before its time.
    expect(onFirst.length <= 1).toBe(true)
  })

const limitAlone = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const until = adapter.epoch + 2 * HOUR
    const bench = yield* adapter.bench(seed, { a: open(adapter.epoch), b: Option.none(), refusal: limited("a", until) })
    const starts = yield* Effect.forEach(Arr.range(1, 2), () => bench.start(adapter.model))
    expect(starts.map(gotBy(until))).toEqual(["held", "held"])
    expect(bench.received()).toHaveLength(1)
  })

const usageRefused = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const until = adapter.epoch + 2 * HOUR
    const bench = yield* adapter.bench(seed, two(open(adapter.epoch), open(adapter.epoch), limited("a", until)))
    yield* (yield* Effect.fromOption(bench.refuseUsage))("b")
    const first = yield* bench.start(adapter.model)
    // A fresh start after it, and its own decision.
    const fresh = yield* bench.start(adapter.model)
    const launch = yield* bench.launch(adapter.model)
    // Held until the first login opens: the other's own hold, however long, never puts that off.
    expect([first, fresh].map(gotBy(until))).toEqual(["held", "held"])
    expect(bench.received().map((each) => each.account)).toEqual(["a"])
    expect(launch.ok).toBe(false)
    if (launch.ok) return
    expect(launch.retryAt >= until && launch.retryAt <= until + WAKE_WITHIN_MS).toBe(true)
    // The reason names both logins, each with its own hold, by no id, label or key.
    const each = launch.reason.slice(launch.reason.indexOf("; each login: "))
    expect(each.match(/acct:[0-9a-f]{12}/gu) ?? []).toHaveLength(2)
    expect(each).toContain(`refused ${adapter.model} until `)
    expect(each).toMatch(/its key or token is refused until it is renewed|\(unauthorized\)/u)
    for (const secret of bench.secrets) expect(launch.reason).not.toContain(secret)
    // At its time the first login serves again.
    yield* bench.advance(until + WAKE_WITHIN_MS - bench.now())
    expect(bench.answered(first.session)).toBe(true)
  })

const connectedWakes = (adapter: Adapter) => ({ seed, expect }: Run) =>
  Effect.gen(function* () {
    const until = adapter.epoch + 2 * HOUR
    const bench = yield* adapter.bench(seed, { a: open(adapter.epoch), b: Option.none(), refusal: limited("a", until) })
    const started = yield* bench.start(adapter.model)
    expect(gotBy(until)(started)).toBe("held")
    const turns = bench.turns(started.session)
    yield* bench.connect(open(adapter.epoch))
    yield* bench.advance(2 * MINUTE)
    // Long before the first login's time: the held start goes out on the new login.
    expect([bench.turns(started.session) - turns, bench.answered(started.session), bench.received().map((each) => each.account)]).toEqual([1, true, ["a", "b"]])
    // Not twice: the first login's own time wakes nothing more.
    yield* bench.advance(3 * HOUR)
    expect([bench.turns(started.session) - turns, bench.received().length]).toEqual([1, 2])
  })

const BODIES: Readonly<Record<LawName, (adapter: Adapter) => (run: Run) => Effect.Effect<void, unknown>>> = {
  placed,
  skipped,
  refused,
  "refused-kept": refusedKept,
  "refused-logged": refusedLogged,
  "held-wake": heldWake,
  added,
  available,
  "available-fresh": availableFresh,
  "limit-moves": limitMoves,
  "limit-alone": limitAlone,
  "usage-refused": usageRefused,
  "connected-wakes": connectedWakes,
}

const TITLES: Readonly<Record<LawName, string>> = {
  placed: "(a) both accounts are placed over a run of starts: neither starves while usable",
  skipped: "(b) an account at a hold line is skipped and the other used",
  refused: "(c) a model refused on one account fails over to the other, and the refusal is remembered for that account and model",
  "refused-kept": "(c) an account that refuses one model still serves another; the refused model's start is held, never ended in error",
  "refused-logged": "(c) an unclassified 4xx on a model request is logged with its status and error type, the account as acct:<12-hex>, no body text",
  "held-wake": "(d) every account held: the start is held until the earliest opening time and woken exactly once then",
  added: "(e) an account added while the server runs is used without a restart",
  available: "(f) pool_available's answer for a model is what the next start gets",
  "available-fresh": "(f) asked in the same minute as a start made after its accounts passed their own lines, pool_available says what that start got: held, its time and reason",
  "limit-moves": "(g) an account refused for a limit gives way to the other in the same start, and is not tried again before the limit's end",
  "limit-alone": "(g) an account refused for a limit with no other: its starts are held until the limit's end, and nothing more is sent",
  "usage-refused": "(h) an account refused for a limit beside one whose usage read is refused: the start is held, and its reason names each login's own hold",
  "connected-wakes": "(i) a start held on the only account goes out on an account connected meanwhile, woken once",
}

/** Registers `laws` of the one pool law for `adapter`, in the file `file` (as `bun test` names it): a provider's files split the laws so each keeps its CPU budget. */
export const poolLaw = (file: string, adapter: Adapter, laws: ReadonlyArray<LawName>) => {
  const { seeded } = simulationRunner(file)
  const within = Option.getOrElse(Option.fromUndefinedOr(adapter.within), () => (body: Effect.Effect<void, unknown>) => body)
  for (const law of laws) seeded(`${adapter.name}: ${TITLES[law]}`, (run) => within(BODIES[law](adapter)(run)))
}