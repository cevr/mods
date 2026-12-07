// Each session's queue as a JSON file, `<dir>/<sessionID>.json`, written to a
// temporary file beside it and renamed over it, so a reader never sees half a
// queue. No file is an empty queue; a file that does not parse or decode is
// unreadable, and the next write replaces it.
//
// Each item's `ask` lives in an additive side file beside it,
// `<dir>/<sessionID>.asks` (`Record<itemID, ask>`), never inline in
// `<sessionID>.json`, because the installed queue writer (mods aeea1644)
// rewrites `<sessionID>.json` without `ask`. When no item in an ask-carrying
// state has an `ask`, the side file is removed.
//
// ONE reading rule (aeea1644 carries no immutable item token surviving a patch):
// - If `<sessionID>.json` is absent, any `<sessionID>.asks` is dead: remove it
//   and read EMPTY, so a queue the installed pair later creates for that session
//   inherits no stale ask (crash before rm retries on next read; crash after rm
//   leaves the dead file gone).
// - When `<sessionID>.asks` exists beside `<sessionID>.json`, it is the sole
//   authority for `ask`, and applies ONLY to items present in `<sessionID>.json`
//   whose state can carry an ask (`needs-you` or `waiting`): items absent from
//   `<sessionID>.json` or in any other state ignore the side entry (which is
//   atomically pruned on read and omitted on the next write), and any stale
//   inline `ask` is ignored.
// - When `<sessionID>.asks` is absent, any inline `ask` on `<sessionID>.json`
//   (from a pre-sidecar candidate store) is kept; an installed-only store has
//   neither and reads unchanged.
// - Residual case: if the installed pair removes an item and re-creates a new
//   item under the exact same id in `needs-you` or `waiting` with no
//   intervening candidate read or write, the old ask attaches until the next
//   candidate write updates or clears it.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect, Layer, Option, Record as Rec, Schema, Semaphore } from "effect"
import type { Item, State } from "../item.ts"
import { EMPTY, Snapshot } from "../queue.ts"
import { QueueStore, QueueUnreadable, QueueUnwritable } from "../service.ts"

const Asks = Schema.Record(Schema.String, Schema.String)
type Asks = typeof Asks.Type

/** The states that can carry an `ask` (matching `mods/queue/item.ts` and `cmd/queue/server.ts`). */
const ASK_STATES: ReadonlySet<State> = new Set(["needs-you", "waiting"])

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))
const encode = Schema.encodeEffect(Schema.fromJsonString(Snapshot))
const decodeAsks = Schema.decodeUnknownEffect(Schema.fromJsonString(Asks))
const encodeAsks = Schema.encodeEffect(Schema.fromJsonString(Asks))

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
const isNotFound = (cause: unknown) => typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT"

/** The primary queue file for a session; a session id never leaves `dir`. */
export const fileOf = (dir: string, sessionID: string) => join(dir, `${encodeURIComponent(sessionID)}.json`)

/** The additive side file keeping each item's `ask` for a session; never collides with `fileOf`. */
export const asksFileOf = (dir: string, sessionID: string) => join(dir, `${encodeURIComponent(sessionID)}.asks`)

let written = 0

/** `item` without `ask`, for the primary file the installed pair also writes. */
const withoutAsk = (item: Item): Item => {
  const { ask: _ask, ...rest } = item
  return rest
}

/** The `ask` map to store in the side file: only items in an ask-carrying state that name an `ask`. */
const asksEntriesOf = (items: ReadonlyArray<Item>): ReadonlyArray<readonly [string, string]> =>
  items.flatMap((item) => {
    if (!ASK_STATES.has(item.state)) return []
    return Option.toArray(Option.map(Option.fromUndefinedOr(item.ask), (ask): readonly [string, string] => [item.id, ask]))
  })

/** `snapshot` as written and read back: an item keeps its `ask` only in a state that can carry one (as `mergeAsks` reads it). */
const storedOf = (snapshot: Snapshot): Snapshot => ({
  ...snapshot,
  items: snapshot.items.map((item) => {
    const base = withoutAsk(item)
    if (!ASK_STATES.has(item.state)) return base
    return Option.match(Option.fromUndefinedOr(item.ask), { onNone: () => base, onSome: (ask) => ({ ...base, ask }) })
  }),
})

/** Apply the one reading rule: sidecar wins for ask-carrying states, and dead entries are noted for pruning. */
const mergeAsks = (snapshot: Snapshot, asks: Asks) => {
  const live: Array<readonly [string, string]> = []
  const items = snapshot.items.map((item) => {
    const base = withoutAsk(item)
    if (!ASK_STATES.has(item.state)) return base
    return Option.match(Rec.get(asks, item.id), {
      onNone: () => base,
      onSome: (ask) => {
        live.push([item.id, ask])
        return { ...base, ask }
      },
    })
  })
  return {
    snapshot: { ...snapshot, items },
    live,
    pruned: live.length < Object.keys(asks).length,
  }
}

/** Atomically write `text` to `file` via a staged sibling rename. */
const writeAtomic = async (dir: string, file: string, text: string) => {
  const staged = `${file}.${process.pid}.${++written}`
  await mkdir(dir, { recursive: true })
  await writeFile(staged, `${text}\n`)
  await rename(staged, file)
}

const writeFileEffect = (dir: string, file: string, text: string, label: string) =>
  Effect.tryPromise({
    try: () => writeAtomic(dir, file, text),
    catch: (cause) => new QueueUnwritable({ message: `${label}: ${messageOf(cause)}` }),
  })

const removeDeadAsks = (asksFile: string) =>
  Effect.tryPromise({
    try: () => rm(asksFile, { force: true }),
    catch: (cause) => new QueueUnreadable({ message: `${asksFile}: ${messageOf(cause)}` }),
  })

const pruneAsks = (dir: string, asksFile: string, live: ReadonlyArray<readonly [string, string]>) => {
  if (live.length === 0) return removeDeadAsks(asksFile)
  return encodeAsks(Object.fromEntries(live)).pipe(
    Effect.mapError((error) => new QueueUnreadable({ message: `${asksFile}: ${error.message}` })),
    Effect.flatMap((text) =>
      Effect.tryPromise({
        try: () => writeAtomic(dir, asksFile, text),
        catch: (cause) => new QueueUnreadable({ message: `${asksFile}: ${messageOf(cause)}` }),
      }),
    ),
  )
}

const readAsks = (asksFile: string) =>
  Effect.tryPromise({ try: () => readFile(asksFile, "utf8"), catch: (cause) => cause }).pipe(
    Effect.map(Option.some),
    Effect.catch((cause) => {
      if (isNotFound(cause)) return Effect.succeed(Option.none<string>())
      return Effect.fail(new QueueUnreadable({ message: `${asksFile}: ${messageOf(cause)}` }))
    }),
    Effect.flatMap((raw) =>
      Option.match(raw, {
        onNone: () => Effect.succeed(Option.none<Asks>()),
        onSome: (text) =>
          decodeAsks(text).pipe(
            Effect.map(Option.some),
            Effect.mapError((error) => new QueueUnreadable({ message: `${asksFile}: ${error.message}` })),
          ),
      }),
    ),
  )

export const layer = (dir: string) => {
  const lock = Semaphore.makeUnsafe(1)
  return Layer.succeed(QueueStore, {
      read: (sessionID) => {
        const file = fileOf(dir, sessionID)
        const asksFile = asksFileOf(dir, sessionID)
        return lock.withPermits(1)(
          Effect.tryPromise({ try: () => readFile(file, "utf8"), catch: (cause) => cause }).pipe(
            Effect.catch((cause) => (isNotFound(cause) ? Effect.succeed(undefined) : Effect.fail(new QueueUnreadable({ message: `${file}: ${messageOf(cause)}` })))),
            Effect.flatMap((text) =>
              text === undefined
                ? Effect.as(removeDeadAsks(asksFile), EMPTY)
                : decode(text).pipe(
                    Effect.mapError((error) => new QueueUnreadable({ message: `${file}: ${error.message}` })),
                    Effect.flatMap((snapshot) =>
                      Effect.flatMap(readAsks(asksFile), (sidecar) =>
                        Option.match(sidecar, {
                          onNone: () => Effect.succeed(snapshot),
                          onSome: (asks) => {
                            const merged = mergeAsks(snapshot, asks)
                            if (!merged.pruned) return Effect.succeed(merged.snapshot)
                            return Effect.as(pruneAsks(dir, asksFile, merged.live), merged.snapshot)
                          },
                        }),
                      ),
                    ),
                  ),
            ),
          ),
        ).pipe(Effect.withSpan("QueueStore.read"))
      },
      write: Effect.fn("QueueStore.write")(function* (sessionID, snapshot) {
        const file = fileOf(dir, sessionID)
        const asksFile = asksFileOf(dir, sessionID)
        const primary: Snapshot = { ...snapshot, items: snapshot.items.map(withoutAsk) }
        const primaryText = yield* encode(primary).pipe(Effect.mapError((error) => new QueueUnwritable({ message: error.message })))
        const entries = asksEntriesOf(snapshot.items)
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (entries.length > 0) {
              const asksText = yield* encodeAsks(Object.fromEntries(entries)).pipe(
                Effect.mapError((error) => new QueueUnwritable({ message: error.message })),
              )
              // Write the side file before the primary so a newly written needs-you item never appears ask-less.
              yield* writeFileEffect(dir, asksFile, asksText, file)
              yield* writeFileEffect(dir, file, primaryText, file)
              return storedOf(snapshot)
            }
            // When no item has an ask, write the primary first and remove any old side file afterwards.
            yield* writeFileEffect(dir, file, primaryText, file)
            yield* Effect.tryPromise({
              try: () => rm(asksFile, { force: true }),
              catch: (cause) => new QueueUnwritable({ message: `${file}: ${messageOf(cause)}` }),
            })
            return storedOf(snapshot)
          }),
        )
      }),
      remove: (sessionID) => {
        const file = fileOf(dir, sessionID)
        const asksFile = asksFileOf(dir, sessionID)
        return lock.withPermits(1)(
          Effect.tryPromise({
            try: () => rm(file, { force: true }),
            catch: (cause) => new QueueUnwritable({ message: `${file}: ${messageOf(cause)}` }),
          }).pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: () => rm(asksFile, { force: true }),
                catch: (cause) => new QueueUnwritable({ message: `${file}: ${messageOf(cause)}` }),
              }),
            ),
          ),
        )
      },
    })
}
