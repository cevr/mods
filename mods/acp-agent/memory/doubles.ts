// In-memory doubles of the acp-agent contracts, for the tests: an agent that
// answers each prompt with the next scripted turn end, a cell that echoes,
// sessions and a pool that record what they were told, and a usage record
// in a Ref.
import { Array as Arr, Effect, Layer, Option, Ref } from "effect"
import { Agents, Cells, type Delivery, Groups, PoolQuota, Sessions, type TurnEnd, UsageLog } from "../service.ts"
import type { Quota, Turn } from "../usage.ts"

/** What the doubles saw: deliveries, prompts, pool calls and how many agents are open. */
export interface Seen {
  readonly deliveries: Ref.Ref<ReadonlyArray<Delivery>>
  readonly prompts: Ref.Ref<ReadonlyArray<string>>
  readonly pool: Ref.Ref<ReadonlyArray<string>>
  readonly open: Ref.Ref<number>
  readonly turns: Ref.Ref<ReadonlyArray<Turn>>
  readonly quota: Ref.Ref<Quota>
  /** The agy groups recorded as running. */
  readonly groups: Ref.Ref<ReadonlyArray<number>>
}

export const makeSeen = Effect.gen(function* () {
  const seen: Seen = {
    deliveries: yield* Ref.make<ReadonlyArray<Delivery>>([]),
    prompts: yield* Ref.make<ReadonlyArray<string>>([]),
    pool: yield* Ref.make<ReadonlyArray<string>>([]),
    open: yield* Ref.make(0),
    turns: yield* Ref.make<ReadonlyArray<Turn>>([]),
    quota: yield* Ref.make<Quota>({}),
    groups: yield* Ref.make<ReadonlyArray<number>>([]),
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
export const layer = (seen: Seen, script: ReadonlyArray<TurnEnd>, gate: Effect.Effect<void> = Effect.void) => {
  const next = Ref.makeUnsafe(0)
  const agents = Layer.succeed(
    Agents,
    Agents.of({
      open: () =>
        Effect.gen(function* () {
          yield* Ref.update(seen.open, (n) => n + 1)
          yield* Effect.addFinalizer(() => Ref.update(seen.open, (n) => n - 1))
          return {
            conversationId: "conv-1",
            model: "gemini-test",
            tier: Option.some("Pro"),
            prompt: (text: string) =>
              Effect.gen(function* () {
                yield* Ref.update(seen.prompts, (all) => [...all, text])
                yield* gate
                const index = yield* Ref.getAndUpdate(next, (n) => n + 1)
                return Option.getOrElse(Arr.get(script, Math.min(index, script.length - 1)), () => done("", 0, 0))
              }),
          }
        }),
    }),
  )
  return Layer.merge(agents, around(seen))
}

/** Doubles of every contract but the agent: a cell that echoes, and sessions, a pool and a usage record that keep what they are told. */
export const around = (seen: Seen) => {
  const cells = Layer.succeed(Cells, Cells.of({ run: (sessionID, code) => Effect.succeed({ ok: true, text: `${sessionID} ran ${code}` }) }))
  const children = Ref.makeUnsafe(0)
  const sessions = Layer.succeed(
    Sessions,
    Sessions.of({
      child: (_parent, _title, directory) =>
        Ref.updateAndGet(children, (n) => n + 1).pipe(
          Effect.map((n) => ({ sessionID: `ses_child${n}`, directory: Option.getOrElse(directory, () => "/lane") })),
        ),
      deliver: (delivery) => Ref.update(seen.deliveries, (all) => [...all, delivery]),
    }),
  )
  const pool = Layer.succeed(
    PoolQuota,
    PoolQuota.of({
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
  return Layer.mergeAll(cells, sessions, pool, usage, groups)
}
