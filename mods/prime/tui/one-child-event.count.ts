// Counts what one event of one live child costs the dock, and what the stores hold as events go by; prints one case as
// JSON. one-child-event.test.ts runs it, a process per case, on the Solid build that has its hooks:
//   bun --conditions=browser --conditions=development mods/prime/tui/one-child-event.count.ts <case> <ended>
// Every computation is wrapped as it is made, and every list, set and map walked through its own methods or its
// iterator (for-of, a spread, `new Set`) notes its length, so a walk is counted wherever it is written.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import type { OwnedRow } from "@dotfiles/opencode-subagents/family"
import { followOwner } from "@dotfiles/opencode-subagents/solid/owner-rows"
import { readerWithOwner, type FamilyReader } from "@dotfiles/opencode-subagents/solid/reader"
import { argv, gc } from "bun"
import { Console, Effect, Option, Schema } from "effect"
import { DEV, getOwner, onCleanup, type Owner } from "solid-js"
import { LIVE, mount, native, owned, world } from "./one-child-event.fixture.ts"

/** The computations alive, how many ran, and the longest list anything walked since `during` began. */
const count = { alive: 0, runs: 0, longest: 0 }
const watching = { on: false }
const walked = (length: number) => {
  if (watching.on) count.longest = Math.max(count.longest, length)
}

interface Computation extends Owner {
  fn: <A>(last: A) => A
  readonly sources: Option.Option<never> | ReadonlyArray<object>
}
const computes = (owner: Owner): owner is Computation => "fn" in owner
const hook = (owner: Owner) => {
  if (!computes(owner)) return
  count.alive++
  if (getOwner()) onCleanup(() => count.alive--)
  const { fn } = owner
  owner.fn = (last) => {
    count.runs++
    const value = fn(last)
    // A run drops and rebuilds each of its subscriptions, so they are a list it walks.
    if (Array.isArray(owner.sources)) walked(owner.sources.length)
    return value
  }
}
Option.map(Option.fromUndefinedOr(DEV), ({ hooks }) => Object.assign(hooks, { afterCreateOwner: hook }))

/** Each method `keys` name on `proto`, telling `around` whose it is before it runs. */
const patch = <Self extends object>(proto: Self, keys: ReadonlyArray<keyof Self>, around: (self: Self) => void) => {
  for (const key of keys)
    Option.map(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(proto, key)), (was) =>
      Object.defineProperty(proto, key, {
        ...was,
        value: function <A>(this: Self, ...args: ReadonlyArray<A>) {
          around(this)
          return was.value.apply(this, args)
        },
      }),
    )
}
patch(
  Array.prototype,
  ["map", "filter", "flatMap", "forEach", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "includes", "indexOf", "reduce", "join", "slice", "concat", "with", "toSorted", "sort", "values", "keys", "entries", Symbol.iterator],
  (self) => walked(self.length),
)
patch(Map.prototype, ["forEach", "keys", "values", "entries", Symbol.iterator], (self) => walked(self.size))
patch(Set.prototype, ["forEach", "keys", "values", "entries", Symbol.iterator], (self) => walked(self.size))

/** Every map and set filled while watching, so the entries they hold can be summed once collected. */
const stores = new Set<WeakRef<{ readonly size: number }>>()
const seen = new WeakSet<{ readonly size: number }>()
const fills = (self: { readonly size: number }) => {
  if (!watching.on || seen.has(self)) return
  seen.add(self)
  watching.on = false
  stores.add(new WeakRef(self))
  watching.on = true
}
patch(Map.prototype, ["set"], fills)
patch(Set.prototype, ["add"], fills)

/** What `run` did: the computations it ran and the longest list it walked. */
const during = (run: () => void) => {
  Object.assign(count, { runs: 0, longest: 0 })
  watching.on = true
  run()
  watching.on = false
  return { runs: count.runs, longest: count.longest }
}

const row = (child: string, kind: "running" | "done", revision: number): OwnedRow => ({
  child, lifecycle: { kind, revision, at: revision, sinceReload: false, waitingOn: "", diagnostic: false },
})
/** A family mounted over the host's own rows, and one over an owner that answered every child. */
const overHost = (ended: number) => {
  const at = world(ended)
  return { ...at, dock: mount(at.reads, native()) }
}
const overOwner = (ended: number) => {
  const at = world(ended)
  const { reader, says } = owned()
  const dock = mount(at.reads, reader)
  says([
    ...Array.from({ length: ended }, (_, each) => row(`old_${each}`, "done", 1)),
    ...Array.from({ length: LIVE }, (_, each) => row(`live_${each}`, "running", 1)),
  ])
  return { ...at, dock, says }
}

/** One event of live child 7: what it ran, the longest list it walked, the sessions it read. */
const event = (read: Array<string>, run: () => void) => {
  read.length = 0
  const did = during(run)
  return { ...did, sessions: [...new Set(read)] }
}
const token = ({ token: say, read, dock }: ReturnType<typeof overHost>) => {
  say(3)
  const did = event(read, () => say(7, " more"))
  return { ...did, line: dock.drawn().filter((line) => line.startsWith("live_7:")), busy: dock.busy().length, others: dock.others() }
}

/**
 * What is held now: computations alive, entries in every map and set filled since the case began, listeners. The least
 * of several turns: what a turn touched stays until it ends, and one collection may leave some of it.
 */
const held = Effect.fn("OneChildEvent.held")(function* (listeners: ReadonlySet<object>) {
  let entries = Infinity
  for (let turn = 0; turn < 6; turn++) {
    yield* Effect.sleep(5)
    gc(true)
    entries = Math.min(entries, [...stores].reduce((sum, ref) => sum + Option.match(Option.fromUndefinedOr(ref.deref()), { onNone: () => 0, onSome: (each) => each.size }), 0))
  }
  return { computations: count.alive, entries, listeners: listeners.size }
})
/** 10,000 tokens spread over the live children, each an event of the host's stream, and a turn's start every fortieth. */
const age = (reader: () => FamilyReader) => Effect.fn("OneChildEvent.age")(function* (ended: number) {
  const { reads, token: say, tell, listeners } = world(ended)
  const dock = mount(reads, reader())
  const speak = Effect.fn("OneChildEvent.speak")(function* (from: number, to: number) {
    for (let start = from; start < to; start += 100) {
      during(() => {
        for (let at = start; at < start + 100; at++) {
          const sessionID = `live_${at % LIVE}`
          say(at % LIVE, ` ${at}`)
          tell("session.text.delta", { sessionID })
          if (at % 40 === 0) tell("session.execution.started", { sessionID })
        }
      })
      // The counter's own references end with the turn, and those to what was collected are dropped.
      yield* Effect.sleep(0)
      for (const ref of stores) if (!ref.deref()) stores.delete(ref)
    }
  })
  yield* speak(0, 100)
  const young = yield* held(listeners)
  yield* speak(100, 10_000)
  const old = yield* held(listeners)
  dock.dispose()
  yield* Effect.sleep(5)
  return { young, old, closed: listeners.size }
})
/** The reader the TUI uses (owner-rows.ts), over an owner that answers with no row. */
const owner = () => readerWithOwner(followOwner(() => Effect.succeed({ rows: [] })))

/** A case whose answer is printed as JSON. */
const printed = <A>(run: (ended: number) => Effect.Effect<A>) => (ended: number) =>
  run(ended).pipe(Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))), Effect.flatMap(Console.log))
const CASES = {
  "host-token": printed((ended) => Effect.sync(() => token(overHost(ended)))),
  "owner-token": printed((ended) => Effect.sync(() => token(overOwner(ended)))),
  shell: printed((ended) => Effect.sync(() => {
    const { shellStarts, shellEnds, read } = overHost(ended)
    return { starts: event(read, () => shellStarts(7)), ends: event(read, shellEnds) }
  })),
  answer: printed((ended) => Effect.sync(() => {
    const { says, read } = overOwner(ended)
    return event(read, () => says([row("live_7", "running", 2)], true))
  })),
  "host-age": printed(age(native)),
  "owner-age": printed(age(owner)),
}
const isCase = (name: string): name is keyof typeof CASES => name in CASES
const [, , name = "", ended = ""] = argv
BunRuntime.runMain(
  Option.match(Option.liftPredicate(name, isCase), {
    onNone: () => Effect.die(`no case ${name}`),
    onSome: (known) => CASES[known](Number(ended)),
  }),
)
