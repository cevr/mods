// The retry contract (README "What a retry of a call gets") in every cell and
// EVERY retry order: a series of one to four rounds, each answered, then the
// rounds' calls retried in each permutation, at each of the table's columns.
// The identity rule beside it: no review made by a retry ever has an id that
// was handed out before, and a receipt's id answers only its own call.
import { expect } from "bun:test"
import { Effect, Match, Option } from "effect"
import { RETAIN_MS, SERIES_RETAIN_MS, TOMBSTONE_MS } from "@dotfiles/opencode-leaf/model"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, machine, plugin, resultJson, reviewIdOf, script, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Every order of `items`. */
const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  Match.value(items.length <= 1).pipe(
    Match.when(true, () => [items]),
    Match.orElse(() => items.flatMap((item, at) => permutations(items.filter((_, other) => other !== at)).map((rest) => [item, ...rest]))),
  )

/** The table's columns: how long after the newest round ended the retries come; the reconciler passes when a prune falls due. */
const COLUMNS = {
  kept: RETAIN_MS - 8 * HOUR,
  "series lives": RETAIN_MS + DAY + 2 * HOUR,
  "series forgotten": SERIES_RETAIN_MS + DAY + 2 * HOUR,
  "tombstone forgotten": SERIES_RETAIN_MS + TOMBSTONE_MS + 2 * DAY,
} as const
type Column = keyof typeof COLUMNS
const COLUMN_NAMES: ReadonlyArray<Column> = ["kept", "series lives", "series forgotten", "tombstone forgotten"]

/** What the README's table says a retry of round `round` of a series of `rounds` gets. */
const cell = (column: Column, round: number, rounds: number) =>
  Match.value(column).pipe(
    Match.when("kept", () => "replays"),
    Match.when("series lives", () => Match.value(round === rounds).pipe(Match.when(true, () => "replays"), Match.orElse(() => "conflict"))),
    Match.when("series forgotten", () => "new round 1"),
    Match.orElse(() => Match.value(round === 1).pipe(Match.when(true, () => "new round 1"), Match.orElse(() => "conflict"))),
  )

/** One world: a series of `rounds`, then the retries in `order` after `column`'s wait. What each got, and the ids seen. */
const scenario = (rounds: number, column: Column, order: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const m = machine()
    const world = World.make({ seed: 9101 + rounds, script })
    yield* world.load(plugin(m), { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const ids: Array<string> = []
    const outputs: Array<string> = []
    const call = (round: number) =>
      world.toolAgain(
        session,
        { messageID: `msg_${round}`, callID: `call_${round}` },
        PLAN,
        Option.match(Option.filter(Option.fromUndefinedOr(ids[round - 2]), () => round > 1), {
          onNone: () => ({ path: "n.md" }),
          onSome: (revises) => ({ path: "n.md", revises }),
        }),
      )
    for (let round = 1; round <= rounds; round += 1) {
      m.files.set("n.md", `# round ${round}\n`)
      const answer = yield* call(round)
      // Each round is a receipt: a refusal here would make the table's rows meaningless.
      expect([round, answer.error]).toEqual([round, false])
      ids.push(yield* Effect.fromOption(reviewIdOf(answer.output)))
      outputs.push(answer.output)
      yield* leafWrites(m, ids[round - 1] ?? "", resultJson("request_changes"))
      yield* world.advance(HOUR)
    }
    yield* world.advance(COLUMNS[column])
    m.files.set("n.md", "# the retried submission\n")
    const got: Record<number, string> = {}
    const made: Array<string> = []
    for (const round of order) {
      const answer = yield* call(round)
      const id = reviewIdOf(answer.output)
      if (!answer.error && answer.output === outputs[round - 1]) got[round] = "replays"
      else if (answer.error && answer.output.includes("conflict")) got[round] = "conflict"
      else if (!answer.error && answer.output.includes("(plan, round 1) is recorded")) {
        got[round] = "new round 1"
        Option.map(id, (each) => made.push(each))
      } else got[round] = `other: ${answer.output.slice(0, 160)}`
    }
    return { got, ids, made }
  })

Seed.simulationTest(
  "every cell of the retry contract holds in every retry order, for series of one to four rounds; a retry's new review never has an id handed out before",
  Effect.gen(function* () {
    let worlds = 0
    for (const rounds of [1, 2, 3, 4]) {
      const all = Array.from({ length: rounds }, (_, at) => at + 1)
      for (const column of COLUMN_NAMES) {
        for (const order of permutations(all)) {
          const { got, ids, made } = yield* scenario(rounds, column, order)
          worlds += 1
          const want = Object.fromEntries(all.map((round) => [round, cell(column, round, rounds)]))
          expect({ rounds, column, order: order.join(","), got }).toEqual({ rounds, column, order: order.join(","), got: want })
          // Identity: every new review's id is its own, distinct from every id the series ever had and from each other.
          expect(new Set([...ids, ...made]).size).toBe(ids.length + made.length)
        }
      }
    }
    // 4 columns x (1 + 2 + 6 + 24) orders.
    expect(worlds).toBe(132)
  }),
)
