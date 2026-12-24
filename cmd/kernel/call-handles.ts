// The handle registry as the kernel reaches it: the wakes' HANDLES RPC
// (@dotfiles/opencode-wake/handle). The kernel opens a `call` handle for each
// call a cut kept running, settles it once from the call's own end, and stops
// the work of a handle the registry cancels; a cell reads its handles through
// `tools.handles`. With no wakes plugin to answer, nothing is opened, so a cut
// keeps nothing running it could not tell the end of.
import type { Plugin } from "@opencode/plugin/effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { CallHandles, type HandleAction } from "@dotfiles/opencode-kernel/service"
import type { Standing } from "@dotfiles/opencode-kernel/cell-line"
import { isRoutine } from "@dotfiles/opencode-kernel/routine"
import { CallFailed, messageOf } from "@dotfiles/opencode-kernel/tools"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { Cause, Effect, Fiber, Layer, Option, Schema, Stream, Struct } from "effect"

const Opened = Schema.Struct({ opened: Schema.Boolean })
const Written = Schema.Struct({ written: Schema.Boolean })
/** The registry's events: the handles whose work is to stop (`cancelled`), or that it told as lost (`lost`). */
const Told = Schema.Struct({ ids: Schema.Array(Schema.String) })

/** What a cell asks of a handle: its id. */
const ById = Schema.Struct({ id: Schema.String })

/** A call by the name a letter gives it. */
const named = (ran: { readonly call?: string }) => Option.match(Option.fromUndefinedOr(ran.call), { onNone: () => ({}), onSome: (call) => ({ call: `tools.${call}` }) })

const lineOf = (id: string, at: Standing) => ({ id, line: at.line, ...named(at), ...Struct.pick(at, ["unsaved"]) })

/** The registry's answer as the cell reads it: JSON, whatever the RPC's own type. */
const asJson = Schema.decodeUnknownEffect(Schema.Json)
const decodeTold = Schema.decodeUnknownOption(Told)

/** The settles kept for the next registry: the newest this many. */
const UNSETTLED_KEPT = 200
/** How long a closing instance waits to be asked for them: the next one asks as soon as its plugins are up. */
const ASKED_MS = 3_000

export const fromContext = (ctx: Plugin.Context) => {
  // Reached at each use: a host that offers no RPC fails the use, never the plugin's start.
  const rpc = () => ctx.rpc(Handles.HANDLES)
  const unreachable = (action: string) => (cause: unknown) => new CallFailed({ message: `tools.handles.${action}: the handle registry did not answer: ${messageOf(cause)}` })
  /** The registry's answer to a cell, as JSON; a registry that does not answer is the call's failure. */
  const answered = (action: HandleAction, asked: Effect.Effect<unknown, unknown>) =>
    asked.pipe(
      Effect.flatMap(asJson),
      Effect.catchCause((cause) => Effect.fail(unreachable(action)(Cause.squash(cause)))),
    )
  /** A handle's reading, or its cancel. */
  const byId = (sessionID: string, action: HandleAction, id: string) => {
    if (action === "get") return rpc().get({ sessionID, id })
    return rpc().cancel({ sessionID, id })
  }
  /** One of `tools.handles` for a cell of `sessionID`. */
  const read = (sessionID: string, action: HandleAction, input: Json): Effect.Effect<Json, CallFailed> => {
    if (action === "list") return answered(action, Effect.suspend(() => rpc().list({ sessionID })))
    return Schema.decodeUnknownEffect(ById)(input).pipe(
      Effect.mapError(() => new CallFailed({ message: `tools.handles.${action} takes id or { id }: the handle's id` })),
      Effect.flatMap(({ id }) => answered(action, Effect.suspend(() => byId(sessionID, action, id)))),
    )
  }
  /** The ids each of the registry's `event`s names. */
  const told = (event: "cancelled" | "lost" | "recorded") =>
    Stream.suspend(() => rpc().events.subscribe(event)).pipe(
      // Its data, whether the host hands the event that carries it or the data alone.
      Stream.map((heard) => Option.match(Option.orElse(decodeTold(heard.data), () => decodeTold(heard)), { onNone: () => [], onSome: ({ ids }) => ids })),
      // With no registry there is nothing to stop. No retry: an idle kernel polls nothing (W5a).
      Stream.catchCause(() => Stream.empty),
    )
  /** The handles this instance opened and settled with no registry yet: it alone answers for them. */
  const running = new Set<string>()
  /**
   * The settles no registry took, newest last. An instance whose plugins reloaded under a turn reaches none again, and
   * the next instance's asks it to leave what it ran (`lost`): the answer (`left`) carries them.
   */
  const unsettled = new Map<string, { readonly id: string; readonly outcome: string }>()
  const keep = (ask: { readonly id: string; readonly outcome: string }) => {
    unsettled.set(ask.id, ask)
    for (const oldest of [...unsettled.keys()].slice(0, -UNSETTLED_KEPT)) unsettled.delete(oldest)
  }
  return Layer.effect(
    CallHandles,
    Effect.gen(function* () {
      const leaves = yield* ctx.rpc.register(Handles.LEAVES, {}).pipe(Effect.orDie)
      const cellsEnd = yield* ctx.rpc.register(Handles.KERNEL, {}).pipe(Effect.orDie)
      const left = (ids: ReadonlyArray<string>) =>
        Effect.suspend(() => {
          // Every kernel of the server hears what is asked: an empty answer of another would be taken for the owner's.
          if (!ids.some((id) => running.has(id))) return Effect.void
          return Effect.andThen(
            leaves.events.emit("left", { ids, settles: ids.flatMap((id) => Option.toArray(Option.fromUndefinedOr(unsettled.get(id)))) }),
            Effect.sync(() => ids.forEach((id) => unsettled.delete(id))),
          )
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("kernel: could not say which handles it left", { cause })),
        )
      // The turn that kept this instance may end before the next one asks. A lost one's end is that one's to tell anyway.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          if (![...unsettled.values()].some(({ outcome }) => outcome !== "lost")) return Effect.void
          return told("lost").pipe(Stream.filter((ids) => ids.some((id) => unsettled.has(id))), Stream.take(1), Stream.runForEach(left), Effect.timeoutOption(ASKED_MS), Effect.asVoid)
        }),
      )
      return CallHandles.of({
        open: (session, id, tool, ran) =>
          Effect.suspend(() => rpc().open({ id, sessionID: session, kind: "call", tool, routine: isRoutine(tool), ...ran, ...named(ran) })).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Opened)),
            Effect.map((answer) => answer.opened),
            Effect.tap((opened) => Effect.when(Effect.sync(() => running.add(id)), Effect.succeed(opened))),
            Effect.catchCause((cause) => Effect.logWarning("kernel: could not record a cut call's handle", { id, cause }).pipe(Effect.as(false))),
          ),
        stopped: (cells) =>
          Effect.gen(function* () {
            if (cells.length === 0) return
            const ids = new Set(cells.map((each) => each.id))
            // Heard before it is asked for: the answer is an event, and none waits for a later listener.
            const recorded = yield* Effect.forkScoped(told("recorded").pipe(Stream.filter((all) => all.some((id) => ids.has(id))), Stream.take(1), Stream.runDrain), { startImmediately: true })
            yield* cellsEnd.events.emit("stopped", { cells: cells.map(({ id, at }) => lineOf(id, at)) })
            yield* Fiber.join(recorded)
          }).pipe(
            Effect.scoped,
            Effect.catchCause((cause) => Effect.logWarning("kernel: could not record what the cells that ran on saved", { cause })),
          ),
        line: (id, at) =>
          Effect.suspend(() => rpc().line(lineOf(id, at))).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Written)),
            Effect.map((answer) => answer.written),
            Effect.catchCause((cause) => Effect.logWarning("kernel: could not record the line a cell is to run", { id, cause }).pipe(Effect.as(false))),
          ),
        settle: (id, outcome, value, to, record, awaited, cell) =>
          Effect.suspend(() => {
            const ask = {
              id,
              outcome,
              awaited,
              ...Option.match(value, { onNone: () => ({}), onSome: (kept) => ({ value: kept }) }),
              ...Option.match(to, { onNone: () => ({}), onSome: (started) => ({ to: started }) }),
              ...Option.match(record, { onNone: () => ({}), onSome: (ended) => ({ record: ended }) }),
              ...cell,
            }
            return Effect.suspend(() => rpc().settle(ask)).pipe(
              Effect.andThen(Effect.sync(() => void running.delete(id))),
              Effect.catchCause((cause) => Effect.andThen(Effect.sync(() => keep(ask)), Effect.logWarning("kernel: could not settle a call's handle", { id, cause }))),
            )
          }),
        cancelled: told("cancelled"),
        lost: told("lost"),
        left,
        read,
      })
    }),
  )
}
