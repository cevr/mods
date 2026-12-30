// The scratch server's project as the owner's checkouts are: an origin (a bare clone of it in the scratch home) that
// the scratch ledger knows as project `project`, so the ledger records its steps. Made once per server, by whichever
// scenario comes first; every scenario that needs it asks for it here, so each finds the same project and origin.
import { Effect, FileSystem, Option } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { inLedgerProject, LEDGER_BINARY, ledgerProject, ledgerStoreIn } from "../../tests/ledger.ts"
import { ScenarioFailed } from "../runner/scenario.ts"
import { exec, type Server } from "../runner/server.ts"

/** The ledger project the scratch server's project is registered as. */
export const REPO = "project"

/** The environment a scenario's git runs in: the scratch home, no system config, a fixed author. */
export const gitEnv = (home: string) => ({
  PATH: "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "scenario",
  GIT_AUTHOR_EMAIL: "scenario@local",
  GIT_COMMITTER_NAME: "scenario",
  GIT_COMMITTER_EMAIL: "scenario@local",
})

/** What making the origin asks of the server: its places, and a restart that runs a step while it is stopped. */
export type OriginServer = Pick<Server, "home" | "project" | "ledgerDir" | "knobs" | "restart">

/**
 * The project's origin, `<home>/project.git`, made the first time: a bare clone of the project, registered as `REPO` on
 * the scratch store, the project tracking its main, the project a work base whose checks are the scratch's `true`, and the server started again
 * so its plugins open the project on its origin.
 *
 * The origin is added and the project registered while the server is stopped: a running server's orchestrate plugin
 * resolves the checkout once it has an origin, and its binary call and `project-set` would both open the scratch store,
 * which no one has made yet; two first opens of one store race, and the loser fails at once with "open busy" (SQLITE_BUSY;
 * an existing store is waited on instead). Stopped, the server opens nothing, so `project-set` makes the store alone.
 */
export const projectOrigin = (server: OriginServer): Effect.Effect<string, ScenarioFailed, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const env = gitEnv(server.home)
    const git = (cwd: string, args: ReadonlyArray<string>) => Effect.map(exec("git", "git", args, { cwd, env }), (out) => out.trim())
    const origin = `${server.home}/project.git`
    const remotes = yield* git(server.project, ["remote"])
    if (remotes.split("\n").includes("origin")) return origin
    yield* fs.writeFileString(`${server.project}/.git/info/exclude`, "tmp/\n.work/\n", { flag: "a" }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "exclude", reason: String(cause) })))
    yield* git(server.home, ["clone", "-q", "--bare", server.project, origin])
    const register = Effect.gen(function* () {
      yield* git(server.project, ["remote", "add", "origin", origin])
      const unregistered = ledgerProject(ledgerStoreIn(server.ledgerDir), REPO, LEDGER_BINARY, origin)
      if (Option.isSome(unregistered)) return yield* new ScenarioFailed({ step: "project", reason: unregistered.value })
      yield* git(server.project, ["fetch", "-q", "origin"])
      yield* git(server.project, ["remote", "set-head", "origin", "main"])
      yield* git(server.project, ["branch", "-q", "-u", "origin/main", "main"])
      // A land's check is the scratch's `true`, a gate that answers by its exit; the project is a work base, as the owner makes one.
      yield* git(server.project, ["config", "rift.gate", "true"])
      const bin = `${server.home}/../bin`
      yield* exec("work init", `${bin}/work`, ["init"], { cwd: server.project, env: { ...env, PATH: `${bin}:/usr/bin:/bin` } })
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    // The orchestrate plugin keys the project's commitment record by its origin when it opens the location: a start
    // after the origin is added opens it on the origin's record, as an owner's checkout (which has had its origin all
    // along) is opened. A plugin opened before would write to the checkout's local record, which the next start no
    // longer reads.
    yield* server.restart(yield* server.knobs, register)
    return origin
  })

/** The server started again with a merge queue that closes a batch 1 s after its first unit, so a land waits no window. */
export const queueAtOnce = (server: OriginServer): Effect.Effect<void, ScenarioFailed> =>
  Effect.flatMap(server.knobs, (knobs) => server.restart({ ...knobs, queue: { count: 8, windowMs: 1_000 } }))

/** Another checkout, `directory` (made a git checkout when it is none), in ledger project `key` on the server's scratch store. */
export const otherProject = (server: Server, directory: string, key: string): Effect.Effect<void> => inLedgerProject(server.ledgerDir, directory, key)
