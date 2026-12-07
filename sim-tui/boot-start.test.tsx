// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The fixture's start, on a fork whose `createAppFixture` waits for the app's first frame: the TUI reads its
// location and its directory listing (GET /api/fs/list, then GET /api/location) while the fixture is still
// being made, so the sim's route answers from before then. Both reads answer from the sim's own state
// (server.ts DIRECTORY), in either order; a route neither the double nor the fork's fixture answers still
// fails by name, never a blanket 200.
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import * as App from "./app.ts"
import { effectTest } from "./effect-test.ts"
import { DIRECTORY, make as makeServer, type Model } from "./server.ts"
import { hangGuard } from "../tests/hang-guard.ts"

const FILE = "sim-tui/boot-start.test.tsx"
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 100, height: 30 }
const model: Model = () => []
const Listing = Schema.Struct({ location: Schema.Struct({ directory: Schema.String }) })
const Located = Schema.Struct({ directory: Schema.String })

/** The sim's route over a double, as the TUI's client reaches it. */
const route = () => {
  const server = makeServer({ draw: () => 0, now: () => App.EPOCH, model })
  return App.routeOf((url, request) => server.fetch(url, request))
}

const read = (at: (path: string) => Promise<Response>, path: string) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => at(path))
    expect(response.status).toBe(200)
    return yield* Effect.promise(() => response.json())
  })

effectTest(
  "the fixture's start reads the sim's own location and directory, in either order, and an unknown route still fails by name",
  App.boot(BOOT).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const at = (path: string) => route()(`http://127.0.0.1:4097${path}`)
        const [listed, located] = yield* Effect.all(
          [read(at, "/api/fs/list").pipe(Effect.flatMap(Schema.decodeUnknownEffect(Listing))), read(at, "/api/location").pipe(Effect.flatMap(Schema.decodeUnknownEffect(Located)))],
          { concurrency: "unbounded" },
        )
        expect(listed.location.directory).toBe(DIRECTORY)
        expect(located.directory).toBe(DIRECTORY)
        const unknown = yield* Effect.promise(() => at("/api/no-such-route"))
        expect(unknown.status).not.toBe(200)
        expect(yield* Effect.promise(() => unknown.text())).toContain("/api/no-such-route")
      }),
    ),
  ),
  hangGuard("installer"),
)

App.closeTest()
