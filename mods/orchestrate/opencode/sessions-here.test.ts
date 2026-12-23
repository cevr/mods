// The retention index's question of its candidates: one read of each, once, until its own event names it.
import { expect } from "bun:test"
import { Data, Effect, Option } from "effect"
import { it } from "effect-bun-test"
import * as SessionsHere from "./sessions-here.ts"

class HostDown extends Data.TaggedError("HostDown") {}
class NotFound extends Data.TaggedError("Session.NotFoundError") {}

const HERE = "/nonexistent/loop-probe-x"

it.effect("each session is read once, and again only after its own event; a failed read is no answer and is not kept", () =>
  Effect.gen(function* () {
    const places = new Map([["ses_a", HERE], ["ses_b", "/nonexistent/loop-probe-y"], ["ses_down", "down"]])
    const reads: Array<string> = []
    const here = SessionsHere.make(HERE, (session) =>
      Effect.suspend((): Effect.Effect<string, HostDown | NotFound> => {
        reads.push(session)
        if (places.get(session) === "down") return Effect.fail(new HostDown())
        return Effect.mapError(Effect.fromOption(Option.fromUndefinedOr(places.get(session))), () => new NotFound())
      }))
    const asked = ["ses_a", "ses_b", "ses_gone"]
    expect([...(yield* here.among(asked))]).toEqual(["ses_a"])
    expect([...(yield* here.among(asked))]).toEqual(["ses_a"])
    expect(reads.toSorted()).toEqual(asked)

    places.set("ses_b", HERE).delete("ses_a")
    here.heard({ type: "session.deleted", data: { sessionID: "ses_a" } })
    here.heard({ type: "session.moved", data: { sessionID: "ses_b" } })
    here.heard({ type: "session.execution.started", data: { sessionID: "ses_gone" } })
    expect([...(yield* here.among(asked))]).toEqual(["ses_b"])
    expect(reads.length).toBe(5)

    expect(yield* Effect.flip(here.among(["ses_down"]))).toEqual(new HostDown())
    places.set("ses_down", HERE)
    expect([...(yield* here.among(["ses_down"]))]).toEqual(["ses_down"])
  }))
