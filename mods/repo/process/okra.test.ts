// The real okra binary keeps the Okra laws with no network and away from the
// owner's cache: HOME is a scratch folder (okra's cache is $HOME/.cache/repo,
// okra ergo/cmd/okra/main.ergo:34-35), and Git rewrites https://github.com/ to
// local fixture repositories, as okra's own test world does
// (parity/repo-world.ts: GIT_CONFIG_GLOBAL, url.<base>.insteadOf).
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Config, Context, DateTime, Effect, FileSystem, Layer } from "effect"
import { expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { okraLaws } from "../laws.ts"
import { run } from "../model.ts"
import { Okra } from "../service.ts"
import { gitInit, withProcessEnv } from "../../../tests/git-repo.ts"
import { layer } from "./okra.ts"

/** okra's fetch prunes entries unused for this many days (okra ergo/cli/repo.ergo:25, autoPruneDays). */
const OKRA_PRUNE_DAYS = 30

const FIXTURE_GIT = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" }

/** Runs `git args` in `cwd`; a failure ends the case. */
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const code = yield* spawner.exitCode(ChildProcess.make("git", [...args], { cwd, env: FIXTURE_GIT, extendEnv: true, stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "5 seconds" }))
    if (Number(code) !== 0) return yield* Effect.die(`git ${args.join(" ")} failed in ${cwd}`)
  })

/** A fixture repository at `<remotes>/<spec>.git` with one commit. */
const fixture = (remotes: string, spec: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = `${remotes}/${spec}.git`
    yield* fs.makeDirectory(dir, { recursive: true })
    yield* Effect.sync(() => gitInit(dir, ["-q", "-b", "main"], withProcessEnv(FIXTURE_GIT)))
    yield* fs.writeFileString(`${dir}/README`, `${spec}\n`)
    yield* git(dir, "add", "README")
    yield* git(dir, "commit", "-qm", "init")
  })

/** An entry of okra's metadata.json (okra ergo/repo/catalog.ergo:121-129), as a fetch writes it. */
const entryJson = (spec: string, stamp: string, path: string) =>
  `{"spec":{"registry":"github","name":"${spec}"},"fetchedAt":"${stamp}","lastAccessedAt":"${stamp}","sizeBytes":1,"path":"${path}"}`

/** okra's environment for a scratch cache: HOME in `dir`, GitHub's remotes rewritten to the fixtures in `remotes`. */
const okraEnv = (dir: string, remotes: string) => ({
  HOME: `${dir}/home`,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/",
})

const bench = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const services = yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>()
  const home = yield* Config.String("HOME")
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "repo-okra-" })
  const remotes = `${dir}/remotes`
  const cache = `${dir}/home/.cache/repo`
  const specs = ["fix/one", "fix/two"] as const
  yield* Effect.forEach(specs, (spec) => fixture(remotes, spec))
  yield* fs.makeDirectory(cache, { recursive: true })
  const env = okraEnv(dir, remotes)
  const seeded: Array<string> = []
  return {
    layer: layer({ binaries: ["okra", `${home}/.bun/bin/okra`], env }).pipe(Layer.provide(Layer.succeedContext(services))),
    specs,
    pruneDays: OKRA_PRUNE_DAYS,
    exists: (path: string) => fs.exists(path).pipe(Effect.orDie),
    seed: (spec: string, at: number) =>
      Effect.gen(function* () {
        const path = `${cache}/${spec}`
        yield* fs.makeDirectory(path, { recursive: true })
        seeded.push(entryJson(spec, DateTime.formatIso(DateTime.makeUnsafe(at)), path))
        yield* fs.writeFileString(`${cache}/metadata.json`, `{"version":1,"repos":[${seeded.join(",")}]}`)
      }).pipe(Effect.orDie),
  }
}).pipe(Effect.provide(BunServices.layer), Effect.orDie)

okraLaws("the okra binary", bench)

describe("the okra binary's Okra", () => {
  // Mutant: a missing binary read as an okra failure ([OKRA] …), with no fix named.
  it.effect("a missing okra fails as OkraMissing, naming the install command", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip((yield* Okra).path("fix/one"))
      expect(failure._tag).toBe("OkraMissing")
      expect(failure.message).toStartWith("okra is not installed (/nonexistent/okra-probe: ")
      expect(failure.message).toEndWith("Install it with `bun add -g @cvr/okra`.")
    }).pipe(Effect.provide(layer({ binaries: ["/nonexistent/okra-probe"] }).pipe(Layer.provide(BunServices.layer)))),
  )
})

describe("the repo tool over the okra binary", () => {
  // Mutant: a spec passed to okra as given. okra joins a GitHub spec's name to its cache, so "../victim/x" clones to
  // $HOME/.cache/victim/x, outside the cache, and a remove or a forced fetch of it then deletes that directory.
  it.scopedLive("a spec that climbs out of the cache is refused before okra runs, and nothing outside the cache changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const services = yield* Effect.context<FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>()
      const home = yield* Config.String("HOME")
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "repo-escape-" })
      const remotes = `${dir}/remotes`
      yield* fixture(remotes, "../victim/x")
      yield* fs.makeDirectory(`${dir}/home/.cache/repo`, { recursive: true })
      const okra = Context.get(yield* Layer.build(layer({ binaries: ["okra", `${home}/.bun/bin/okra`], env: okraEnv(dir, remotes) }).pipe(Layer.provide(Layer.succeedContext(services)))), Okra)
      for (const spec of ["../victim/x", "fix/../../victim/x", "npm:../../victim", "crates:pkg@../../victim", "-h"])
        for (const action of ["fetch", "path", "remove"] as const) {
          const failure = yield* Effect.flip(run({ action, spec, force: true }).pipe(Effect.provideService(Okra, okra)))
          expect(failure._tag).toBe("SpecRefused")
        }
      expect(yield* fs.exists(`${dir}/home/.cache/victim`)).toBe(false)
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
