// Cross-session, run-scoped shared store backed by OpenCode's KV storage.
//
// Blind writes are impossible by construction: the API exposes only
// compare-and-set (`setIf(expectedRev)`), matching mods/kernel/SharedStore.tla.
// Keys are scoped to `shared:<projectId>:<run>:<key>`.
import { type Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Match, Option, Schema } from "effect"

export const name = "shared"

const PREFIX = "shared"
const LIST_LIMIT = 500
/** The most keys the one build of a run's index reads from an earlier store. */
const BUILD_LIMIT = 100_000

/** One reading from the shared store: absent entries have `found: false, rev: 0, value: Option.none()`. */
export interface SharedEntry {
  readonly found: boolean
  readonly rev: number
  readonly value: Option.Option<Schema.Json>
}

/** The result of a compare-and-set write: `ok: true` when `expectedRev` matched; the current entry either way. */
export interface SharedWrite extends SharedEntry {
  readonly ok: boolean
}

/**
 * The run-scoped, cross-session shared store contract.
 * A blind write is impossible by construction: `setIf(expectedRev)` is the only write method.
 */
export interface SharedStore {
  readonly get: (run: string, key: string) => Effect.Effect<SharedEntry>
  readonly setIf: (run: string, key: string, value: Schema.Json, expectedRev: number) => Effect.Effect<SharedWrite>
  readonly list: (run: string) => Effect.Effect<ReadonlyArray<string>>
  readonly remove: (run: string, key: string) => Effect.Effect<void>
}

/** One scanned entry returned by the host's key-value storage. */
export interface StorageRow {
  readonly key: string
  readonly value: Schema.Json
}

/** The CAS-only subset of OpenCode's `ctx.storage` used by this store. */
export interface SharedStorage {
  readonly get: (key: string) => Effect.Effect<Option.Option<Schema.Json>>
  readonly setIf: (key: string, value: Schema.Json, expectedRev: Option.Option<number>) => Effect.Effect<boolean>
  readonly scan: (prefix: string, limit: number) => Effect.Effect<ReadonlyArray<StorageRow>>
  readonly remove: (key: string) => Effect.Effect<void>
}

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const StoredEnvelope = Schema.Struct({
  rev: PositiveInt,
  value: Schema.Json,
})
const decodeEnvelope = Schema.decodeUnknownOption(StoredEnvelope)
const decodeJson = Schema.decodeUnknownOption(Schema.Json)
const isNonNegativeInt = Schema.is(NonNegativeInt)

const ABSENT: SharedEntry = { found: false, rev: 0, value: Option.none() }

const runPrefix = (projectId: string, run: string): string => `${PREFIX}:${projectId}:${run}:`
const storageKey = (projectId: string, run: string, key: string): string => `${runPrefix(projectId, run)}${key}`
const indexKey = (projectId: string, run: string): string => `${PREFIX}-keys:${projectId}:${run}`

const IndexedKeys = Schema.Struct({
  rev: PositiveInt,
  value: Schema.Struct({ keys: Schema.Array(Schema.String) }),
})
const decodeIndexedKeys = Schema.decodeUnknownOption(IndexedKeys)

/** Builds a project-scoped, CAS-only `SharedStore` over `storage`. */
export const make = (storage: SharedStorage, projectId: string): SharedStore => {
  /**
   * The run's key index, as stored. Absent (a store an earlier version wrote, or a new run), it is built once from the
   * run's stored keys and inserted only if still absent, so it is complete before anything trusts it: every write
   * after its own value is stored adds its key to the index that then exists, and one built before that write's value
   * was stored is completed by that write. Two builders race on the insert; the loser reads the winner's.
   */
  const indexOf = Effect.fn("SharedStore.indexOf")(function* (run: string) {
    const key = indexKey(projectId, run)
    while (true) {
      const stored = Option.flatMap(yield* storage.get(key), decodeIndexedKeys)
      if (Option.isSome(stored)) return stored.value
      const prefix = runPrefix(projectId, run)
      const rows = yield* storage.scan(prefix, BUILD_LIMIT)
      const built = { rev: 1, value: { keys: rows.map((row) => row.key.slice(prefix.length)) } }
      if (yield* storage.setIf(key, built, Option.none())) return built
    }
  })

  /** The run's key index changed by `change`, by compare-and-set after the write it follows. */
  const changeIndex = Effect.fn("SharedStore.changeIndex")(function* (
    run: string,
    change: (keys: ReadonlyArray<string>) => ReadonlyArray<string>,
  ) {
    const key = indexKey(projectId, run)
    while (true) {
      const current = yield* indexOf(run)
      const keys = current.value.keys
      const next = change(keys)
      if (next.length === keys.length && next.every((each, index) => each === keys[index])) return
      if (yield* storage.setIf(key, { rev: current.rev + 1, value: { keys: next } }, Option.some(current.rev))) return
    }
  })

  const get = Effect.fn("SharedStore.get")(function* (run: string, key: string) {
    const raw = yield* storage.get(storageKey(projectId, run, key))
    const decoded = Option.flatMap(raw, decodeEnvelope)
    return Option.match(decoded, {
      onNone: (): SharedEntry => ABSENT,
      onSome: (envelope): SharedEntry => ({ found: true, rev: envelope.rev, value: Option.some(envelope.value) }),
    })
  })

  const setIf = Effect.fn("SharedStore.setIf")(function* (
    run: string,
    key: string,
    value: Schema.Json,
    expectedRev: number,
  ) {
    if (!isNonNegativeInt(expectedRev)) {
      const current = yield* get(run, key)
      return { ok: false, ...current }
    }
    const nextRev = expectedRev + 1
    const expected = Option.liftPredicate(expectedRev, (rev) => rev > 0)
    const won = yield* storage.setIf(storageKey(projectId, run, key), { rev: nextRev, value }, expected)
    if (won) {
      yield* changeIndex(run, (keys) => {
        if (keys.includes(key)) return keys
        return [...keys, key]
      })
      return { ok: true, found: true, rev: nextRev, value: Option.some(value) }
    }
    const current = yield* get(run, key)
    return { ok: false, ...current }
  })

  const list = Effect.fn("SharedStore.list")(function* (run: string) {
    const index = yield* indexOf(run)
    return index.value.keys.toSorted().slice(0, LIST_LIMIT)
  })

  const remove = Effect.fn("SharedStore.remove")(function* (run: string, key: string) {
    yield* storage.remove(storageKey(projectId, run, key))
    yield* changeIndex(run, (keys) => keys.filter((each) => each !== key))
  })

  return { get, setIf, list, remove }
}

/** Adapts OpenCode's `ctx.storage` to the CAS-only `SharedStorage` contract. */
export const fromPluginStorage = (storage: Plugin.Context["storage"]): SharedStorage => ({
  get: Effect.fn("SharedStorage.get")(function* (key: string) {
    const raw = yield* storage.get(key)
    return Option.flatMap(Option.fromUndefinedOr(raw), decodeJson)
  }),
  setIf: Effect.fn("SharedStorage.setIf")(function* (
    key: string,
    value: Schema.Json,
    expectedRev: Option.Option<number>,
  ) {
    return yield* storage.setIf(key, value, Option.getOrUndefined(expectedRev))
  }),
  scan: Effect.fn("SharedStorage.scan")(function* (prefix: string, limit: number) {
    const rows: Array<StorageRow> = []
    let after: Option.Option<string> = Option.none()
    while (rows.length < limit) {
      const remaining = limit - rows.length
      const page = yield* Option.match(after, {
        onNone: () => storage.scan({ prefix, limit: remaining }),
        onSome: (cursor) => storage.scan({ prefix, after: cursor, limit: remaining }),
      })
      for (const entry of page.entries) {
        const value = decodeJson(entry.value)
        if (Option.isSome(value)) {
          rows.push({ key: entry.key, value: value.value })
        }
      }
      const next = Option.fromUndefinedOr(page.next)
      if (Option.isNone(next) || page.entries.length === 0) break
      after = next
    }
    return rows
  }),
  remove: Effect.fn("SharedStorage.remove")(function* (key: string) {
    yield* storage.remove(key)
  }),
})

export const Input = Schema.Struct({
  action: Schema.Literals(["get", "setIf", "list", "remove"]),
  run: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Json),
  expectedRev: Schema.optionalKey(NonNegativeInt),
})
export type Input = typeof Input.Type

export const Output = Schema.Struct({
  ok: Schema.Boolean,
  found: Schema.Boolean,
  rev: Schema.Number,
  value: Schema.Json,
})
export type Output = typeof Output.Type

const encodeOutput = Schema.encodeSync(Schema.fromJsonString(Output))
const EMPTY_JSON: Schema.Json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))("null")

export const description =
  "Read or compare-and-set project/run-scoped state shared across sessions and subagents (CAS only via setIf; no blind set)."

const projectIdOf = (ctx: Plugin.Context): string =>
  Option.match(Option.fromUndefinedOr(ctx.location.project), {
    onNone: () => ctx.location.directory,
    onSome: (project) => project.id,
  })

/** Runs one call of the CAS-only `shared` tool against `store`. */
export const runTool = Effect.fn("SharedTool.run")(function* (store: SharedStore, input: Input) {
  const run = Option.getOrElse(Option.fromUndefinedOr(input.run), () => "default")
  const key = Option.getOrElse(Option.fromUndefinedOr(input.key), () => "default")
  const out: Output = yield* Match.value(input.action).pipe(
    Match.when("list", () =>
      store.list(run).pipe(
        Effect.map((keys): Output => ({ ok: true, found: keys.length > 0, rev: keys.length, value: [...keys] })),
      ),
    ),
    Match.when("get", () =>
      store.get(run, key).pipe(
        Effect.map(
          (entry): Output => ({
            ok: true,
            found: entry.found,
            rev: entry.rev,
            value: Option.getOrElse(entry.value, () => EMPTY_JSON),
          }),
        ),
      ),
    ),
    Match.when("remove", () =>
      store.remove(run, key).pipe(Effect.as<Output>({ ok: true, found: false, rev: 0, value: EMPTY_JSON })),
    ),
    Match.when("setIf", () =>
      Option.match(Option.fromUndefinedOr(input.expectedRev), {
        onNone: () =>
          Effect.fail(
            new Tool.Error({ message: "shared setIf requires expectedRev (pass 0 to create; blind writes are forbidden)" }),
          ),
        onSome: (expectedRev) =>
          store.setIf(run, key, Option.getOrElse(Option.fromUndefinedOr(input.value), () => EMPTY_JSON), expectedRev).pipe(
            Effect.map(
              (result): Output => ({
                ok: result.ok,
                found: result.found,
                rev: result.rev,
                value: Option.getOrElse(result.value, () => EMPTY_JSON),
              }),
            ),
          ),
      }),
    ),
    Match.exhaustive,
  )
  return { output: out, content: encodeOutput(out) }
})

/** The CAS-only `shared` tool registered by the kernel plugin for cells. */
export const tool = (ctx: Plugin.Context): Tool.Info<typeof Input, typeof Output> => {
  const store = make(fromPluginStorage(ctx.storage), projectIdOf(ctx))
  return {
    name,
    description,
    input: Input,
    output: Output,
    options: { codemode: false },
    execute: (input) => runTool(store, input),
  }
}
