// The launcher on real files and processes, with tests/leaf-review/fake-leaf.sh as Leaf: it
// opens a staged review once, by argv, with no pane variable and the series' own data root;
// it records how Leaf ended and never writes a result itself; an expired, answered, already
// opened, malformed or foreign review does not open.
import { expect } from "bun:test"
import { ConfigProvider, Console, Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { layerAt, layout } from "@dotfiles/opencode-leaf/filestore/spool"
import { Generation, ReviewId } from "@dotfiles/opencode-leaf/review"
import { Spool } from "@dotfiles/opencode-leaf/service"
import { hostServices } from "../../sim/host-services.ts"
import * as Seed from "../../sim/seed.ts"
import { main } from "./open.ts"

const FAKE_URL = new URL("../../tests/leaf-review/fake-leaf.sh", import.meta.url)
const ID = ReviewId.make("lr_0123456789abcdef01230123456789abcdef0123")
const GEN = Generation.make("g0123456789abcdef0123456789abcdef00000000")
const EARLIER = Generation.make("gfedcba9876543210fedcba987654321000000000")
/** SHA-256 of the staged plan, `# Plan\n`. */
const DIGEST = "c3964bb3b70a957ec9b233c7dd3653f6ba17701ab00facf88ae1393dc6155577"
const FAR = 4_000_000_000_000

/** A spool in a scratch state dir, one review staged on it whose Leaf does `mode`. */
const fixture = (mode: string, expiresAt = FAR) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(FAKE_URL)
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-open-" })
    const rootDir = `${dir}/state/opencode/leaf-review`
    const binary = `${dir}/leaf`
    yield* fs.writeFileString(binary, `#!/bin/sh\nFAKE_LEAF=${mode} FAKE_LEAF_ARGV=${dir}/argv FAKE_LEAF_ENV=${dir}/env exec ${fake} "$@"\n`)
    yield* fs.chmod(binary, 0o700)
    const spool = Context.get(yield* Layer.build(layerAt(rootDir)), Spool)
    yield* spool.stage({ id: ID, series: ID, kind: "plan", bytes: new TextEncoder().encode("# Plan\n"), title: "notes.md", binary, expiresAt, generation: GEN, digest: DIGEST })
    const env = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({ HOME: dir, PATH: "/usr/bin:/bin", XDG_STATE_HOME: `${dir}/state`, REX_SESSION: "s1", TMUX: "/tmp/t,1,0", TMUX_PANE: "%1", LEAF_AGENT_PANE: "p", OTHER_HOST: "o", OTHER_HOST_PANE_ID: "p1" }),
    )
    const run = (args: ReadonlyArray<string>) => main(args).pipe(Effect.provide(env))
    // Leaf is handed the root's canonical paths (the temp dir may sit under a link, as macOS's /var does).
    return { dir, files: layout(path, path.join(yield* fs.realPath(dir), "state", "opencode", "leaf-review"), ID, ID, GEN), run, spool }
  })

const inFixture = <A, E>(mode: string, body: (it: Effect.Success<ReturnType<typeof fixture>>) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>, expiresAt = FAR) =>
  Effect.scoped(Effect.flatMap(fixture(mode, expiresAt), body)).pipe(Effect.provide(hostServices))

Seed.simulationTest(
  "a staged review opens once: Leaf's argv, no pane variable, its own data root, its end recorded",
  inFixture("approve", ({ dir, files, run, spool }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      expect(yield* run([ID, GEN])).toBe(0)
      expect((yield* fs.readFileString(`${dir}/argv`)).split("\n")).toEqual(["plan", "--result", files.outcome, "--title", "notes.md", files.plan, ""])
      expect((yield* fs.readFileString(`${dir}/env`)).split("\n")).toEqual([
        "REX_SESSION=",
        "REX_BLOCK=",
        "TMUX=",
        "TMUX_PANE=",
        "OTHER_HOST=",
        "OTHER_HOST_PANE_ID=",
        "LEAF_AGENT_PANE=",
        `XDG_DATA_HOME=${files.data}`,
        "",
      ])
      expect(yield* fs.readFileString(files.outcome)).toContain('"verdict":"approve"')
      expect(yield* spool.ended(ID, GEN)).toEqual(expect.objectContaining({ value: expect.objectContaining({ code: 0 }) }))
      // An old or copied command: the review already has its result, and was claimed.
      expect(yield* run([ID, GEN])).toBe(3)
    }),
  ),
)

Seed.simulationTest(
  "Leaf ending with no result leaves no result; the claim stops a second open",
  inFixture("fail", ({ files, run, spool }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      expect(yield* run([ID, GEN])).toBe(1)
      expect(yield* fs.exists(files.outcome)).toBe(false)
      expect(yield* spool.ended(ID, GEN)).toEqual(expect.objectContaining({ value: expect.objectContaining({ code: 1 }) }))
      expect(yield* run([ID, GEN])).toBe(3)
    }),
  ),
)

Seed.simulationTest(
  "an expired review does not open and is not claimed",
  inFixture(
    "approve",
    ({ dir, files, run }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        expect(yield* run([ID, GEN])).toBe(3)
        expect(yield* fs.exists(files.claim)).toBe(false)
        expect(yield* fs.exists(`${dir}/argv`)).toBe(false)
      }),
    1,
  ),
)

Seed.simulationTest(
  "a bad id, no id, an unknown review or a descriptor naming another review does not open",
  inFixture("approve", ({ dir, files, run }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      for (const args of [[], [ID], ["../../etc", GEN], [ID, "--wait"], [ID, "../g0123456789abcdef0123456789abcdef00000000"], ["--print", GEN], ["lr_ZZ", GEN], [ID, GEN, "--wait"]]) expect(yield* run(args)).toBe(2)
      expect(yield* run(["lr_ffffffffffffffffffffffffffffffffffffffff", GEN])).toBe(3)
      const launch = yield* fs.readFileString(files.launch)
      yield* fs.writeFileString(files.launch, launch.replace(`"id":"${ID}"`, '"id":"lr_ffffffffffffffffffffffffffffffffffffffff"'))
      expect(yield* run([ID, GEN])).toBe(2)
      yield* fs.writeFileString(files.launch, "{")
      expect(yield* run([ID, GEN])).toBe(2)
      expect(yield* fs.exists(`${dir}/argv`)).toBe(false)
    }),
  ),
)

// The orphan sweep's grace rests on this: only the plugin makes a review's or a series' folder, after its record. A
// launcher run for a review whose folders are not there (never staged on this host, or pruned) makes none.
Seed.simulationTest(
  "the launcher never makes a spool folder: a command for an unknown or a discarded review leaves the spool's folders as they were",
  inFixture("approve", ({ dir, run, spool }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const listed = () => spool.folders.pipe(Effect.map((all) => all.map((each) => `${each.kind} ${each.id}`).toSorted()))
      expect(yield* listed()).toEqual([`review ${ID}`, `series ${ID}`])
      expect(yield* run(["lr_ffffffffffffffffffffffffffffffffffffffff", GEN])).toBe(3)
      expect(yield* listed()).toEqual([`review ${ID}`, `series ${ID}`])
      yield* spool.discard(ID, Option.some(ID))
      expect(yield* run([ID, GEN])).toBe(3)
      expect(yield* listed()).toEqual([])
      expect(yield* fs.exists(`${dir}/argv`)).toBe(false)
    }),
  ),
)

Seed.simulationTest(
  "a command for another staging of the review, or staged bytes that changed since the request, does not open: Leaf never runs",
  inFixture("approve", ({ dir, files, run }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // An old receipt's command, once the review was staged again: its generation is not the descriptor's.
      expect(yield* run([ID, EARLIER])).toBe(3)
      // The staged plan changed under the review (its digest no longer matches the descriptor's).
      yield* fs.writeFileString(files.plan, "# Plan, changed by someone else\n")
      expect(yield* run([ID, GEN])).toBe(3)
      expect([yield* fs.exists(`${dir}/argv`), yield* fs.exists(files.claim), yield* fs.exists(files.outcome)]).toEqual([false, false, false])
    }),
  ),
)

// Verifier r4 T2 (old-generation.ts): an earlier generation's folder still on disk, unclaimed and unanswered, so
// nothing but the launcher's "this generation is the descriptor's" check stands between the old command and Leaf.
Seed.simulationTest(
  "an old command for an earlier generation whose folder is still on disk and claimable does not open: Leaf never runs, the folder stays empty",
  inFixture("approve", ({ dir, run, spool }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const binary = `${dir}/leaf`
      const plan = (generation: Generation) => ({ id: ID, series: ID, kind: "plan" as const, bytes: new TextEncoder().encode("# Plan\n"), title: "notes.md", binary, expiresAt: FAR, generation, digest: DIGEST })
      // Staged as EARLIER, then again as GEN: the descriptor names GEN, EARLIER's folder stays (stage never removes one).
      yield* spool.stage(plan(EARLIER))
      yield* spool.stage(plan(GEN))
      const earlier = path.join(yield* fs.realPath(dir), "state", "opencode", "leaf-review", "reviews", ID, EARLIER)
      expect(yield* fs.readDirectory(earlier)).toEqual([])
      expect(yield* run([ID, EARLIER])).toBe(3)
      expect([yield* fs.exists(`${dir}/argv`), yield* fs.readDirectory(earlier)]).toEqual([false, []])
      // The live generation still opens.
      expect(yield* run([ID, GEN])).toBe(0)
    }),
  ),
)

Seed.simulationTest(
  "a review staged again while its window was open: the answer stays in the window's own generation, and the terminal says it was not delivered",
  inFixture("approve", ({ dir, files, run }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fake = yield* path.fromFileUrl(FAKE_URL)
      // While the person reviews, the review is staged again: its descriptor now names another generation.
      const replaced = (yield* fs.readFileString(files.launch)).replace(GEN, EARLIER)
      yield* fs.writeFileString(`${dir}/replaced.json`, replaced)
      yield* fs.writeFileString(`${dir}/leaf`, `#!/bin/sh\n/bin/cp ${dir}/replaced.json ${files.launch}\nFAKE_LEAF=approve FAKE_LEAF_ARGV=${dir}/argv exec ${fake} "$@"\n`)
      const said: Array<string> = []
      const console = { ...globalThis.console, error: (...args: ReadonlyArray<unknown>) => said.push(args.map(String).join(" ")) }
      expect(yield* run([ID, GEN]).pipe(Effect.provideService(Console.Console, console))).toBe(0)
      expect(yield* fs.readFileString(files.outcome)).toContain('"verdict":"approve"')
      expect(files.outcome).toContain(`/${GEN}/outcome.json`)
      expect(said).toEqual([`leaf review: review ${ID} was replaced or forgotten while it was open; what you answered here was not delivered. Ask the agent to request it again.`])
    }),
  ),
)
