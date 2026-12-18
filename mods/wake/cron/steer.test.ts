// The owner's outside steer over a stand-in world: a service file, the child's
// session, and a location whose wakes answer rpc.unavailable until its plugins load.
import { describe, expect } from "bun:test"
import { Effect, Exit, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Answer, Reach } from "./fire.ts"
import { lineOf, Steer, steer } from "./steer.ts"

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const env = { HOME: "/home/me", XDG_STATE_HOME: "/state" }
const FILE = "/state/opencode/service.json"
const SERVICE = '{"url":"http://127.0.0.1:4096/","pid":1,"password":"pw"}'
const timing = { callMs: 50, pollMs: 1 }
const UNAVAILABLE: Answer = { status: 400, body: { type: "rpc.unavailable", message: "RPC is unavailable: dotfiles-opencode.wake" } }

interface World {
  /** How many wakes calls answer rpc.unavailable before the location's plugins load. */
  cold: number
  readonly sessions: Record<string, string>
  readonly answer: unknown
  readonly calls: Array<{ readonly url: string; readonly method: string; readonly body: string }>
}

const world = (overrides: Partial<World> = {}): World => ({
  cold: 3,
  sessions: { ses_child: "/work/app" },
  answer: { outcome: "steered", id: "w00latch", parent: "ses_parent" },
  calls: [],
  ...overrides,
})

const reachOf = (state: World): Reach => ({
  host: Effect.succeed({ platform: "darwin", uid: Option.none(), present: [] }),
  readText: (file) => Effect.sync(() => Option.getOrUndefined(Option.liftPredicate(SERVICE, () => file === FILE))),
  request: (url, init) =>
    Effect.sync((): Answer => {
      state.calls.push({ url, method: init.method, body: init.body ?? "" })
      const path = new URL(url).pathname
      if (path === "/api/info") return { status: 200, body: { version: "x" } }
      if (path.startsWith("/api/session/"))
        return Option.match(Option.fromUndefinedOr(state.sessions[decodeURIComponent(path.slice("/api/session/".length))]), {
          onNone: () => ({ status: 404, body: { message: "Session not found" } }),
          onSome: (directory) => ({ status: 200, body: { data: { id: "ses_child", location: { directory } } } }),
        })
      if (state.cold > 0) {
        state.cold -= 1
        return UNAVAILABLE
      }
      return { status: 200, body: { output: state.answer } }
    }),
  exec: () => Effect.succeed({ exitCode: 1, output: "" }),
})

const wakeCalls = (state: World) => state.calls.filter((call) => call.url.includes("/api/rpc/"))

describe("the owner's outside steer", () => {
  it.live("a withdrawal reaches the child's own location and is asked again until its wakes load", () =>
    Effect.gen(function* () {
      const state = world()
      const ask = Steer.cases.Withdraw.make({ child: "ses_child" })
      const steered = yield* steer(ask, env, reachOf(state), timing)
      expect(steered).toEqual({ outcome: "steered", id: "w00latch", parent: "ses_parent" })
      const calls = wakeCalls(state)
      expect(calls).toHaveLength(4)
      for (const call of calls) {
        const url = new URL(call.url)
        expect([call.method, url.pathname, url.searchParams.get("location[directory]")]).toEqual(["POST", "/api/rpc/dotfiles-opencode.wake/withdraw", "/work/app"])
        expect(parseJson(call.body)).toEqual({ input: { child: "ses_child" } })
      }
      expect(lineOf(ask, steered)).toBe("withdrawn: ses_child's start (latch w00latch, parent ses_parent) never runs")
    }),
  )

  it.live("a re-model names the model, on the same location", () =>
    Effect.gen(function* () {
      const state = world({ cold: 0 })
      const ask = Steer.cases.Remodel.make({ child: "ses_child", model: "anthropic/claude-opus-4-5" })
      const steered = yield* steer(ask, env, reachOf(state), timing)
      const [call] = wakeCalls(state)
      expect(new URL(call?.url ?? "http://x").pathname).toBe("/api/rpc/dotfiles-opencode.wake/remodel")
      expect(parseJson(call?.body ?? "{}")).toEqual({ input: { child: "ses_child", model: "anthropic/claude-opus-4-5" } })
      expect(lineOf(ask, steered)).toBe("moved: ses_child's start (latch w00latch, parent ses_parent) is decided now on anthropic/claude-opus-4-5")
    }),
  )

  it.live("a refusal is the wakes' answer, read as not steered", () =>
    Effect.gen(function* () {
      const state = world({ cold: 0, answer: { outcome: "refused", reason: "ses_child has no latched start" } })
      const ask = Steer.cases.Withdraw.make({ child: "ses_child" })
      expect(lineOf(ask, yield* steer(ask, env, reachOf(state), timing))).toBe("not steered: ses_child has no latched start")
    }),
  )

  it.live("wakes that never load, an unknown child and no service each fail, saying how far it got", () =>
    Effect.gen(function* () {
      const ask = Steer.cases.Withdraw.make({ child: "ses_child" })
      const cold = yield* Effect.exit(steer(ask, env, reachOf(world({ cold: 1_000 })), timing))
      expect(Exit.isFailure(cold) && String(cold.cause)).toContain("did not answer withdraw for ses_child")
      const unknown = yield* Effect.exit(steer(ask, env, reachOf(world({ sessions: {} })), timing))
      expect(Exit.isFailure(unknown) && String(unknown.cause)).toContain("has no session ses_child")
      const none = yield* Effect.exit(steer(ask, { HOME: "/elsewhere" }, reachOf(world()), timing))
      expect(Exit.isFailure(none) && String(none.cause)).toContain("no OpenCode service answered")
    }),
  )
})
