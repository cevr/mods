// The host's sign-in status in OpenCode: what the pool shows reaches the
// integration's connection status as a change, once, in today's bytes.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AccountId } from "../provider/domain.ts"
import { SignInStatus } from "../provider/service.ts"
import { type Connection, NEEDS_SIGN_IN } from "./logins.ts"
import * as OpenCodeStatus from "./sign-in-status.ts"

interface Host {
  connections: ReadonlyArray<Connection>
  readable: boolean
  failing: Set<string>
  readonly writes: Array<{ readonly pool: string; readonly id: string | undefined; readonly status: typeof NEEDS_SIGN_IN | undefined }>
}

const login = (id: string): Connection => ({ type: "credential", method: "oauth", id })

const host = (): Host => ({ connections: [login("cred-a"), login("cred-b")], readable: true, failing: new Set(), writes: [] })

const run = (state: Host, body: (show: SignInStatus["Service"]["show"]) => Effect.Effect<void>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(SignInStatus), (status) => body(status.show)).pipe(
      Effect.provide(OpenCodeStatus.layer({
        connections: () => (state.readable ? Effect.succeed(state.connections) : Effect.fail("unreadable")),
        status: (pool, connection, status) =>
          state.failing.has(connection.id ?? "") ? Effect.fail("refused") : Effect.sync(() => void state.writes.push({ pool, id: connection.id, status })),
      })),
    ),
  )

const A = AccountId.make("cred-a")
const B = AccountId.make("cred-b")

describe("the host's sign-in status in OpenCode", () => {
  test("a login that needs a sign-in reads NEEDS_SIGN_IN on its connection, once, and is cleared when it no longer does", async () => {
    const state = host()
    await run(state, (show) =>
      Effect.gen(function* () {
        yield* show("anthropic", [A])
        yield* show("anthropic", [A])
        yield* show("anthropic", [])
        yield* show("anthropic", [])
      }))
    expect(state.writes).toEqual([
      { pool: "anthropic", id: "cred-a", status: NEEDS_SIGN_IN },
      { pool: "anthropic", id: "cred-a", status: undefined },
    ])
    expect(NEEDS_SIGN_IN).toEqual({ status: "needs_auth", message: "This login could not refresh its token: sign in again." })
  })

  test("a login the integration does not list is skipped, and shown once it is listed", async () => {
    const state = host()
    await run(state, (show) =>
      Effect.gen(function* () {
        yield* show("anthropic", [AccountId.make("cred-gone")])
        state.connections = [...state.connections, login("cred-gone")]
        yield* show("anthropic", [AccountId.make("cred-gone")])
      }))
    expect(state.writes).toEqual([{ pool: "anthropic", id: "cred-gone", status: NEEDS_SIGN_IN }])
  })

  test("a write that failed is not counted as shown: the next list writes it again", async () => {
    const state = host()
    state.failing.add("cred-a")
    await run(state, (show) =>
      Effect.gen(function* () {
        yield* show("anthropic", [A, B])
        state.failing.clear()
        yield* show("anthropic", [A, B])
      }))
    expect(state.writes).toEqual([
      { pool: "anthropic", id: "cred-b", status: NEEDS_SIGN_IN },
      { pool: "anthropic", id: "cred-a", status: NEEDS_SIGN_IN },
    ])
  })

  test("an integration whose logins cannot be read changes nothing and fails nothing", async () => {
    const state = host()
    state.readable = false
    await run(state, (show) =>
      Effect.gen(function* () {
        yield* show("anthropic", [A])
        state.readable = true
        yield* show("anthropic", [A])
      }))
    expect(state.writes).toEqual([{ pool: "anthropic", id: "cred-a", status: NEEDS_SIGN_IN }])
  })

  test("each integration is shown apart", async () => {
    const state = host()
    await run(state, (show) =>
      Effect.gen(function* () {
        yield* show("anthropic", [A])
        yield* show("openai", [A])
        yield* show("openai", [])
      }))
    expect(state.writes.map((write) => [write.pool, write.id, write.status === undefined])).toEqual([
      ["anthropic", "cred-a", false],
      ["openai", "cred-a", false],
      ["openai", "cred-a", true],
    ])
  })
})
