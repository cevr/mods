// The real okra binary keeps the Okra laws with no network and away from the
// owner's cache: HOME is a scratch folder (okra's cache is $HOME/.cache/repo,
// okra ergo/cmd/okra/main.ergo:34-35), and Git rewrites https://github.com/ to
// local fixture repositories, as okra's own test world does
// (parity/repo-world.ts: GIT_CONFIG_GLOBAL, url.<base>.insteadOf).
import { describe, expect, test } from "bun:test"
import { spawnSync } from "bun"
import { Effect } from "effect"
import { okraLaws } from "../laws.ts"
import { Okra } from "../service.ts"
import { layer } from "./okra.ts"

/** okra's fetch prunes entries unused for this many days (okra ergo/cli/repo.ergo:25, autoPruneDays). */
const OKRA_PRUNE_DAYS = 30

const OKRA = Bun.which("okra") ?? `${Bun.env.HOME}/.bun/bin/okra`

const sh = (cwd: string, ...argv: ReadonlyArray<string>) => {
  const ran = spawnSync([...argv], { cwd, env: { ...Bun.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })
  if (ran.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${ran.stderr.toString()}`)
  return ran.stdout.toString().trim()
}

/** A scratch folder for the case, removed with it. */
const scratch = Effect.acquireRelease(
  Effect.sync(() => sh("/", "mktemp", "-d", "-t", "repo-okra.XXXXXX")),
  (dir) => Effect.sync(() => void spawnSync(["rm", "-rf", dir])),
)

/** A fixture repository at `<remotes>/<spec>.git` with one commit. */
const fixture = (remotes: string, spec: string) => {
  const dir = `${remotes}/${spec}.git`
  sh("/", "mkdir", "-p", dir)
  sh(dir, "git", "init", "-q", "-b", "main")
  sh(dir, "sh", "-c", `echo ${spec} > README`)
  sh(dir, "git", "add", "README")
  sh(dir, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init")
}

okraLaws(
  "the okra binary",
  Effect.map(scratch, (dir) => {
    const home = `${dir}/home`
    const remotes = `${dir}/remotes`
    const cache = `${home}/.cache/repo`
    const specs = ["fix/one", "fix/two"] as const
    for (const spec of specs) fixture(remotes, spec)
    sh("/", "mkdir", "-p", cache)
    const env = {
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    }
    return {
      layer: layer({ binary: OKRA, env }),
      specs,
      pruneDays: OKRA_PRUNE_DAYS,
      exists: (path: string) => spawnSync(["test", "-d", path]).exitCode === 0,
      // An entry in okra's metadata.json (okra ergo/repo/catalog.ergo:121-129) and its directory, as a fetch leaves them.
      seed: (spec: string, at: number) =>
        Effect.promise(async () => {
          const path = `${cache}/${spec}`
          sh("/", "mkdir", "-p", path)
          const file = Bun.file(`${cache}/metadata.json`)
          const index = (await file.exists()) ? await file.json() : { version: 1, repos: [] }
          const stamp = new Date(at).toISOString()
          index.repos.push({ spec: { registry: "github", name: spec }, fetchedAt: stamp, lastAccessedAt: stamp, sizeBytes: 1, path })
          await Bun.write(file, JSON.stringify(index))
        }),
    }
  }),
)

describe("the okra binary's Okra", () => {
  // Mutant: a missing binary read as an okra failure ([OKRA] …), with no fix named.
  test("a missing okra fails as OkraMissing, naming the install command", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const okra = yield* Okra
        const failure = yield* Effect.flip(okra.path("fix/one"))
        expect(failure._tag).toBe("OkraMissing")
        expect(failure.message).toStartWith("okra is not installed (/nonexistent/okra-probe: ")
        expect(failure.message).toEndWith("Install it with `bun add -g @cvr/okra`.")
      }).pipe(Effect.provide(layer({ binary: "/nonexistent/okra-probe" }))),
    ))
})
