// A host with no agy login: Antigravity is not tracked there, as a paced pool with no
// login on the host is (cmd/pool/server.ts "not tracked: no pool login", the status's
// `untrackedRoutes`): a Gemini start runs unpaced, as before the width, and the status
// says it is not tracked and how to add a login. A host with logins is width-gated.
import { expect } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { it } from "effect-bun-test"
import { Effect, FileSystem, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { geminiStartProvider } from "./gate.ts"
import { liveSource } from "./live.ts"
import { LoginRead, type LoginsView, UNTRACKED_ROW } from "./logins.ts"

const viewOf = (labels: ReadonlyArray<string>): LoginsView => ({
  labels: Effect.succeed(labels),
  seen: Effect.succeed([]),
  spends: () => Effect.succeed([]),
  start: Effect.succeed({}),
})

const sourceOver = (view: LoginsView, running: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-untracked-" })
    const busy = Array.from({ length: running }, () => geminiStartProvider("worker"))
    return yield* liveSource({
      profile: `${root}/profile`,
      stateFile: `${root}/state.json`,
      auth: "personal",
      logins: view,
      fleet: { host: "law-host", read: Effect.succeed({ host: "law-host", peers: {}, peerNames: [], ownBusy: busy, peerBusy: [] }) },
    })
  })

const host = Layer.merge(BunServices.layer, FetchHttpClient.layer)

it.scoped.layer(host)("no agy login on the host: a Gemini start runs unpaced however many run, and the status says not tracked and how to track it", () =>
  Effect.gen(function* () {
    const source = yield* sourceOver(viewOf([]), 30)
    expect((yield* source.gate({ model: "gemini-4-neon" }))._tag).toBe("Admitted")
    expect(yield* source.lines).toContain(UNTRACKED_ROW)
    expect(yield* source.untracked!).toBe(true)
    expect(UNTRACKED_ROW).toBe("antigravity · not tracked: no agy login is on this host, so Gemini starts on it run unpaced. To track it, add one: bun cmd/pool/signin.ts agy:<label>")
  }))

it.scoped.layer(host)("a host with a login is gated on its width: never read, it admits none", () =>
  Effect.gen(function* () {
    const source = yield* sourceOver(viewOf(["main"]), 0)
    expect((yield* source.gate({ model: "gemini-4-neon" }))._tag).toBe("Held")
    expect(yield* source.lines).not.toContain(UNTRACKED_ROW)
    expect(yield* source.untracked!).toBe(false)
    expect(LoginRead.cases.SignedOut.make({})._tag).toBe("SignedOut")
  }))
