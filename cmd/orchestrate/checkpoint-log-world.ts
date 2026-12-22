// Checkpoint from the log, at the plugins (mods/log-view/SPEC.md, section "Checkpoint from the log"): what the
// plugin-seam laws share.
//
// The real orchestrate, questions, queue and memory plugins run on the simulated host. The simulated host keeps no tool
// metadata and has no session search, so the installed read path is the stand-in LV-3's laws use (../memory/lv3-world.ts:
// a keeper of each call's metadata and the fork's session tools over the world's own sessions), loaded beside the
// memory plugin, whose RAW rpc is how a plugin reads a session's log. Nothing here is product.
//
// A session's model makes the one call a prompt starting with PROBE names, so every call is a turn of the log; the
// world's model answers a compaction request with MODEL_SUMMARY, so a checkpoint that is not that text was not asked
// of the model.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import { citedIn } from "../../mods/log-view/checkpoint-laws.ts"
import type { MemoryRunLedger } from "@dotfiles/opencode-status/memory/ledger-calls"
import * as MemoryFiles from "../../mods/memory/memory/files.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import { makeForkSession, makeKeeper, quiet, turnIn } from "../memory/lv3-world.ts"
import { liveWith, make } from "../memory/server.ts"

export const WORK = "/scratch/checkpoint-log"
/** A Wednesday afternoon, so the Sabbath holds nothing. */
export const PIN = "2026-11-04T15:00:00Z"
export const MODEL_SUMMARY = "## Objective\n- sim summary"
export const PROBE = "ckpt:"
const DB = "/scratch/state/memory.db"

/** How the orchestrate plugin's checkpoint option names an agent. */
export type Way = "summary" | "derived"

/** The options the orchestrate plugin is loaded with. */
type Loaded = { now: string; record: string; checkpoint?: Readonly<Record<string, Way>> }

const ProbeCall = Schema.fromJsonString(Schema.Struct({ name: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }))
const decodeProbe = Schema.decodeUnknownOption(ProbeCall)

/** What a world may add: a law's own, each absent by default. */
export interface Given {
  /** The host's run rows, read by the status plugin, which is loaded with them. */
  readonly runs?: MemoryRunLedger
  /** The tokens of recent turns a compaction keeps word for word (sim/host.ts `compactionTail`). */
  readonly compactionTail?: number
  /** The call a turn of his asks for, by the turn's words: his words then hold nothing of the call's input. */
  readonly planned?: ReadonlyMap<string, typeof ProbeCall.Type>
}

/**
 * One world: the plugins loaded for WORK, the orchestrate plugin under the checkpoint option given (none: the option
 * absent, its default). record: where the commitment record's file goes (a scratch folder of the test's).
 */
export const open = Effect.fn("CheckpointLogWorld.open")(function* (seed: number, record: string, checkpoint: Option.Option<Readonly<Record<string, Way>>>, given: Given = {}) {
  const calls = { count: 0 }
  const planned = Option.getOrElse(Option.fromUndefinedOr(given.planned), (): ReadonlyMap<string, typeof ProbeCall.Type> => new Map())
  const script: World.Script = (request) => {
    if (request.kind === "title") return World.say("Checkpoint from the log")
    if (request.kind === "compaction") return World.say(MODEL_SUMMARY)
    const messages = world.context(request.sessionID)
    const probed = messages.findLastIndex((message) => message.type === "user" && (message.text.startsWith(PROBE) || planned.has(message.text)))
    const asked = Option.flatMap(Arr.get(messages, probed), (message) =>
      Option.flatMap(Option.liftPredicate(message, (each) => each.type === "user"), (each) => Option.orElse(Option.fromUndefinedOr(planned.get(each.text)), () => decodeProbe(each.text.slice(PROBE.length)))),
    )
    if (Option.isNone(asked) || messages.slice(probed + 1).some((message) => message.type === "tool")) return World.say("noted")
    calls.count += 1
    return World.call("call_ckpt_" + calls.count, asked.value.name, asked.value.input)
  }
  const world = World.make({ seed, start: Date.parse(PIN), script, ...Option.match(Option.fromUndefinedOr(given.compactionTail), { onNone: () => ({}), onSome: (compactionTail) => ({ compactionTail }) }) })
  // The options object the orchestrate plugin is loaded with: a restart builds the plugin again from it, so setting
  // its checkpoint field and restarting is the owner editing the option and the server reloading.
  const options: Loaded = { now: PIN, record }
  Option.map(checkpoint, (named) => (options.checkpoint = named))
  const files = yield* MemoryFiles.make
  const keeper = makeKeeper()
  const fork = makeForkSession(world, keeper)
  yield* world.load(Plugins.orchestrate(), { directory: WORK, options })
  yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(given.runs)), (runs) => world.load(Plugins.status(runs), { directory: WORK }), { discard: true })
  yield* world.load(Plugins.questions, { directory: WORK })
  yield* world.load(Plugins.queue(), { directory: WORK })
  yield* world.load(keeper.plugin, { directory: WORK })
  yield* world.load(fork.beside(make(liveWith(files.files))), { directory: WORK, options: { path: DB, retention: false } })
  const rest = (sessionID: string) => world.until(() => quiet(world, sessionID), 120_000)
  /** His turn: its id in the log. */
  const say = Effect.fn("CheckpointLogWorld.say")(function* (sessionID: string, text: string) {
    yield* world.prompt(sessionID, text)
    yield* rest(sessionID)
    return Option.getOrElse(Option.map(Arr.findLast(world.messages(sessionID), (each) => each.type === "user" && each.text === text), (message) => message.id), () => "none")
  })
  const compactionRequests = (sessionID: string) => world.requests().filter((request) => request.sessionID === sessionID && request.kind === "compaction").length
  /** The owner's /compact, run to its end: the checkpoint it left, its turn's id, the model requests it made and the virtual time it took. */
  const compact = Effect.fn("CheckpointLogWorld.compact")(function* (sessionID: string) {
    const asked = compactionRequests(sessionID)
    const began = world.now()
    yield* world.compact(sessionID)
    yield* rest(sessionID)
    const done = Arr.findLast(world.messages(sessionID), (message) => message.type === "compaction")
    return {
      summary: Option.getOrElse(Option.map(done, (message) => Match.value(message).pipe(Match.when({ type: "compaction" }, (each) => each.summary), Match.orElse(() => ""))), () => ""),
      turn: Option.getOrElse(Option.map(done, (message) => message.id), () => "none"),
      asked: compactionRequests(sessionID) - asked,
      took: world.now() - began,
    }
  })
  /** The option set (none: taken away) and the server reloaded, as an edit of the option does. */
  const setOption = (named: Option.Option<Readonly<Record<string, Way>>>) =>
    Effect.suspend(() => {
      delete options.checkpoint
      Option.map(named, (each) => (options.checkpoint = each))
      return world.restart
    })
  /** The ids of the session's turns: what a line may cite. */
  const turnIds = (sessionID: string) => new Set(world.messages(sessionID).map((message) => message.id))
  /** The first turn whose call was name with an input holding marker: the turn a line about that call's row cites. */
  const callTurn = (sessionID: string, name: string, marker: string) =>
    Option.getOrElse(Option.map(Arr.findFirst(world.messages(sessionID), (message) => message.type === "assistant" && Option.exists(message.call, (call) => call.name === name && encodeJson(call.input).includes(marker))), (message) => message.id), () => "none")
  return { world, fork, call: turnIn(world, PROBE), say, compact, setOption, turnIds, callTurn, cited: (line: string, sessionID: string) => citedIn(line, sessionID) }
})

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
