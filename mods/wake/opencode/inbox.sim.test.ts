// What the wakes know of a session's unread input, fed by the host's inbox events on the simulated host: `queued` is
// whether all of it waits in the queue (a letter then goes behind the queue's head, registry.ts `began`), kept as a
// client changes an item's delivery. That the host sends those events so is sim/host-laws.ts `LAW.deliveryChanged`.
import { Plugin } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { expect } from "bun:test"
import { Deferred, Effect } from "effect"
import { simulationTest } from "../../../sim/seed.ts"
import * as World from "../../../sim/world.ts"
import * as Inbox from "./inbox.ts"

const WORK = "/scratch/inbox-delivery"

simulationTest(
  "a session's input is all queued only while a client has moved every unread item to the queue",
  Effect.gen(function* () {
    const world = World.make({ seed: 1, script: () => World.say("ok") })
    const inboxes = Inbox.make()
    const loaded = yield* Deferred.make<Plugin.Context>()
    yield* world.load(
      Plugin.define({ id: "inbox-delivery-probe", effect: (ctx) => Inbox.install(ctx, inboxes).pipe(Effect.andThen(Deferred.succeed(loaded, ctx)), Effect.asVoid) }),
      { directory: WORK },
    )
    const ctx = yield* Deferred.await(loaded)
    const session = yield* world.session(WORK)
    const leave = (id: string) => ctx.session.synthetic({ sessionID: SessionID.make(session), id: SessionMessage.ID.make(id), text: id, description: "note", resume: false }).pipe(Effect.andThen(world.advance(100)))
    const move = (id: string, delivery: "steer" | "queue") => world.deliver(session, id, delivery).pipe(Effect.andThen(world.advance(100)))
    const known = () => ({ has: inboxes.has(session), queued: inboxes.queued(session) })

    yield* leave("msg_one")
    expect(known()).toEqual({ has: true, queued: false })
    yield* move("msg_one", "queue")
    expect(known()).toEqual({ has: true, queued: true })
    yield* leave("msg_two")
    expect(known()).toEqual({ has: true, queued: false })
    yield* move("msg_two", "queue")
    expect(known()).toEqual({ has: true, queued: true })
    // Steered again, it starts a turn, and the queue's head the one after: both are read.
    yield* move("msg_one", "steer")
    yield* world.advance(60_000)
    expect(known()).toEqual({ has: false, queued: false })
  }),
)
