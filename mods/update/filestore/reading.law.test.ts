// The law: after any install, the reading the TUI shows never names a build other than the installed fork.
//
// The reading is one build's: daily writes it for the fork commit it built (`scripts/upstream.ts`
// `upstreamReadingAt`), the update's handoff rewrites only its failure (`mods/update/filestore/notice.ts`
// `withFailure`), and an install changes the fork the host runs without daily necessarily writing a
// reading for it then (a staged build promoted, a rollback to the good build, a stage that failed). The
// TUI draws it against the version its service runs (`mods/prime/update.ts` `upstreamNotice`).
//
// Every generated sequence of {daily writes a reading for a build, an install succeeds, an install fails,
// a rollback} must leave the corner either counting the installed fork's commits, or counting nothing; and a
// failed update must still show. Run over every sequence of these events up to four long.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { upstreamNotice, type UpstreamReading } from "@dotfiles/opencode-prime/update"
import { withFailure } from "./notice.ts"

/** The fork commits an install moves between. */
const X = "41ff1994bf6ca4254f1a7b478a8d5deb15c3b910"
const Y = "9f2c1ac9dd84a76069d8e4434fab91a72af68e48"
/** Each build's commits of upstream/dev it lacks, as daily counts them: no two alike, so a count names its build. */
const COUNTS = new Map([
  [X, 384],
  [Y, 14],
])
/** Only X's merge is stopped: a block belongs to X's count, and that suffix belongs to its line. */
const BLOCK = new Map([[X, " · merge blocked"]])
const UPSTREAM = "72616be4dbe772dc645640b5623cb3d6f4453bd3"
const AT = "2026-12-07T09:00:00.000Z"
const FAILURE = "guard: not loaded"

const countOf = (fork: string): number => Option.getOrElse(Option.fromNullishOr(COUNTS.get(fork)), () => 0)

const blockOf = (fork: string): string => Option.getOrElse(Option.fromNullishOr(BLOCK.get(fork)), () => "")

/** Daily's write for the fork commit it built (`upstreamReadingAt`): the commits past it, its block or not. */
const dailyWrite = (fork: string): UpstreamReading => ({ commits: countOf(fork), blocked: blockOf(fork) !== "", upstream: UPSTREAM, build: fork, at: AT })

/** The version an installed build of `fork` names (`mods/update/process/pin.ts` `versionOf`). */
const version = (fork: string) => `2.2.7-prime.${fork.slice(0, 8)}.d0d0d0d0.tree`

/** What the TUI holds after the events: the file's reading (as the corner reads it) and the build the record installs. */
interface State {
  readonly reading: Option.Option<UpstreamReading>
  readonly installed: Option.Option<string>
}

type Event =
  | { readonly kind: "daily"; readonly fork: string }
  | { readonly kind: "install"; readonly fork: string }
  | { readonly kind: "fail" }
  | { readonly kind: "prove" }
  | { readonly kind: "rollback"; readonly fork: string }

const EVENTS: ReadonlyArray<Event> = [
  { kind: "daily", fork: X },
  { kind: "daily", fork: Y },
  { kind: "install", fork: X },
  { kind: "install", fork: Y },
  { kind: "fail" },
  { kind: "prove" },
  { kind: "rollback", fork: X },
  { kind: "rollback", fork: Y },
]

/** The handoff's write of the failure (`fail`), or its clear of one it finds (`prove`): with none there, it writes nothing. */
const handoff = (state: State, failed: Option.Option<string>): State => {
  const holds = Option.exists(state.reading, (each) => Option.isSome(Option.fromNullishOr(each.failed)))
  if (Option.isNone(failed) && !holds) return state
  return { ...state, reading: Option.some(withFailure(state.reading, failed, AT, state.installed)) }
}

const apply = (state: State, event: Event): State => {
  switch (event.kind) {
    case "daily":
      return { ...state, reading: Option.some(dailyWrite(event.fork)) }
    case "install":
    case "rollback":
      return { ...state, installed: Option.some(event.fork) }
    case "fail":
      return handoff(state, Option.some(FAILURE))
    case "prove":
      return handoff(state, Option.none())
  }
}

/** The notice the corner draws: the reading as the TUI reads it, against the version of the installed build. */
const shown = (state: State) => upstreamNotice(Option.getOrUndefined(state.reading), Option.map(state.installed, version))

/** The corner's line as one string: nothing, the count with its block, or the failure. */
const drawn = (state: State): string =>
  Option.match(Option.fromNullishOr(shown(state)), {
    onNone: () => "none",
    onSome: (notice) => `${notice.lead}${notice.rest}`,
  })

/** A reading of the installed fork's build: the one count the corner may show. */
const lineOf = (fork: string, reading: UpstreamReading): string => {
  if (reading.build !== fork) return "none"
  return `upstream +${countOf(fork)}${blockOf(fork)}`
}

/** What the corner may show: the installed fork's count when the reading is that build's, and nothing else. */
const wanted = (state: State): string =>
  Option.match(state.installed, {
    onNone: () => "none",
    onSome: (fork) => Option.match(state.reading, { onNone: () => "none", onSome: (reading) => lineOf(fork, reading) }),
  })

const naming = (event: Event): string => {
  switch (event.kind) {
    case "install":
    case "rollback":
    case "daily":
      return `${event.kind} ${event.fork.slice(0, 8)}`
    case "fail":
    case "prove":
      return event.kind
  }
}

const where = (trail: ReadonlyArray<Event>): string => trail.map(naming).join(" -> ")

const assertLaw = (state: State, trail: ReadonlyArray<Event>) => {
  const at = where(trail)
  const failed = Option.exists(state.reading, (each) => Option.isSome(Option.fromNullishOr(each.failed)))
  // A failure the file holds shows whatever build it was written for: the corner drops a count, never the failure.
  let expected = wanted(state)
  if (failed) expected = `update failed · ${FAILURE}`
  expect(`${at}: ${drawn(state)}`).toBe(`${at}: ${expected}`)
}

/** Every sequence of the events, `length` long, run from the empty state and checked at every step. */
const sequences = (length: number): ReadonlyArray<ReadonlyArray<Event>> => {
  if (length === 0) return [[]]
  return sequences(length - 1).flatMap((each) => EVENTS.map((event) => [...each, event]))
}

describe("the upstream corner after an install", () => {
  test("counts only the installed fork, for every sequence of daily writes, installs, failures and rollbacks", () => {
    for (let length = 0; length <= 4; length++) {
      for (const trail of sequences(length)) {
        let state: State = { reading: Option.none(), installed: Option.none() }
        for (const event of trail) {
          state = apply(state, event)
          assertLaw(state, trail)
        }
      }
    }
  })

  test("an install of another fork hides the count daily wrote for the one before it", () => {
    const written = apply(apply({ reading: Option.none(), installed: Option.none() }, { kind: "daily", fork: X }), { kind: "install", fork: X })
    expect(shown(written)).toEqual({ lead: "upstream +384", rest: " · merge blocked" })
    expect(shown(apply(written, { kind: "install", fork: Y }))).toBeUndefined()
  })

  test("an install that fails after a rollback shows the failure alone, no count of the fork it could not keep", () => {
    const failed = apply(apply(apply({ reading: Option.none(), installed: Option.none() }, { kind: "daily", fork: Y }), { kind: "install", fork: Y }), { kind: "rollback", fork: X })
    const noticed = apply(failed, { kind: "fail" })
    expect(shown(noticed)).toEqual({ lead: "update failed", rest: ` · ${FAILURE}` })
    // The record names X, and the reading was daily's for Y: clearing writes none, so the count never returns as X's.
    expect(shown(apply(noticed, { kind: "prove" }))).toBeUndefined()
  })
})
