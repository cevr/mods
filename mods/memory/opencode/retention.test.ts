// RetentionHost over a stand-in of OpenCode's plugin context (retention.ts `layer`): a session's activity, running
// and archived as the rule reads them; every page of the list; a tree level by level; the markers of each
// neighbour on the tree's sessions only; a neighbour not active (still loading, or failed) or failing guards every session.
import { describe, expect } from "bun:test"
import { DateTime, Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { RetentionHost } from "../service.ts"
import { factOf, type Host, layer, PAGE, PLUGINS, type SessionRecord } from "./retention.ts"

const at = (ms: number) => DateTime.makeUnsafe(ms)
const record = (id: string, fields: Partial<SessionRecord["time"]> & { readonly parentID?: string } = {}): SessionRecord => ({
  id,
  ...Option.match(Option.fromNullishOr(fields.parentID), { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
  time: { created: at(1_000), updated: at(2_000), ...fields },
})

/** The fork's NotFound, as the host's `session.get` fails with it. */
const NOT_FOUND = Schema.TaggedStruct("Session.NotFoundError", {}).make({})

const ALL = [PLUGINS.wake, PLUGINS.questions, PLUGINS.queue, PLUGINS.orchestrate]

const hostOf = (sessions: ReadonlyArray<SessionRecord>, fields: Partial<Host<number>> = {}): Host<number> => ({
  page: (parent, cursor) =>
    Effect.sync(() => {
      const from = Option.getOrElse(cursor, () => 0)
      const rows = sessions.filter((session) => Option.match(parent, { onNone: () => true, onSome: (id) => session.parentID === id }))
      return { data: rows.slice(from, from + PAGE), next: Option.some(from + PAGE) }
    }),
  get: (id) => Option.match(Option.fromNullishOr(sessions.find((session) => session.id === id)), { onNone: () => Effect.fail(NOT_FOUND), onSome: Effect.succeed }),
  remove: () => Effect.void,
  plugins: Effect.succeed(ALL),
  pending: () => Effect.succeed({ entries: [] }),
  jobs: () => Effect.succeed({ jobs: [] }),
  open: () => Effect.succeed({ questions: [] }),
  queue: () => Effect.succeed({ items: [] }),
  lost: () => Effect.succeed({ lines: [], keys: [] }),
  ...fields,
})

const read = <A, E>(host: Host<number>, body: (retention: RetentionHost["Service"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(Effect.service(RetentionHost), body).pipe(Effect.provide(layer(host)))

describe("the OpenCode retention host", () => {
  it.effect("reads activity as the newest time, running as busy after idle, archived as the owner's archive", () =>
    Effect.sync(() => {
      expect(factOf(record("ses_a", { viewed: at(9_000), idle: at(5_000) }))).toEqual({ id: "ses_a", parentID: Option.none(), activity: 9_000, running: false, archived: false })
      expect(factOf(record("ses_b", { busy: at(6_000), idle: at(5_000), parentID: "ses_a" })).running).toBe(true)
      expect(factOf(record("ses_c", { busy: at(4_000), idle: at(5_000) })).running).toBe(false)
      expect(factOf(record("ses_d", { busy: at(4_000) })).running).toBe(true)
      expect(factOf(record("ses_e", { archived: at(3_000) })).archived).toBe(true)
    }),
  )

  it.effect("lists every page, and a tree level by level", () => {
    const many = Array.from({ length: PAGE + 3 }, (_, i) => record(`ses_${i}`))
    const family = [record("ses_root"), record("ses_kid", { parentID: "ses_root" }), record("ses_grandkid", { parentID: "ses_kid" }), record("ses_other")]
    return Effect.gen(function* () {
      expect((yield* read(hostOf(many), (host) => host.sessions)).length).toBe(PAGE + 3)
      expect((yield* read(hostOf(family), (host) => host.tree("ses_root"))).map((fact) => fact.id)).toEqual(["ses_root", "ses_kid", "ses_grandkid"])
      expect(yield* read(hostOf(family), (host) => host.tree("ses_gone"))).toEqual([])
      expect(yield* read(hostOf(family), (host) => host.session("ses_gone"))).toEqual(Option.none())
    })
  })

  it.effect("guards the tree's sessions each neighbour names, and only those", () => {
    const STATES = new Map([["ses_c", "running"]])
    const tree = { root: "ses_r", ids: ["ses_r", "ses_a", "ses_b", "ses_c", "ses_d", "ses_e"] }
    const host = hostOf([], {
      pending: () =>
        Effect.succeed({
          entries: [
            { id: "w1", kind: "alarm", sessionID: "ses_a" },
            { id: "w2", kind: "latch", sessionID: "ses_r", child: "ses_b" },
            { id: "w3", kind: "monitor", sessionID: "ses_elsewhere" },
          ],
        }),
      jobs: (id) => Effect.succeed({ jobs: [{ sessionID: id, state: STATES.get(id) ?? "exited" }] }),
      open: () => Effect.succeed({ questions: [{ sessionID: "ses_d" }], held: [{ sessionID: "ses_x", to: "ses_e" }] }),
      queue: (id) => Effect.succeed({ items: Option.toArray(Option.liftPredicate({ state: "done", session: "ses_a" }, () => id === "ses_r")) }),
      lost: () => Effect.succeed({ lines: ["a lane"], keys: ["lane:x"] }),
    })
    return Effect.map(read(host, (retention) => retention.guards(tree)), (guards) =>
      expect(Object.fromEntries(guards)).toEqual({
        ses_a: ["wake"],
        ses_r: ["latch", "commitment"],
        ses_b: ["latch"],
        ses_c: ["job"],
        ses_d: ["question"],
        ses_e: ["question"],
      }),
    )
  })

  it.effect("guards every session for a neighbour not active yet, and for one that fails", () => {
    const tree = { root: "ses_r", ids: ["ses_r", "ses_a"] }
    const failing = hostOf([], { plugins: Effect.succeed([PLUGINS.queue]), queue: () => Effect.fail("down"), pending: () => Effect.die("never asked") })
    return Effect.gen(function* () {
      expect(Object.fromEntries(yield* read(failing, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
      const loading = hostOf([], { plugins: Effect.succeed([PLUGINS.wake, PLUGINS.queue, PLUGINS.orchestrate]), open: () => Effect.die("never asked") })
      expect(Object.fromEntries(yield* read(loading, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
      const blind = hostOf([], { plugins: Effect.fail("no list") })
      expect(Object.fromEntries(yield* read(blind, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
    })
  })
})
