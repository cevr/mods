// RetentionHost over a stand-in of OpenCode's plugin context (retention.ts `layer`): a session's activity, running
// and archived as the rule reads them; every page of the list; a tree level by level; the markers of each
// neighbour on the tree's sessions only; a neighbour not active (still loading, or failed) or failing guards every session.
import { describe, expect } from "bun:test"
import { Boolean as Bool, DateTime, type Duration, Effect, Option, Record as Rec, Ref, Schema } from "effect"
import { it } from "effect-bun-test"
import { type Keep, keepOf } from "../retention.ts"
import { RetentionHost } from "../service.ts"
import { type Ask, factOf, type Host, layer, PAGE, PLUGINS, type SessionRecord, SOURCE_NAMES, SOURCES, type SourceName } from "./retention.ts"

const at = (ms: number) => DateTime.makeUnsafe(ms)
/** The project a test tree lives in, and another location (the home a cold server starts in). */
const PROJECT = "/work/project"
const HOME = "/home/someone"

const record = (id: string, fields: Partial<SessionRecord["time"]> & { readonly parentID?: string } = {}): SessionRecord => ({
  id,
  location: { directory: PROJECT },
  ...Option.match(Option.fromNullishOr(fields.parentID), { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
  time: { created: at(1_000), updated: at(2_000), ...fields },
})

/** The fork's NotFound, as the host's `session.get` fails with it. */
const NOT_FOUND = Schema.TaggedStruct("Session.NotFoundError", {}).make({})

const ALL = [PLUGINS.wake, PLUGINS.questions, PLUGINS.queue, PLUGINS.orchestrate]

/**
 * What each source's answer can see, as its neighbour keeps it: "host" (a store once per host: the plugin storage, a
 * state dir), or "location" (only the project of the plugin copy that answers: orchestrate's record, units, lanes).
 */
const SEES: Record<SourceName, "host" | "location"> = {
  "wake.pending": "host",
  "wake.jobs": "host",
  "questions.open": "host",
  "queue.get": "host",
  "orchestrate.lost": "location",
}
/** What a source answering from a copy at `copyAt` says it covers. */
const coversOf = (name: SourceName, copyAt: string): Schema.Json => Bool.match(SEES[name] === "host", { onTrue: () => "host", onFalse: () => ({ location: copyAt }) })

/** Each source's complete answer that protects nothing, from a copy in the tree's project. */
const EMPTY_BODY: Record<SourceName, { readonly [field: string]: Schema.Json }> = {
  "wake.pending": { entries: [] },
  "wake.jobs": { jobs: [] },
  "questions.open": { questions: [] },
  "queue.get": { items: [] },
  "orchestrate.lost": { lines: [], keys: [] },
}
const emptyFrom = (name: SourceName, copyAt: string) => ({ ...EMPTY_BODY[name], complete: true, covers: coversOf(name, copyAt) })
const EMPTY: Record<SourceName, (ask: Ask) => { readonly [field: string]: Schema.Json }> = Rec.map(EMPTY_BODY, (_, name) => () => emptyFrom(name, PROJECT))

/** Each source's complete answer that protects the session it is asked about (the tree's root for a whole-tree ask). */
const FULL_BODY: Record<SourceName, (ask: Ask) => { readonly [field: string]: Schema.Json }> = {
  "wake.pending": (ask) => ({ entries: [{ id: "w1", kind: "monitor", sessionID: ask.sessionID }] }),
  "wake.jobs": (ask) => ({ jobs: [{ sessionID: ask.sessionID, state: "running" }] }),
  "questions.open": (ask) => ({ questions: [{ sessionID: ask.sessionID }] }),
  "queue.get": () => ({ items: [{ state: "open" }] }),
  "orchestrate.lost": () => ({ lines: ["Commitments: keep-1"], keys: ["commitment:keep-1"] }),
}
const FULL: Record<SourceName, (ask: Ask) => { readonly [field: string]: Schema.Json }> = Rec.map(FULL_BODY, (body, name) => (ask: Ask) => ({ ...body(ask), complete: true, covers: coversOf(name, PROJECT) }))

/** What a copy at `copyAt` answers about a tree in PROJECT that this source protects: the protection when it can see it, else nothing. */
const seenFrom = (name: SourceName, copyAt: string) => (ask: Ask) =>
  Bool.match(SEES[name] === "host" || copyAt === PROJECT, {
    onTrue: () => ({ ...FULL_BODY[name](ask), complete: true, covers: coversOf(name, copyAt) }),
    onFalse: () => emptyFrom(name, copyAt),
  })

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
  ask: (name, ask) => Effect.succeed(EMPTY[name](ask)),
  ...fields,
})

/** The sessions the guard tests name, all in PROJECT. */
const NAMED = ["ses_r", "ses_a", "ses_b", "ses_c", "ses_d", "ses_e", "ses_k"].map((id) => record(id))

/** A host whose sources answer from `answers`, by name, and the rest complete and empty. */
const answering = (answers: Partial<Record<SourceName, (ask: Ask) => Effect.Effect<unknown, unknown>>>, fields: Partial<Host<number>> = {}) =>
  hostOf(NAMED, { ask: (name, ask) => Option.match(Option.fromNullishOr(answers[name]), { onNone: () => Effect.succeed(EMPTY[name](ask)), onSome: (answer) => answer(ask) }), ...fields })

const read = <A, E>(host: Host<number>, body: (retention: RetentionHost["Service"]) => Effect.Effect<A, E>, callTimeout: Duration.Input = "30 seconds") =>
  Effect.flatMap(Effect.service(RetentionHost), body).pipe(Effect.provide(layer(host, callTimeout)))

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
    const host = answering({
      "wake.pending": () =>
        Effect.succeed({
          entries: [
            { id: "w1", kind: "alarm", sessionID: "ses_a" },
            { id: "w2", kind: "latch", sessionID: "ses_r", child: "ses_b" },
            { id: "w3", kind: "monitor", sessionID: "ses_elsewhere" },
          ],
          complete: true,
          covers: "host",
        }),
      "wake.jobs": (ask) => Effect.succeed({ jobs: [{ sessionID: ask.sessionID, state: STATES.get(ask.sessionID) ?? "exited" }], complete: true, covers: "host" }),
      "questions.open": () => Effect.succeed({ questions: [{ sessionID: "ses_d" }], held: [{ sessionID: "ses_x", to: "ses_e" }], complete: true, covers: "host" }),
      "queue.get": (ask) => Effect.succeed({ items: Option.toArray(Option.liftPredicate({ state: "done", session: "ses_a" }, () => ask.sessionID === "ses_r")), complete: true, covers: "host" }),
      "orchestrate.lost": () => Effect.succeed({ lines: ["a lane"], keys: ["lane:x"], complete: true, covers: { location: PROJECT } }),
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
    const failing = answering({ "queue.get": () => Effect.fail("down") }, { plugins: Effect.succeed([PLUGINS.queue]) })
    return Effect.gen(function* () {
      expect(Object.fromEntries(yield* read(failing, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
      const loading = hostOf(NAMED, { plugins: Effect.succeed([PLUGINS.wake, PLUGINS.queue, PLUGINS.orchestrate]) })
      expect(Object.fromEntries(yield* read(loading, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
      const blind = hostOf(NAMED, { plugins: Effect.fail("no list") })
      expect(Object.fromEntries(yield* read(blind, (retention) => retention.guards(tree)))).toEqual({ ses_r: ["unread"], ses_a: ["unread"] })
    })
  })

  // The law of every protection source (the whole registry, `SOURCE_NAMES`, so a source added later is held to it):
  // whatever a source does at a start (slow past the call timeout, an answer that does not say it is complete and
  // then the full one, an error, its plugin absent), a tree it protects is never left unguarded. The controls show
  // each source is read: complete and empty guards nothing, complete and full guards the tree.
  const MODES = {
    slow: (): ((ask: Ask) => Effect.Effect<unknown, unknown>) => () => Effect.never,
    "empty-then-full": (name: SourceName): ((ask: Ask) => Effect.Effect<unknown, unknown>) => {
      const asked = new Set<string>()
      return (ask) =>
        Effect.sync(() => {
          const first = !asked.has(ask.sessionID)
          asked.add(ask.sessionID)
          return Bool.match(first, { onTrue: () => Rec.remove(EMPTY[name](ask), "complete"), onFalse: () => FULL[name](ask) })
        })
    },
    erroring: (): ((ask: Ask) => Effect.Effect<unknown, unknown>) => () => Effect.fail("the neighbour failed"),
  } as const
  const tree = { root: "ses_r", ids: ["ses_r", "ses_k"] }
  const TREE = { ...tree, newest: 0, oldest: 0 }
  const BY_ID = new Map(["ses_r", "ses_k"].map((id) => [id, factOf(record(id))] as const))
  const guarded = (host: Host<number>) => Effect.map(read(host, (retention) => retention.guards(tree), "20 millis"), (guards) => guards.size > 0)

  it.live("keeps a protected tree for every source, slow, empty then full, erroring or absent at a start", () =>
    Effect.forEach(
      SOURCE_NAMES,
      (name) =>
        Effect.gen(function* () {
          const plugin = SOURCES[name].plugin
          const control = [yield* guarded(answering({ [name]: (ask: Ask) => Effect.succeed(EMPTY[name](ask)) })), yield* guarded(answering({ [name]: (ask: Ask) => Effect.succeed(FULL[name](ask)) }))]
          const absent = [yield* guarded(hostOf(NAMED, { plugins: Effect.succeed(ALL.filter((id) => id !== plugin)) }))]
          const modes = yield* Effect.forEach(Rec.toEntries(MODES), ([mode, answer]) => {
            const host = answering({ [name]: answer(name) })
            return Effect.map(Effect.all([guarded(host), guarded(host)]), (twice) => [mode, twice] as const)
          })
          expect({ name, control, absent }).toEqual({ name, control: [false, true], absent: [true] })
          expect({ name, modes }).toEqual({ name, modes: [["slow", [true, true]], ["empty-then-full", [true, true]], ["erroring", [true, true]]] })
        }),
      { discard: true },
    ),
  )

  // The law of coverage, for every source in the registry: the tree's project open (the answering copy is in it), not
  // open (the copy is elsewhere and sees only what it can: a location-scoped source sees nothing of the tree), and
  // opened after the pass began (first the copy elsewhere, then the one in the project). A tree the source protects is
  // guarded on every read, and kept: by the marker where the answer covers it, as project-not-open where it does not.
  it.effect("keeps a protected tree for every source whether its project is open, not open, or opened after the pass began", () =>
    Effect.forEach(
      SOURCE_NAMES,
      (name) =>
        Effect.gen(function* () {
          const kept = (host: Host<number>) => Effect.map(read(host, (retention) => retention.guards(tree)), (guards) => keepOf(TREE, BY_ID, guards))
          const open = yield* kept(answering({ [name]: (ask: Ask) => Effect.succeed(seenFrom(name, PROJECT)(ask)) }))
          const closed = yield* kept(answering({ [name]: (ask: Ask) => Effect.succeed(seenFrom(name, HOME)(ask)) }))
          const reads = yield* Ref.make(0)
          const later = answering({ [name]: (ask: Ask) => Effect.map(Ref.getAndUpdate(reads, (n) => n + 1), (n) => Bool.match(n === 0, { onTrue: () => seenFrom(name, HOME)(ask), onFalse: () => seenFrom(name, PROJECT)(ask) })) })
          const opened = [yield* kept(later), yield* kept(later)]
          const reason = Bool.match(SEES[name] === "host", { onTrue: (): Keep => "protected", onFalse: (): Keep => "project-not-open" })
          expect({ name, open, closed, opened }).toEqual({ name, open: Option.some("protected"), closed: Option.some(reason), opened: [Option.some(reason), Option.some("protected")] })
        }),
      { discard: true },
    ),
  )
})
