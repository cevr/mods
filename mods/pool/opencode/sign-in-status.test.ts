// The host's sign-in status in OpenCode: what the pool shows reaches the
// integration's connection status as a change, once, in today's bytes.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { AccountId } from "../provider/domain.ts"
import { SignInStatus } from "../provider/service.ts"
import { type Connection, NEEDS_SIGN_IN } from "./logins.ts"
import * as OpenCodeStatus from "./sign-in-status.ts"

interface Write {
  readonly pool: string
  readonly id: string
  readonly needs: boolean
}

interface Host {
  connections: ReadonlyArray<Connection>
  readable: boolean
  readonly failing: Set<string>
  readonly writes: Array<Write>
}

const login = (id: string): Connection => ({ type: "credential", method: "oauth", id })

const host = (): Host => ({ connections: [login("cred-a"), login("cred-b")], readable: true, failing: new Set(), writes: [] })

/** Each status the host was given, with whether it was exactly `NEEDS_SIGN_IN` (else exactly none). */
const shownWith = (state: Host) =>
  OpenCodeStatus.layer({
    connections: () => Effect.filterOrFail(Effect.succeed(state.connections), () => state.readable, () => "unreadable"),
    status: (pool, connection, status) =>
      Effect.flatMap(Effect.filterOrFail(Effect.succeed(Option.getOrElse(Option.fromUndefinedOr(connection.id), () => "")), (id) => !state.failing.has(id), () => "refused"), (id) =>
        Effect.sync(() => {
          expect(Option.getOrElse(Option.map(Option.fromUndefinedOr(status), (given) => given === NEEDS_SIGN_IN), () => true)).toBe(true)
          state.writes.push({ pool, id, needs: Option.isSome(Option.fromUndefinedOr(status)) })
        })),
  })

const showing = (state: Host, body: (show: SignInStatus["Service"]["show"]) => Effect.Effect<void>) =>
  Effect.flatMap(Effect.service(SignInStatus), (status) => body(status.show)).pipe(Effect.provide(shownWith(state)))

const A = AccountId.make("cred-a")
const B = AccountId.make("cred-b")

describe("the host's sign-in status in OpenCode", () => {
  it.effect("a login that needs a sign-in reads NEEDS_SIGN_IN on its connection, once, and is cleared when it no longer does", () =>
    Effect.gen(function* () {
      const state = host()
      yield* showing(state, (show) =>
        Effect.gen(function* () {
          yield* show("anthropic", [A])
          yield* show("anthropic", [A])
          yield* show("anthropic", [])
          yield* show("anthropic", [])
        }))
      expect(state.writes).toEqual([
        { pool: "anthropic", id: "cred-a", needs: true },
        { pool: "anthropic", id: "cred-a", needs: false },
      ])
      expect(NEEDS_SIGN_IN).toEqual({ status: "needs_auth", message: "This login could not refresh its token: sign in again." })
    }))

  it.effect("a login the integration does not list is skipped, and shown once it is listed", () =>
    Effect.gen(function* () {
      const state = host()
      yield* showing(state, (show) =>
        Effect.gen(function* () {
          yield* show("anthropic", [AccountId.make("cred-gone")])
          state.connections = [...state.connections, login("cred-gone")]
          yield* show("anthropic", [AccountId.make("cred-gone")])
        }))
      expect(state.writes).toEqual([{ pool: "anthropic", id: "cred-gone", needs: true }])
    }))

  it.effect("a write that failed is not counted as shown: the next list writes it again", () =>
    Effect.gen(function* () {
      const state = host()
      state.failing.add("cred-a")
      yield* showing(state, (show) =>
        Effect.gen(function* () {
          yield* show("anthropic", [A, B])
          state.failing.clear()
          yield* show("anthropic", [A, B])
        }))
      expect(state.writes).toEqual([
        { pool: "anthropic", id: "cred-b", needs: true },
        { pool: "anthropic", id: "cred-a", needs: true },
      ])
    }))

  it.effect("an integration whose logins cannot be read changes nothing and fails nothing", () =>
    Effect.gen(function* () {
      const state = host()
      state.readable = false
      yield* showing(state, (show) =>
        Effect.gen(function* () {
          yield* show("anthropic", [A])
          state.readable = true
          yield* show("anthropic", [A])
        }))
      expect(state.writes).toEqual([{ pool: "anthropic", id: "cred-a", needs: true }])
    }))

  it.effect("each integration is shown apart", () =>
    Effect.gen(function* () {
      const state = host()
      yield* showing(state, (show) =>
        Effect.gen(function* () {
          yield* show("anthropic", [A])
          yield* show("openai", [A])
          yield* show("openai", [])
        }))
      expect(state.writes).toEqual([
        { pool: "anthropic", id: "cred-a", needs: true },
        { pool: "openai", id: "cred-a", needs: true },
        { pool: "openai", id: "cred-a", needs: false },
      ])
    }))
})
