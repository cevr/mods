// An agy worker's turns as the pool keeps them: each turn the acp-agent plugin
// counted (its `turns` RPC, mods/acp-agent/usage.ts `Turn`) is one Spend of
// the login it ran on, under the id `agy-turn:<sessionID>:<at>`, a function
// of the stored row alone: the live pull and any later pull (or a backfill) of
// the same row are one spend in the SpendStore, never two. A turn kept before
// the login was recorded is no login's: it is left out.
//
// agy's ACP usage tells `inputTokens` with the cached tokens inside it
// (measured on the fake agy: total 2140 = input 2000 + output 100 + thought 40,
// with 1500 cached), so the uncached input is input less cache reads; thinking
// is billed as output. agy reports no cache writes.
import { Array as Arr, Option } from "effect"
import { AccountId, counted, familyOf, type Spend, type Tokens } from "../provider/domain.ts"
import { PROVIDER } from "./data.ts"

/** One counted turn as the agent's `turns` answer carries it (the fields the pool reads). */
export interface AgyTurn {
  readonly at: number
  readonly sessionID: string
  readonly model: string
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly thought: number }
  readonly login?: string
}

/** The prefix of an agy turn's spend id. */
export const TURN_SPEND = "agy-turn:"

/** A turn's spend id: the same for the same stored row, whoever keeps it. */
export const turnSpendId = (turn: Pick<AgyTurn, "sessionID" | "at">): string => `${TURN_SPEND}${turn.sessionID}:${turn.at}`

/** The turns' spends, each on the login it ran on; a turn with no login, session or model is none. */
export const turnSpends = (turns: ReadonlyArray<AgyTurn>): ReadonlyArray<Spend> =>
  turns.flatMap((turn) =>
    Option.toArray(
      Option.map(Option.filter(Option.fromUndefinedOr(turn.login), (login) => login !== "" && turn.sessionID !== "" && turn.model !== ""), (login): Spend => ({
        id: turnSpendId(turn),
        provider: PROVIDER.id,
        account: AccountId.make(login),
        family: familyOf([PROVIDER], turn.model),
        at: turn.at,
        tokens: counted(PROVIDER, turn.model, {
          input: Math.max(turn.tokens.input - turn.tokens.cacheRead, 0),
          cacheWrite: turn.tokens.cacheWrite,
          cacheRead: turn.tokens.cacheRead,
          output: turn.tokens.output + turn.tokens.thought,
        }),
      })),
    ),
  )

const add = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output })
const ZERO: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }

/** The session an agy turn's spend is of; none for any other spend. */
const sessionOf = (spend: Spend): Option.Option<string> =>
  Option.map(Option.filter(Option.some(spend.id), (id) => id.startsWith(TURN_SPEND)), (id) => id.slice(TURN_SPEND.length, id.lastIndexOf(":")))

/**
 * What one start spends, by family: the agy sessions' tokens (all of each session's turns) over how many sessions spent
 * in that family. None known (`{}`) before a session's first turn is kept: a login then admits one start at a time.
 */
export const startTokens = (spends: ReadonlyArray<Spend>): Readonly<Record<string, Tokens>> => {
  const bySession = new Map<string, Map<string, Tokens>>()
  for (const spend of spends)
    for (const session of Option.toArray(sessionOf(spend))) {
      const families = Option.getOrElse(Option.fromUndefinedOr(bySession.get(session)), () => new Map<string, Tokens>())
      families.set(spend.family, add(Option.getOrElse(Option.fromUndefinedOr(families.get(spend.family)), () => ZERO), spend.tokens))
      bySession.set(session, families)
    }
  const families = Arr.dedupe([...bySession.values()].flatMap((each) => [...each.keys()]))
  return Object.fromEntries(
    families.map((family) => {
      const sessions = [...bySession.values()].flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.get(family))))
      const total = sessions.reduce(add, ZERO)
      const n = sessions.length
      return [family, { input: total.input / n, cacheWrite: total.cacheWrite / n, cacheRead: total.cacheRead / n, output: total.output / n }]
    }),
  )
}
