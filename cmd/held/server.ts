/**
 * The held prompt as an OpenCode server plugin: a live session's system prompt
 * and tool texts stay the bytes of its last request over an install, until it
 * compacts (../../mods/kernel/held.ts says what is held, told and dropped).
 *
 * It is the last of the server's plugins (../../mods/update/trees.ts), so its
 * request hooks run after every other plugin's, and it holds the front of the
 * request as they leave it. A title's request has its own prompt and is left
 * alone.
 *
 * No options.
 */
import { Plugin } from "@opencode/plugin/effect"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Array as Arr, Effect, Option, Schedule, Schema, Stream } from "effect"
import { withNotices } from "@dotfiles/opencode-kernel/frozen"
import * as Held from "@dotfiles/opencode-kernel/held"

type Request = SessionHooks["context"]

/** How often entries no session uses any more are looked for, after the first look at the start. */
const SWEEP_EVERY = "6 hours"

const HostPart = Schema.Struct({ experimental: Schema.Struct({ instructions: Schema.Array(Schema.Unknown) }) })
const isHostPart = Schema.is(HostPart)
const encodeInput = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeInput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

const frontOf = (event: Request): Held.Front => ({
  agent: event.agent,
  model: `${event.model.providerID}/${event.model.id}`,
  system: event.system.map((part) => ({ host: isHostPart(part.metadata), text: part.text })),
  tools: Object.entries(event.tools).map(([name, tool]) => ({ name, description: tool.description, input: encodeInput(tool.input) })),
})

/** Puts `offer` in the request: a part or a tool whose text is the held one stays the object it was. */
const put = (event: Request, front: Held.Front, offer: Held.Offer) => {
  const hosts = event.system.filter((part) => isHostPart(part.metadata))
  const system = offer.system.flatMap((slot, index) => {
    if (slot.host) return Option.toArray(Arr.get(hosts, offer.system.slice(0, index).filter((each) => each.host).length))
    return [Option.getOrElse(Arr.findFirst(event.system, (part) => part.text === slot.text && !isHostPart(part.metadata)), () => ({ type: "text" as const, text: slot.text }))]
  })
  event.system.splice(0, event.system.length, ...system)
  // The definitions keep their identity, by which the host finds the tool; their order is the held one.
  const live = new Map(Object.entries(event.tools))
  const inputs = new Map(front.tools.map((tool) => [tool.name, tool.input]))
  for (const name of live.keys()) delete event.tools[name]
  for (const held of offer.tools)
    Option.map(Option.fromUndefinedOr(live.get(held.name)), (tool) => {
      tool.description = held.description
      if (inputs.get(held.name) !== held.input) tool.input = decodeInput(held.input)
      event.tools[held.name] = tool
    })
  if (offer.notices.length > 0)
    event.messages.splice(0, event.messages.length, ...withNotices(event.messages, offer.notices, (text): Request["messages"][number] => ({ role: "user", content: [{ type: "text", text }] })))
}

/** The plugin, under the breaking mark of its sources, or the one a test names. */
export const make = (breaking?: number) =>
  Plugin.define({
    id: "dotfiles-opencode.held",
    effect: Effect.fn("Held.plugin")(function* (ctx) {
      const held = Held.make(ctx.storage, breaking)
      /** A hold that breaks leaves the request as the other plugins made it: the session goes on, at the price of its cache. */
      const over = (offer: Held.Holder["offer"]) => (event: Request) =>
        Effect.suspend(() => {
          const front = frontOf(event)
          return Effect.map(offer(event.sessionID, front, event.messages), (each) => put(event, front, each))
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("held: the session's texts were not held", { sessionID: event.sessionID, cause })))
      yield* ctx.session.hook("context", over(held.offer))
      yield* ctx.session.hook("compaction", over(held.aside))
      yield* ctx.session.hook("generate", over(held.aside))
      yield* ctx.session.hook("experimental.compaction.ended", (event) => held.forget(event.sessionID))
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
          Stream.runForEach((event) => held.forget(event.data.sessionID)),
          Effect.ignoreCause,
        ),
      )
      yield* Effect.forkScoped(held.sweep.pipe(Effect.ignoreCause, Effect.repeat(Schedule.spaced(SWEEP_EVERY))))
    }),
  })

export default make()
