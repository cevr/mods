// LV-3 on the simulated host (mods/log-view/SPEC.md, section LV-3): what the plugin-seam laws share.
//
// The simulated host keeps no tool metadata and has no session search, so the installed read path is stood in for
// here, never the product: a keeper notes each call's metadata as the host would store it on the call, and a stand-in
// for the fork's opencode.session tools (read, search; flag sqlite_fts) answers from the world's own sessions as the
// fork's read does at pin a315cb00 (lv3-laws.ts readAnswer: pages after a cursor, a call's and a message's metadata on
// a full read; a fork without the read patch gives none). The memory plugin takes those two tools out of the catalog
// (recall.ts register); row LV-3 has it keep their handles behind its internal RPC, RAW.
//
// Declares, as a type only, the expected export of cmd/memory/recall.ts:
//   RAW = { id, methods: { sessionReadRaw, sessionSearchRaw }, events: {} }
// each method taking the fork's own input and answering the fork's own output, uncut and unmasked, for any session.
// While it is absent the reader here fails every call, so each law reaches its assertion and fails there.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Boolean as Bool, DateTime, Effect, Option, Order, Result, Schema } from "effect"
import * as Shared from "../../mods/kernel/opencode/shared.ts"
import type * as Cache from "../../mods/log-view/cache.ts"
import { bytesOf } from "../../mods/log-view/lv2b-laws.ts"
import { cachedObserved, type LogMessage, type RawReader, type RawReadInput, type RawSearchInput, readAnswer, recordsIn } from "../../mods/log-view/lv3-laws.ts"
import * as World from "../../sim/world.ts"
import * as Recall from "./recall.ts"

type Metadata = Readonly<Record<string, Schema.Json>>

const decodeMetadata = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const isoOf = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

// ── The expected RPC ──

const decodeRaw = Schema.decodeUnknownOption(Schema.Struct({ RAW: Schema.Struct({ id: Schema.String }) }))

/** The id the RAW RPC is called under: the product's once recall.ts exports RAW; until then one nothing answers. */
export const rawID = (): string => Option.match(decodeRaw(Recall), { onNone: () => "dotfiles-opencode.memory.raw (not exported yet)", onSome: (mod) => mod.RAW.id })

/** The plugin-side raw read on world: cmd/memory's RAW methods, called as another plugin calls them. */
export const rawReader = (world: World.World): RawReader => ({
  sessionReadRaw: (input: RawReadInput) => world.rpc(rawID(), "sessionReadRaw", { ...input }),
  sessionSearchRaw: (input: RawSearchInput) => world.rpc(rawID(), "sessionSearchRaw", { ...input }),
})

// ── The host's side of the log ──

/** Notes each completed call's metadata by call id, as the fork stores it on the call's part. */
export const makeKeeper = () => {
  const kept = new Map<string, Metadata>()
  const plugin = Plugin.define({
    id: "dotfiles-opencode.lv3-test-keeper",
    effect: Effect.fn("Lv3Keeper.plugin")(function* (ctx) {
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          if (event.status !== "completed") return
          Option.map(Option.flatMap(Option.fromUndefinedOr(event.result.metadata), decodeMetadata), (metadata) => kept.set(event.id, metadata))
        }),
      )
    }),
  })
  return { plugin, of: (callID: string): Metadata => Option.getOrElse(Option.fromUndefinedOr(kept.get(callID)), () => ({})) }
}

export type Keeper = ReturnType<typeof makeKeeper>

/** A session's turns as the fork's log holds them: a call with its result and metadata on its assistant turn, a compaction as one more turn. */
export const turnsOf = (world: World.World, keeper: Keeper, sessionID: string): ReadonlyArray<LogMessage> => {
  const messages = world.messages(sessionID)
  const results = new Map(messages.flatMap((message) => Option.toArray(Option.map(Option.liftPredicate(message, (each) => each.type === "tool"), (each) => [each.callID, each] as const))))
  return messages.flatMap((message): ReadonlyArray<LogMessage> => {
    const turn = { messageID: message.id, type: message.type, time: isoOf(message.created), text: "", calls: [], metadata: {}, records: [] }
    if (message.type === "tool") return []
    if (message.type === "user") return [{ ...turn, text: message.text }]
    if (message.type === "compaction") return [{ ...turn, text: message.summary }]
    if (message.type === "synthetic") {
      const metadata = Option.getOrElse(decodeMetadata(message.metadata), () => ({}))
      return [{ ...turn, text: message.text, metadata, records: recordsIn(metadata) }]
    }
    if (message.type === "assistant") {
      const calls = Option.toArray(message.call).map((call) => {
        const result = Option.fromUndefinedOr(results.get(call.id))
        const metadata = keeper.of(call.id)
        return {
          name: call.name,
          status: Option.match(result, { onNone: () => "running", onSome: (each) => Bool.match(each.error, { onTrue: () => "error", onFalse: () => "completed" }) }),
          input: encodeJson(call.input),
          output: Option.match(result, { onNone: () => "", onSome: (each) => each.output }),
          metadata,
        }
      })
      return [{ ...turn, text: message.text, calls, records: calls.flatMap((call) => recordsIn(call.metadata)) }]
    }
    return [turn]
  })
}

/** ORACLE input: every record the logs of the sessions the world still has hold, each session's in the order written. */
export const recordsOf = (world: World.World, keeper: Keeper): ReadonlyArray<Schema.Json> =>
  [...world.sessions.keys()].flatMap((sessionID) => turnsOf(world, keeper, sessionID).flatMap((turn) => turn.records))

const ReadArgs = Schema.Struct({
  sessionID: Schema.String,
  messageID: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Literals(["around", "before", "after"])),
  limit: Schema.optionalKey(Schema.Number),
  full: Schema.optionalKey(Schema.Boolean),
})
const SearchArgs = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.Literals(["project", "all"])),
  subagents: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Number),
  offset: Schema.optionalKey(Schema.Number),
})

export type SearchForm = "split" | "unified" | "unknown"
/** The field a search's rows and a list's stand under, in each form. */
const ROWS = {
  split: { hits: "results", list: "sessions" },
  unified: { hits: "items", list: "items" },
  unknown: { hits: "found", list: "found" },
} as const

/** The stand-in's state: with the read patch, its search answering in `form`. */
const answering = (form: SearchForm) => ({ patched: true, form })

/** What the stand-in's reads cost: read calls and the turns they answered. */
export interface WorldCost {
  reads: number
  rows: number
}

/**
 * The fork's opencode.session tools over world, a stand-in for the installed read path. patch(false): a fork without
 * the read patch from now on (no metadata on any call or message). answerAs: the form its search answers in from now
 * on, "split" (results or sessions), "unified" (items) or one no fork has. searched: the scope of each search asked.
 */
export const makeForkSession = (world: World.World, keeper: Keeper) => {
  const state = answering("split")
  const searched: Array<Option.Option<string>> = []
  const cost: WorldCost = { reads: 0, rows: 0 }
  const summaryOf = (sessionID: string): Schema.Json => {
    const session = Option.fromUndefinedOr(world.sessions.get(sessionID))
    const times = world.messages(sessionID).map((message) => message.created)
    return {
      sessionID,
      title: "LV-3 " + sessionID,
      directory: Option.match(session, { onNone: () => "", onSome: (each) => each.directory }),
      created: isoOf(Math.min(world.now(), ...times)),
      updated: isoOf(Math.max(0, ...times)),
      ...Option.match(Option.flatMap(session, (each) => each.parentID), { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
    }
  }
  const read: Tool.Info<typeof ReadArgs, typeof Schema.Json> = {
    name: "read",
    description: "The fork's session read (stand-in).",
    input: ReadArgs,
    output: Schema.Json,
    options: { namespace: Recall.FORK_NAMESPACE },
    execute: (input) =>
      Effect.suspend(() => {
        cost.reads += 1
        if (!world.sessions.has(input.sessionID)) return Effect.fail(new Tool.Error({ message: "Session not found: " + input.sessionID }))
        return Result.match(readAnswer(summaryOf(input.sessionID), turnsOf(world, keeper, input.sessionID), input, state.patched), {
          onFailure: () => Effect.fail(new Tool.Error({ message: "Message not found in " + input.sessionID })),
          onSuccess: (answer) => {
            cost.rows += answer.rows
            return Effect.succeed({ output: answer.out, content: encodeJson(answer.out) })
          },
        })
      }),
  }
  const search: Tool.Info<typeof SearchArgs, typeof Schema.Json> = {
    name: "search",
    description: "The fork's session search (stand-in): with no query it lists sessions.",
    input: SearchArgs,
    output: Schema.Json,
    options: { namespace: Recall.FORK_NAMESPACE },
    execute: (input) =>
      Effect.sync(() => {
        searched.push(Option.fromUndefinedOr(input.scope))
        const listed = [...world.sessions.values()].flatMap((session) => Option.toArray(Option.liftPredicate(session.id, () => input.subagents === true || Option.isNone(session.parentID))))
        const limit = Math.min(100, Math.max(1, Option.getOrElse(Option.fromUndefinedOr(input.limit), () => 20)))
        const offset = Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 0)
        const out: Schema.Json = Option.match(Option.fromUndefinedOr(input.query), {
          // No law searches by a query: the scanner lists sessions.
          onSome: (): Schema.Json => ({ [ROWS[state.form].hits]: [] }),
          onNone: (): Schema.Json => ({ [ROWS[state.form].list]: listed.slice(offset, offset + limit).map(summaryOf), next: Option.getOrNull(Option.liftPredicate(offset + limit, (next) => next < listed.length)) }),
        })
        return { output: out, content: encodeJson(out) }
      }),
  }
  /**
   * plugin with the fork's two tools in the catalog it edits. The simulated host shows a plugin's transform only the
   * tools of its own copy, where real OpenCode shows it the built-ins too, so the stand-in rides in the plugin's copy.
   */
  const beside = (plugin: Plugin.Plugin): Plugin.Plugin =>
    Plugin.define({
      id: plugin.id,
      effect: Effect.fn("Lv3ForkSession.beside")(function* (ctx) {
        yield* ctx.tool.transform((editor) => {
          editor.add(search)
          editor.add(read)
        })
        yield* plugin.effect(ctx)
      }),
    })
  return { beside, cost, searched, patch: (patched: boolean) => void (state.patched = patched), answerAs: (form: SearchForm) => void (state.form = form) }
}

const RecordArgs = Schema.Struct({ records: Schema.Array(Schema.Json) })

/**
 * The tool a law writes records with, named as the kernel is (the kernel plugin is not loaded in these worlds): its
 * result carries the records given on metadata.records, beside the cell's operations, as mods/kernel/operations.ts
 * carries a cell's. So a scanner that tells a fork without the read patch by a state-carrying call with no metadata
 * meets one here; a turn with no metadata at all (a prompt, the memory plugin's silent note) is on every fork.
 */
export const RECORD_TOOL = "kernel"

export const recordTool = Plugin.define({
  id: "dotfiles-opencode.lv3-test-record",
  effect: Effect.fn("Lv3Record.plugin")(function* (ctx) {
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: RECORD_TOOL,
        description: "Stand-in for a kernel cell whose tools wrote the records given.",
        input: RecordArgs,
        options: { codemode: false },
        execute: (input) => Effect.succeed({ content: [{ type: "text" as const, text: "recorded " + input.records.length }], metadata: { operations: [], records: [...input.records] } }),
      })
    })
  }),
})

// ── The host's key-value storage ──

const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))
const decodeEnvelope = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number, value: Schema.Json }))

/** The product's compare-and-set store over one plugin's storage in the world (the fork's KV: setIf over the stored rev). */
export const storeIn = (world: World.World, pluginID: string, projectID: string): Cache.SharedStore => {
  const entries = () =>
    Option.getOrElse(Option.fromUndefinedOr(world.storage.get(pluginID)), () => {
      const created = new Map<string, Schema.Json>()
      world.storage.set(pluginID, created)
      return created
    })
  const storage: Shared.SharedStorage = {
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(entries().get(key))),
    setIf: (key, value, expectedRev) =>
      Effect.sync(() => {
        const stored = Option.flatMap(Option.fromUndefinedOr(entries().get(key)), (each) => Option.map(decodeRev(each), (found) => found.rev))
        const matches = Option.match(expectedRev, { onNone: () => Option.isNone(stored), onSome: (want) => Option.contains(stored, want) })
        if (matches) entries().set(key, value)
        return matches
      }),
    scan: (prefix, limit) => Effect.sync(() => [...entries().entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([key, value]): Shared.StorageRow => ({ key, value }))),
    remove: (key) => Effect.sync(() => void entries().delete(key)),
  }
  return Shared.make(storage, projectID)
}

/** A storage row of the world: the plugin that holds it, its key and its value. */
export interface Held {
  readonly pluginID: string
  readonly key: string
  readonly value: Schema.Json
}

/** Every storage row, of whichever plugin, whose key has part (":logview:" for the cache, ":tombstone:" for tombstones). */
export const heldWith = (world: World.World, part: string): ReadonlyArray<Held> =>
  [...world.storage.entries()].flatMap(([pluginID, rows]) => [...rows.entries()].flatMap(([key, value]) => Option.toArray(Option.liftPredicate({ pluginID, key, value }, () => key.includes(part)))))

/** The key part of the cache's rows (shared:<project>:logview:<key>) and of the tombstones' (shared:<project>:tombstone:<sessionID>). */
export const CACHE_PART = ":logview:"
export const TOMBSTONE_PART = ":tombstone:"

/** The cache rows wiped from whichever plugin's storage holds them; tombstones stay. How many went. */
export const wipeCacheIn = (world: World.World): number => {
  const held = heldWith(world, CACHE_PART)
  for (const row of held) Option.map(Option.fromUndefinedOr(world.storage.get(row.pluginID)), (rows) => rows.delete(row.key))
  return held.length
}

/** The project of a shared-store key (shared:<project>:<run>:<key>, mods/kernel/opencode/shared.ts). */
const projectOf = (key: string, part: string): string => key.slice("shared:".length, key.indexOf(part))

/**
 * The cache as the plugins left it, wherever it is kept: its rows' bytes (each key with its stored value; the store's
 * own write counter left out, as lv3-laws.ts cacheBytes leaves it), and what cachedStores reads of it: every store's
 * bytes and the units' alone. "no cache" while no plugin holds a cache row.
 */
export const cacheIn = Effect.fn("Lv3World.cacheIn")(function* (world: World.World) {
  const held = Arr.sort(heldWith(world, CACHE_PART), Order.mapInput(Order.String, (row: Held) => row.key))
  const rows = bytesOf(held.map((row) => [row.key, Option.getOrElse(Option.map(decodeEnvelope(row.value), (envelope) => envelope.value), () => "undecoded")]))
  const cached = yield* Option.match(Arr.head(held), {
    onNone: () => Effect.succeedNone,
    onSome: (row) => cachedObserved(storeIn(world, row.pluginID, projectOf(row.key, CACHE_PART))),
  })
  return Option.match(cached, {
    onNone: () => ({ rows, stores: "no cache", units: "no cache" }),
    onSome: (each) => ({ rows, stores: bytesOf(each.stores), units: bytesOf(each.stores.units) }),
  })
})

/** The tombstones of sessionID, in whichever plugin's storage: how many keys, and the bytes they take as stored (JSON, UTF-8). */
export const tombstonesIn = (world: World.World, sessionID: string) => {
  const held = heldWith(world, TOMBSTONE_PART).filter((row) => row.key.endsWith(":" + sessionID))
  return { keys: held.length, bytes: held.reduce((sum, row) => sum + new TextEncoder().encode(encodeJson(row.value)).length, 0) }
}

/** Not running, and nothing in its inbox that wakes it (a silent note, as the memory plugin's after a compaction, waits for the next turn). */
export const quiet = (world: World.World, sessionID: string): boolean => Option.exists(Option.fromUndefinedOr(world.sessions.get(sessionID)), (session) => !session.running && session.inbox.every((item) => !item.resume))

/** One probe turn in a world whose model makes the call a prompt starting with prefix names (PROBE here; orch-tools-world.ts's PROBE there). */
export const turnIn = (world: World.World, prefix: string) =>
  Effect.fn("Lv3World.turn")(function* (sessionID: string, name: string, input: { readonly [key: string]: Schema.Json }) {
    yield* world.prompt(sessionID, prefix + encodeProbe({ name, input }))
    yield* world.until(() => quiet(world, sessionID), 120_000)
  })

/** The owner's /compact of a session, run to its end. */
export const compactIn = (world: World.World) =>
  Effect.fn("Lv3World.compact")(function* (sessionID: string) {
    yield* world.compact(sessionID)
    yield* world.until(() => quiet(world, sessionID), 120_000)
  })

// ── A world a law drives call by call ──

/** What starts a probe turn: the session's model makes the one call the prompt names, then stops. */
export const PROBE = "lv3:"

const ProbeCall = Schema.fromJsonString(Schema.Struct({ name: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }))
const decodeProbe = Schema.decodeUnknownOption(ProbeCall)
const encodeProbe = Schema.encodeSync(ProbeCall)

/**
 * A world whose model makes the call a probe prompt names (as cmd/orchestrate/orch-tools-world.ts's does), answers a
 * compaction with a summary, and otherwise has nothing to do. offered: the tool names its last request offered.
 */
export const openWorld = (seed: number) => {
  const calls = { count: 0 }
  const offered: Array<string> = []
  const script: World.Script = (request) => {
    if (request.kind === "title") return World.say("LV-3 run")
    if (request.kind === "compaction") return World.say("## Objective\n- LV-3 summary")
    offered.splice(0, offered.length, ...request.tools)
    const messages = world.context(request.sessionID)
    const probed = messages.findLastIndex((message) => message.type === "user" && message.text.startsWith(PROBE))
    const asked = Option.flatMap(Arr.get(messages, probed), (message) => Option.flatMap(Option.liftPredicate(message, (each) => each.type === "user"), (each) => decodeProbe(each.text.slice(PROBE.length))))
    if (Option.isNone(asked) || messages.slice(probed + 1).some((message) => message.type === "tool")) return World.say("Nothing more to do.")
    calls.count += 1
    return World.call("call_lv3_" + calls.count, asked.value.name, asked.value.input)
  }
  const world = World.make({ seed, script })
  return { world, offered, probe: turnIn(world, PROBE), compact: compactIn(world), idle: (sessionID: string) => quiet(world, sessionID) }
}
