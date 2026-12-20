// In-memory doubles of the acp-agent contracts, for the tests: an agent that
// answers each prompt with the next scripted turn end, a cell that echoes,
// sessions and a pool that record what they were told, and a usage record
// in a Ref.
import { Array as Arr, Duration, Effect, Layer, Option, Order, Ref } from "effect"
import type { PoolWidth } from "../admission.ts"
import type { Week } from "../logins.ts"
import { AgyCli, type SharedReading, UsageShare, Agents, Cells, EvenPace, Groups, LoginHomes, ModelsRead, NeedsSignIn, PoolQuota, Sessions, SignInEnd, type TurnEnd, UsageLog, UsageRead } from "../service.ts"
import type { Quota, Turn } from "../usage.ts"
import { Said } from "../acp.ts"
import { agyLaw, lawLayer } from "../opencode/law.ts"

/** The pool's own law over agy's logins (pure), for a test that decides a start by itself (admission.ts `admit`). */
export const poolLaw = agyLaw

/** What the doubles saw: prompts, pool calls and how many agents are open. */
export interface Seen {
  readonly prompts: Ref.Ref<ReadonlyArray<string>>
  readonly pool: Ref.Ref<ReadonlyArray<string>>
  readonly open: Ref.Ref<number>
  readonly turns: Ref.Ref<ReadonlyArray<Turn>>
  readonly quota: Ref.Ref<Quota>
  /** The agy groups recorded as running. */
  readonly groups: Ref.Ref<ReadonlyArray<number>>
  /** The logins there are, by label. */
  readonly logins: Ref.Ref<ReadonlyArray<string>>
  /** What /usage answers in each login's home (by label); a login not named reads nothing. */
  readonly usage: Ref.Ref<ReadonlyMap<string, UsageRead>>
  /** Each /usage read, by label, in order. */
  readonly reads: Ref.Ref<ReadonlyArray<string>>
  /** The labels whose homes have no sign-in for an agent to start in. */
  readonly signedOut: Ref.Ref<ReadonlyArray<string>>
  /** What `agy models` answers: none for the double's own list (OFFERED), else a set state (not installed, signed out). */
  readonly models: Ref.Ref<Option.Option<ModelsRead>>
  /** The model agy opens a conversation on when none is named (its default). */
  readonly current: Ref.Ref<string>
  /** The home each agent opened in, in order. */
  readonly homes: Ref.Ref<ReadonlyArray<string>>
  /** The folder every session the host made sits in (an external agent's child runs there). */
  readonly lane: Ref.Ref<string>
  /** When each login was last signed in through AgyCli.signIn (its mark), by label. */
  readonly signedInAt: Ref.Ref<ReadonlyMap<string, number>>
  /** The usage share's readings, by label. */
  readonly shared: Ref.Ref<ReadonlyMap<string, SharedReading>>
  /** Each session's note as it stands, by session. */
  readonly notes: Ref.Ref<ReadonlyMap<string, string>>
  /** How long a /usage read takes (on the clock), by label: zero when not named, or long, as an agy that hangs. */
  readonly usageTakes: Ref.Ref<ReadonlyMap<string, Duration.Duration>>
  /** The pool's answer for an agy start: none (the pool tracks no agy login here) until a test sets one. */
  readonly widths: Ref.Ref<Option.Option<PoolWidth>>
  /** The pool's answer for the start of a session whose run its orchestrator forced, by session: the gate answers such a start so. */
  readonly forced: Ref.Ref<ReadonlyMap<string, PoolWidth>>
  /** Each hold's end marked on a session (decider/child-hold.ts), in order: the session and when. */
  readonly holdEnds: Ref.Ref<ReadonlyArray<readonly [string, number]>>
  /** Each session's own messages as the host would show them, for a turn that must tell a task from a notice (none: the prompt decides). */
  readonly messages: Ref.Ref<ReadonlyMap<string, ReadonlyArray<{ readonly type: string; readonly text?: string }>>>
}

export const makeSeen = Effect.gen(function* () {
  const seen: Seen = {
    prompts: yield* Ref.make<ReadonlyArray<string>>([]),
    pool: yield* Ref.make<ReadonlyArray<string>>([]),
    open: yield* Ref.make(0),
    turns: yield* Ref.make<ReadonlyArray<Turn>>([]),
    quota: yield* Ref.make<Quota>({}),
    groups: yield* Ref.make<ReadonlyArray<number>>([]),
    logins: yield* Ref.make<ReadonlyArray<string>>(["main"]),
    usage: yield* Ref.make<ReadonlyMap<string, UsageRead>>(new Map()),
    reads: yield* Ref.make<ReadonlyArray<string>>([]),
    signedOut: yield* Ref.make<ReadonlyArray<string>>([]),
    models: yield* Ref.make<Option.Option<ModelsRead>>(Option.none()),
    current: yield* Ref.make("gemini-4-neon-high"),
    homes: yield* Ref.make<ReadonlyArray<string>>([]),
    lane: yield* Ref.make("/lane"),
  signedInAt: yield* Ref.make<ReadonlyMap<string, number>>(new Map()),
  shared: yield* Ref.make<ReadonlyMap<string, SharedReading>>(new Map()),
    notes: yield* Ref.make<ReadonlyMap<string, string>>(new Map()),
    usageTakes: yield* Ref.make<ReadonlyMap<string, Duration.Duration>>(new Map()),
    widths: yield* Ref.make(Option.none<PoolWidth>()),
    forced: yield* Ref.make<ReadonlyMap<string, PoolWidth>>(new Map()),
    messages: yield* Ref.make<ReadonlyMap<string, ReadonlyArray<{ readonly type: string; readonly text?: string }>>>(new Map()),
    holdEnds: yield* Ref.make<ReadonlyArray<readonly [string, number]>>([]),
  }
  return seen
})

/** A turn end that is done with `text` and `input`/`output` tokens. */
export const done = (text: string, input: number, output: number): TurnEnd => ({
  stopReason: "end_turn",
  text,
  usage: Option.some({ inputTokens: input, outputTokens: output }),
  error: Option.none(),
})

/** A turn end that found the quota used up, resetting at `resetAt`. */
export const exhausted = (resetAt: string): TurnEnd => ({
  stopReason: "error",
  text: "",
  usage: Option.none(),
  error: Option.some(`reason:QUOTA_EXHAUSTED quotaResetTimeStamp:${resetAt}`),
})

/**
 * Doubles of every contract the workers need. The agent answers prompts with `script` in turn (the last one again
 * once it runs out) after `gate` opens, so a test can hold a worker mid-turn; each open counts while its scope lasts.
 */
/** The models the double's agy offers. */
export const OFFERED: ReadonlyArray<string> = ["gemini-4-neon-high", "gemini-helium-high"]

export const layer = (seen: Seen, script: ReadonlyArray<TurnEnd>, gate: Effect.Effect<void> = Effect.void) => {
  const next = Ref.makeUnsafe(0)
  const agents = Layer.succeed(
    Agents,
    Agents.of({
      open: (where) =>
        Effect.gen(function* () {
          yield* Ref.update(seen.homes, (all) => [...all, where.home])
          if ((yield* Ref.get(seen.signedOut)).some((label) => where.home === homeOf(label))) return yield* new NeedsSignIn()
          yield* Ref.update(seen.open, (n) => n + 1)
          yield* Effect.addFinalizer(() => Ref.update(seen.open, (n) => n - 1))
          return {
            conversationId: "conv-1",
            model: yield* Option.match(where.model, { onSome: Effect.succeed, onNone: () => Ref.get(seen.current) }),
            tier: Option.some("Pro"),
            models: OFFERED,
            resumed: Option.isSome(where.resume),
            prompt: (text: string, onSaid: (said: Said) => Effect.Effect<void> = () => Effect.void) =>
              Effect.gen(function* () {
                yield* Ref.update(seen.prompts, (all) => [...all, text])
                yield* gate
                const index = yield* Ref.getAndUpdate(next, (n) => n + 1)
                const end = Option.getOrElse(Arr.get(script, Math.min(index, script.length - 1)), () => done("", 0, 0))
                yield* Effect.when(onSaid(Said.Text({ delta: end.text })), Effect.succeed(end.text !== ""))
                return end
              }),
            cancel: Effect.void,
          }
        }),
    }),
  )
  return Layer.merge(agents, around(seen))
}

/** Doubles of every contract but the agent: a cell that echoes, sessions in one folder, and a pool and a usage record that keep what they are told. */
export const around = (seen: Seen) => {
  const cells = Layer.succeed(Cells, Cells.of({ run: (sessionID, code) => Effect.succeed({ ok: true, text: `${sessionID} ran ${code}` }) }))
  const sessions = Layer.succeed(
    Sessions,
    Sessions.of({
      info: (sessionID) => Effect.map(Ref.get(seen.lane), (directory) => ({ directory, title: `child ${sessionID}` })),
      runsOn: () => Effect.void,
      note: (sessionID, note) =>
        Ref.modify(seen.notes, (all) => {
          const next = new Map(all)
          Option.match(note, { onNone: () => next.delete(sessionID), onSome: (line) => next.set(sessionID, line) })
          return [all.get(sessionID) !== next.get(sessionID), next]
        }),
      messages: (sessionID) => Effect.map(Ref.get(seen.messages), (all) => Option.fromUndefinedOr(all.get(sessionID))),
    holdEnded: (sessionID, at) => Ref.update(seen.holdEnds, (all) => [...all, [sessionID, at] as const]),
    }),
  )
  const pool = Layer.succeed(
    PoolQuota,
    PoolQuota.of({
      widths: (sessionID) => Effect.flatMap(Ref.get(seen.forced), (forced) => Option.match(Option.fromUndefinedOr(forced.get(sessionID)), { onNone: () => Ref.get(seen.widths), onSome: (answer) => Effect.succeed(Option.some(answer)) })),
      quoted: Ref.get(seen.widths),
      record: (text) => Ref.update(seen.pool, (all) => [...all, `record ${text}`]),
      started: (sessionID) => Ref.update(seen.pool, (all) => [...all, `started ${sessionID}`]),
      ended: (sessionID) => Ref.update(seen.pool, (all) => [...all, `ended ${sessionID}`]),
    }),
  )
  const usage = Layer.succeed(
    UsageLog,
    UsageLog.of({
      add: (turn) => Ref.update(seen.turns, (all) => [...all, turn]),
      turns: Ref.get(seen.turns),
      quota: Ref.get(seen.quota),
      setQuota: (quota) => Ref.set(seen.quota, quota),
    }),
  )
  const groups = Layer.succeed(
    Groups,
    Groups.of({
      started: (pid) => Ref.update(seen.groups, (all) => [...all, pid]),
      ended: (pid) => Ref.update(seen.groups, (all) => all.filter((kept) => kept !== pid)),
      reap: Effect.succeed(0),
    }),
  )
  const homes = Layer.succeed(
    LoginHomes,
    LoginHomes.of({ labels: Ref.get(seen.logins), home: homeOf, make: (label) => Effect.as(Ref.update(seen.logins, (all) => [...all, label]), homeOf(label)) }),
  )
  const cli = Layer.succeed(
    AgyCli,
    AgyCli.of({
      models: () => Effect.map(Ref.get(seen.models), (read) => Option.getOrElse(read, () => ModelsRead.cases.Listed.make({ models: OFFERED }))),
      signedInAt: (home) => Effect.map(Ref.get(seen.signedInAt), (all) => Option.fromUndefinedOr(all.get(home.slice(HOMES.length)))),
      usage: (home) =>
        Effect.gen(function* () {
          const label = home.slice(HOMES.length)
          yield* Ref.update(seen.reads, (all) => [...all, label])
          // agy's /usage is a process: its answer comes later, as other fibers run.
          yield* Effect.yieldNow
          const takes = Option.getOrElse(Option.fromUndefinedOr((yield* Ref.get(seen.usageTakes)).get(label)), () => Duration.zero)
          if (Duration.isGreaterThan(takes, Duration.zero)) yield* Effect.sleep(takes)
          const answers = yield* Ref.get(seen.usage)
          return Option.getOrElse(Option.fromUndefinedOr(answers.get(label)), () => UsageRead.cases.NotRead.make({ why: "the double has no reading" }))
        }),
      signIn: () => Effect.succeed(SignInEnd.cases.AlreadySignedIn.make({})),
      signOut: () => Effect.succeed(true),
    }),
  )
  // Every week is on the even line, the least used furthest under it (logins.test.ts holds the pace law; opencode/pool.test.ts the pool's line).
  const even = Layer.succeed(
    EvenPace,
    EvenPace.of({ pace: (weeks) => ({ eligible: Arr.sort(weeks, Order.mapInput(Order.Number, (week: Week) => week.used)).map((week) => week.credentialID), retryAt: Option.none() }) }),
  )
  // The pool's own law: pure, so the tests place and refuse by the one the server runs.
  return Layer.mergeAll(cells, sessions, pool, usage, groups, homes, cli, even, lawLayer, memoryShare(seen))
}

/** The usage share in memory: one instance's own, never claimed by another. */
export const memoryShare = (seen: Seen) =>
  Layer.succeed(
    UsageShare,
    UsageShare.of({
      last: (label) => Effect.map(Ref.get(seen.shared), (all) => Option.fromUndefinedOr(all.get(label))),
      claim: () => Effect.succeed(true),
      release: () => Effect.void,
      publish: (label, reading) => Ref.update(seen.shared, (all) => new Map(all).set(label, reading)),
    }),
  )

/** Where the doubles keep the logins' homes. */
const HOMES = "/logins/"

/** A login's home in the doubles. */
export const homeOf = (label: string) => `${HOMES}${label}`
