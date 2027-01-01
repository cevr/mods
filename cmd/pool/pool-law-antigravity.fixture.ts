// Antigravity (agy) under the one pool law (pool-law.fixture.ts): two agy logins on the path an agy start takes
// today, in memory. No agy runs and no profile is read: the agent is a double that answers by login, the logins'
// usage is the law's rooms, and the clock is a test's.
//
// The path, as cmd/pool/antigravity/host.ts and cmd/acp-agent/server.ts compose it: the pool answers each login's
// width from its readings (mods/pool/antigravity/logins.ts `widthsOf`, the gate's `logins`); the acp-agent plugin's
// own start decision picks the login (mods/acp-agent/admission.ts `admit`, through model.ts `Workers`); the pool's
// `pool_available` line says that plugin's quote (mods/pool/antigravity/wiring.ts `availableLine`). The pool's
// placement (model.ts `Pool.place`, `reserveLaunch`, `available`) is not on it: where the law goes red here, that is
// the seam agy bypasses.
import { Array as Arr, Clock, Context, Duration, Effect, Exit, Layer, Logger, Option, Ref, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Quote } from "@dotfiles/opencode-acp-agent/admission"
import { around, done, makeSeen, OFFERED, homeOf } from "@dotfiles/opencode-acp-agent/memory/doubles"
import * as Model from "@dotfiles/opencode-acp-agent/model"
import { Said } from "@dotfiles/opencode-acp-agent/acp"
import { Agents, PoolQuota, type TurnEnd } from "@dotfiles/opencode-acp-agent/service"
import * as AgyLogins from "@dotfiles/opencode-pool/antigravity/logins"
import * as AgyWiring from "@dotfiles/opencode-pool/antigravity/wiring"
import { type Account, type Adapter, ANSWER, BODY_TEXT, type Bench, DAY, Got, type Received, type Room, type Setup, UNCLASSIFIED_TYPE } from "./pool-law.fixture.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath holds a start. */
const EPOCH = Date.parse("2026-12-02T17:00:00Z")
const MODEL = Arr.getUnsafe(OFFERED, 0)
const OTHER_MODEL = Arr.getUnsafe(OFFERED, 1)
const NAMES: ReadonlyArray<Account> = ["a", "b"]
const LABELS: Readonly<Record<Account, string>> = { a: "law-agy-login-alpha-1f6b", b: "law-agy-login-beta-2a7c" }
const GEMINI = "Gemini Models"

/** Let the workers' fibers run (the clock stands still: only fibers move). */
const settle = Effect.forEach(Arr.range(1, 200), () => Effect.yieldNow, { discard: true })

/** One run's scope and log lines: `within` makes them, the run's bench reads them. */
interface Run {
  scope: Option.Option<Scope.Closeable>
  logs: Array<string>
}
const run: Run = { scope: Option.none(), logs: [] }
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const logger = Logger.make(({ message }) => void run.logs.push(printed(message)))

const within = (body: Effect.Effect<void, unknown>) =>
  Effect.acquireUseRelease(
    Effect.tap(Scope.make(), (scope) => Effect.sync(() => { run.scope = Option.some(scope); run.logs = [] })),
    () => body,
    (scope, exit) => Scope.close(scope, exit),
  ).pipe(Effect.provide(Logger.layer([logger])), Effect.provide(TestClock.layer()))

interface Turn {
  exit: Option.Option<Exit.Exit<unknown, unknown>>
  readonly said: Array<string>
  readonly holds: Array<{ readonly reason: string; readonly until: number }>
}

const benchOn = (setup: Setup, read: boolean) =>
  Effect.gen(function* () {
    const scope = yield* Effect.fromOption(run.scope)
    yield* TestClock.setTime(EPOCH)
    const clock = { now: EPOCH }
    const seen = yield* makeSeen
    const rooms = new Map<Account, Room>([["a", setup.a], ...Option.toArray(Option.map(setup.b, (b) => ["b", b] as const))])
    yield* Ref.set(seen.logins, [...rooms.keys()].map((account) => LABELS[account]))
    const received: Array<Received> = []
    const turns = new Map<string, Turn>()
    const current = { session: "", starts: 0 }
    const accountOf = (home: string) => Arr.findFirst(NAMES, (account) => homeOf(LABELS[account]) === home)

    // The agent: it answers on the login whose home it was opened in, and refuses the law's model where the setup says.
    const agents = Layer.succeed(
      Agents,
      Agents.of({
        open: (where) =>
          Effect.gen(function* () {
            yield* Ref.update(seen.homes, (all) => [...all, where.home])
            const account = yield* Effect.orDie(Effect.fromOption(accountOf(where.home)))
            const model = Option.getOrElse(where.model, () => MODEL)
            return {
              conversationId: `conv-${current.starts}`,
              model,
              tier: Option.some("Pro"),
              models: OFFERED,
              resumed: Option.isSome(where.resume),
              prompt: (_text: string, onSaid: (said: Said) => Effect.Effect<void> = () => Effect.void) =>
                Effect.gen(function* () {
                  received.push({ session: current.session, account, model, at: yield* Clock.currentTimeMillis })
                  const refusal = Option.filter(setup.refusal, (each) => each.account === account && model === MODEL)
                  if (Option.isSome(refusal))
                    return { stopReason: "error", text: "", usage: Option.none(), error: Option.some(`${refusal.value.status} ${refusal.value.type}: ${refusal.value.message}`) } satisfies TurnEnd
                  yield* onSaid(Said.Text({ delta: ANSWER }))
                  return done(ANSWER, 1, 1)
                }),
              cancel: Effect.void,
            }
          }),
      }),
    )

    // The pool's side of an agy start: each login's width from its reading, by the pool's own rule (read now).
    const seenOf = (account: Account, room: Room, now: number): AgyLogins.LoginSeen =>
      AgyLogins.afterRead(
        { label: LABELS[account], history: [], last: Option.none(), failedSince: Option.none() },
        now,
        AgyLogins.LoginRead.cases.Read.make({
          windows: AgyLogins.windowsOf([
            { group: GEMINI, span: "5h", used: room.short / 100, resetAt: room.opensAt },
            { group: GEMINI, span: "weekly", used: 0.05, resetAt: EPOCH + 4 * DAY },
          ]),
        }),
      )
    const view: AgyLogins.LoginsView = {
      labels: Ref.get(seen.logins),
      // Not read: the logins are listed and no reading of any is kept, as after a server restart.
      seen: Effect.map(Clock.currentTimeMillis, (now) => Arr.filter([...rooms], () => read).map(([account, room]) => seenOf(account, room, now))),
      spends: () => Effect.succeed([]),
      start: Effect.succeed({}),
    }
    const widths = Effect.flatMap(Clock.currentTimeMillis, (now) => AgyLogins.widthsOf(Option.some(view), now)).pipe(
      Effect.map(Option.map((logins) => ({ allowed: true, text: "", logins }))),
    )
    const pool = Layer.succeed(
      PoolQuota,
      PoolQuota.of({
        widths: () => widths,
        quoted: widths,
        record: (text) => Ref.update(seen.pool, (all) => [...all, `record ${text}`]),
        started: (sessionID) => Ref.update(seen.pool, (all) => [...all, `started ${sessionID}`]),
        ended: (sessionID) => Ref.update(seen.pool, (all) => [...all, `ended ${sessionID}`]),
      }),
    )
    const services = yield* Layer.buildWithScope(Layer.provide(Model.layer(), Layer.merge(around(seen), Layer.merge(agents, pool))), scope)
    const workers = Context.get(services, Model.Workers)

    const answered = (session: string) =>
      Option.exists(Option.fromUndefinedOr(turns.get(session)), (turn) => Option.exists(turn.exit, Exit.isSuccess) && turn.said.join("").includes(ANSWER))
    const gotOf = (session: string, turn: Turn, admitted: Option.Option<{ readonly reason: string; readonly until: number }>) => {
      const sent = received.filter((each) => each.session === session)
      const on = Option.filter(Arr.last(sent), () => answered(session))
      if (Option.isSome(on)) return Got.Served({ account: on.value.account })
      const held = Option.orElse(Arr.last(turn.holds), () => admitted)
      if (Option.isNone(turn.exit) && Option.isSome(held)) return Got.Held(held.value)
      return Got.Failed({ message: Option.match(turn.exit, { onNone: () => "the turn neither ended nor was held", onSome: (exit) => `the turn ended with no answer: ${printed(exit)} ${turn.said.join("")}` }) })
    }
    const quote = Effect.map(workers.quote, (asked) => asked)

    return {
      now: () => clock.now,
      advance: (ms) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.millis(ms))
          clock.now += ms
          yield* settle
        }),
      start: (model) =>
        Effect.gen(function* () {
          current.starts += 1
          const session = `ses_law_${current.starts}`
          current.session = session
          const turn: Turn = { exit: Option.none(), said: [], holds: [] }
          turns.set(session, turn)
          const admitted = yield* workers.admit(session)
          yield* workers
            .turn({
              model: Option.some(model),
              sessionID: session,
              prompt: "do the work",
              text: (delta) => Effect.sync(() => void turn.said.push(delta)),
              hold: (reason, until) =>
                Effect.gen(function* () {
                  turn.holds.push({ reason, until })
                  yield* Effect.sleep(Duration.millis(Math.max(until - (yield* Clock.currentTimeMillis), 0)))
                }),
            })
            .pipe(Effect.exit, Effect.tap((exit) => Effect.sync(() => void (turn.exit = Option.some(exit)))), Effect.forkIn(scope))
          yield* settle
          return { session, got: gotOf(session, turn, admitted), sent: received.filter((each) => each.session === session) }
        }),
      received: () => received,
      turns: (session) => received.filter((each) => each.session === session).length,
      answered,
      available: () =>
        Effect.map(quote, (asked) =>
          Arr.head(
            AgyWiring.availableLine(
              Option.some({
                quote: Quote.match(asked.quote, {
                  Runs: ({ untracked }) => AgyWiring.AgyQuote.cases.Runs.make(Option.match(Option.fromUndefinedOr(untracked), { onNone: () => ({}), onSome: (why) => ({ untracked: why }) })),
                  Held: ({ reason, until }) => AgyWiring.AgyQuote.cases.Held.make({ reason, until }),
                }),
                labels: asked.labels,
              }),
              Option.none(),
            ).lines,
          )),
      launch: () =>
        Effect.map(quote, (asked) =>
          Quote.match(asked.quote, {
            Runs: () => ({ ok: true as const }),
            Held: ({ reason, until }) => ({ ok: false as const, retryAt: until, reason }),
          })),
      meter: (account, room) => Effect.sync(() => void rooms.set(account, room)),
      add: (room) =>
        Effect.gen(function* () {
          rooms.set("b", room)
          yield* Ref.update(seen.logins, (all) => [...all, LABELS.b])
        }),
      connect: (room) =>
        Effect.gen(function* () {
          rooms.set("b", room)
          yield* Ref.update(seen.logins, (all) => [...all, LABELS.b])
        }),
      // agy reads its own usage in its own process: the pool sends no read of a login's that could be refused.
      refuseUsage: Option.none(),
      logs: () => run.logs,
      secrets: Object.values(LABELS),
    } satisfies Bench
  })

const bench = (_seed: number, setup: Setup) => benchOn(setup, true)

/** pool_available's agy line on a host just restarted (two logins listed, no usage of either read yet), given to `read` inside one run. */
export const unread = (setup: Setup, read: (line: string) => void) =>
  within(Effect.gen(function* () {
    const made = yield* benchOn(setup, false)
    read(Option.getOrElse(yield* made.available(), () => "no agy line"))
  }))

export const adapter: Adapter = {
  name: "antigravity",
  epoch: EPOCH,
  model: MODEL,
  otherModel: OTHER_MODEL,
  month: false,
  // Assumed, not observed (mods/pool/SPEC.md): agy names no HTTP status; the turn's error carries these words.
  refusals: (account) => [{ account, status: 403, type: "permission_error", message: `This account may not use ${MODEL}.` }],
  unclassified: (account) => ({ account, status: 422, type: UNCLASSIFIED_TYPE, message: BODY_TEXT }),
  bench,
  within,
}