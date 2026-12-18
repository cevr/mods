// A box the plugin asks for is one instabox makes: its name fits instabox's rule (the fake refuses any other, in
// instabox's words). A box whose record is lost is still known as this home's by its metadata and is removed, while
// another home's box and a box not made here are left. A create refused CREATE_TRIES times ends the start, and its
// calls fail with the refusal's words.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Effect, Layer, Option } from "effect"
import { fakeInstabox } from "./fake.ts"
import { boxNameOf, InstaboxFailure, lineageOf, ROOT_HOST } from "./instabox.ts"
import { memoryRecord } from "./record.ts"
import { inBox } from "./route.ts"
import { Boxes } from "./service.ts"
import { CREATE_LIMIT, CREATE_TRIES, layer, type SupervisorOptions } from "./supervisor.ts"
import type { FakeInstabox } from "./fake.ts"

/** A real session id's shape: ses_ and 26 characters. */
const SESSION = "ses_2f8a7c1e3ffeX9qLmZt0aBcDeF"

const boxesOf = (fake: FakeInstabox, options: SupervisorOptions) =>
  Effect.map(Layer.build(layer(fake, options)), (services) => Context.get(services, Boxes))

describe("a box instabox will make, and one whose record is lost", () => {
  it.live("a boxed session gets a running box named within instabox's rule, its lineage in its metadata", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const boxes = yield* boxesOf(fake, { cap: 2, root: "h1" })
      yield* boxes.request(SESSION, { secrets: [] })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      const listed = yield* fake.list()
      expect(listed.map((info) => info.name)).toEqual([boxNameOf(SESSION, ROOT_HOST, "h1")])
      expect(listed.map(lineageOf)).toEqual([Option.some({ root: "h1", parent: ROOT_HOST, session: SESSION })])
    }).pipe(Effect.scoped),
  )

  it.live("a box whose record is lost is this home's by its metadata and is removed; others' boxes are left", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const mine = yield* boxesOf(fake, { cap: 2, root: "h1", record: memoryRecord() })
      const theirs = yield* boxesOf(fake, { cap: 2, root: "h2", record: memoryRecord() })
      yield* mine.request(SESSION, { secrets: [] })
      yield* mine.reconcile()
      yield* theirs.request(SESSION, { secrets: [] })
      yield* theirs.reconcile()
      // A box no home of this plugin made (another tool's on the same account).
      yield* fake.create({ name: "someone-elses-box", role: "worker" })
      expect(fake.boxes.size).toBe(3)
      // The home restarts with its record lost: a new supervisor, an empty record, the same root.
      const restarted = yield* boxesOf(fake, { cap: 2, root: "h1", record: memoryRecord() })
      yield* restarted.reconcile()
      expect([...fake.boxes.keys()].toSorted()).toEqual([boxNameOf(SESSION, ROOT_HOST, "h2"), "someone-elses-box"].toSorted())
    }).pipe(Effect.scoped),
  )

  it.live("a second supervisor over the same record (another location's plugin) never removes a box the record names", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const record = memoryRecord()
      const first = yield* boxesOf(fake, { cap: 2, root: "h1", record })
      // The second is made first, as a service's resident location loads before a project's: its memory holds no box.
      const second = yield* boxesOf(fake, { cap: 2, root: "h1", record })
      yield* first.request(SESSION, { secrets: [] })
      yield* first.reconcile()
      const name = boxNameOf(SESSION, ROOT_HOST, "h1")
      expect([...fake.boxes.keys()]).toEqual([name])
      yield* second.reconcile()
      yield* first.reconcile()
      expect([...fake.boxes.keys()]).toEqual([name])
      expect(fake.calls.filter((call) => call.op === "create").length).toBe(1)
      expect(fake.calls.filter((call) => call.op === "remove")).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.live("a child whose boxes keep going away gets at most CREATE_LIMIT of them, then its start ends in words", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const boxes = yield* boxesOf(fake, { cap: 2, root: "h1" })
      yield* boxes.request(SESSION, { secrets: [] })
      for (let round = 0; round < 3 * CREATE_LIMIT; round++) {
        yield* Effect.ignore(boxes.reconcile())
        for (const name of [...fake.boxes.keys()]) yield* Effect.ignore(fake.remove(name))
      }
      expect(fake.calls.filter((call) => call.op === "create").length).toBe(CREATE_LIMIT)
      const answer = yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })
      expect(answer).toMatchObject({ kind: "failed", reason: "create-failed" })
      expect(answer).toHaveProperty("detail", expect.stringContaining(`${CREATE_LIMIT} boxes were made for this child`))
    }).pipe(Effect.scoped),
  )

  it.live("a child the host runs before its start is admitted waits for its box, and its call runs in it", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const boxes = yield* boxesOf(fake, { cap: 2 })
      yield* boxes.request(SESSION, { secrets: [] }, { held: true })
      // The host started the child and it calls a tool before the subagent tool answered (before admit).
      expect(yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })).toEqual({ kind: "waited", reason: "box-not-ready" })
      const run = inBox(boxes, SESSION, { tries: 3, pause: Effect.andThen(Effect.ignore(boxes.admit(SESSION)), Effect.ignore(boxes.reconcile())) })
      const ran = yield* run({ tool: "shell", argv: ["echo", "in-box"] })
      expect(ran.exitCode).toBe(0)
      expect(fake.calls.filter((call) => call.op === "exec").length).toBe(1)
      // A session no start asked a box for still fails at once.
      expect(yield* boxes.tool("ses_unknown", { tool: "shell", argv: ["true"] })).toEqual({ kind: "failed", reason: "box-not-ready" })
    }).pipe(Effect.scoped),
  )

  it.live("a provider that cannot list fails a waiting call with its words instead of keeping it waiting", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const signedOut = { ...fake, list: () => Effect.fail(new InstaboxFailure({ kind: "unknown", message: "instabox ls: exit 3 not logged in" })) }
      const boxes = Context.get(yield* Layer.build(layer(signedOut, { cap: 2 })), Boxes)
      yield* boxes.request(SESSION, { secrets: [] })
      yield* Effect.ignore(boxes.reconcile())
      expect(yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })).toEqual({ kind: "failed", reason: "box-not-ready", detail: "unknown: instabox ls: exit 3 not logged in" })
    }).pipe(Effect.scoped),
  )

  it.live("a refused create fails the session's calls with instabox's words, and the start ends after CREATE_TRIES refusals", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const refusing = { ...fake, create: () => Effect.fail(new InstaboxFailure({ kind: "create-failed", message: "exit 1 the plan has no room" })) }
      const boxes = Context.get(yield* Layer.build(layer(refusing, { cap: 2 })), Boxes)
      yield* boxes.request(SESSION, { secrets: [] })
      yield* boxes.reconcile()
      const answer = yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })
      expect(answer).toEqual({ kind: "failed", reason: "create-failed", detail: "create-failed: exit 1 the plan has no room" })
      for (let pass = 1; pass < CREATE_TRIES + 2; pass++) yield* boxes.reconcile()
      const state = yield* boxes.state(SESSION)
      expect([state.recorded, Option.isNone(state.box)]).toEqual([false, true])
      expect((yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })).kind).toBe("failed")
    }).pipe(Effect.scoped),
  )
})
