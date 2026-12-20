/**
 * The live proof of the pool's box endpoint (bun cmd/pool/box-endpoint/prove.ts [--reuse <boxA>,<boxB>] [--preflight-only]): a SCRATCH home
 * server (the fork's SDK host with the real pool plugin and the wire's auth plugin, on scratch HOME and XDG dirs, its
 * pool store holding one fake login) against upstream stubs on one loopback port, and two REAL instabox boxes of the
 * smallest size: the pool's boxOpen gives each a BoxToken and a real reverse forward on the home's ssh connection to it,
 * and every request is made by curl INSIDE a box. prove-host.fixture.ts runs one home per wire (prove-wires.fixture.ts
 * names them, in their providers' words); box B exists for the checks that need another box's live token.
 *
 * It prints one PASS/FAIL line per item (1 a streamed request through the pool, 2 refusals, 3 the second wire's route,
 * 4 a held pool, 5 boxClose, 6 no credential in a box, C the box's OpenCode config parses) and exits 1 on any FAIL. It
 * makes no real provider request and reads no real login; the boxes it creates are removed at the end, whatever
 * happened, and `instabox ls` filtered to them is printed. Needs OPENCODE_DEV (the fork checkout) and a signed-in
 * instabox.
 *
 * Before it creates a box it checks its own scratch home answers: one run of the first wire's home against two box
 * names that do not exist, with an instabox and an ssh that refuse everything (no real call), must reach the pool's
 * box seam (its refusal names the box). A home whose pool did not load (a missing fork link: "RPC is unavailable")
 * stops the prove there, with no box made. --preflight-only stops after it.
 */
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Console, Effect, FileSystem, Match, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { passWord, verdict, type Checked } from "./prove-read.ts"
import { STUB_ENDPOINT_ENVS, WIRES } from "./prove-wires.fixture.ts"

const SIZE = ["--vcpus", "2", "--mem-mib", "4096"]
const Line = Schema.fromJsonString(Schema.Struct({ item: Schema.String, pass: Schema.Boolean, detail: Schema.String }))
const Listed = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String })))
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const prove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fork = yield* Config.String("OPENCODE_DEV")
  const search = yield* Config.String("PATH")
  const realHome = yield* Config.String("HOME")
  const realConfig = yield* Config.option(Config.String("XDG_CONFIG_HOME"))
  const run = (command: string, args: ReadonlyArray<string>) => Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make(command, args, { forceKillAfter: "3 seconds" }))
    const [stdout, stderr, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 3 })
    return { stdout, stderr, code: Number(code) }
  }))
  const here = path.dirname(yield* path.fromFileUrl(new URL("./prove.ts", import.meta.url)))
  const root = path.resolve(here, "../../..")

  const reuse = Option.flatMap(Option.liftPredicate(Bun.argv.indexOf("--reuse"), (at) => at >= 0), (at) => Option.fromUndefinedOr(Bun.argv[at + 1]))
  const stamp = (yield* Clock.currentTimeMillis).toString(36)
  const [boxA = "", boxB = ""] = Option.match(reuse, { onNone: () => [`mods-endpoint-${stamp}-a`, `mods-endpoint-${stamp}-b`], onSome: (list) => list.split(",") })
  const created: Array<string> = []
  yield* Effect.addFinalizer(() => Effect.gen(function* () {
    for (const box of created) yield* Effect.ignore(run("instabox", ["rm", box, "--yes"]))
    const listed = yield* Effect.orElseSucceed(run("instabox", ["ls", "--json"]), () => ({ stdout: "[]", stderr: "", code: 1 }))
    const mine = Option.getOrElse(Schema.decodeUnknownOption(Listed)(listed.stdout), () => []).filter((box) => box.name === boxA || box.name === boxB)
    yield* Console.log(`instabox ls, this run's boxes after it (${created.length} created and removed): ${toJson(mine.map((box) => ({ name: box.name, state: box.state })))}`)
  }).pipe(Effect.ignore))
  // Scratch HOME and XDG dirs for the home; instabox alone keeps its own sign-in (a wrapper restores its HOME).
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "box-endpoint-prove-" })
  const folder = (name: string) => fs.makeDirectory(path.join(base, name)).pipe(Effect.as(path.join(base, name)))
  const [home, config, data, state, cache, temp, bin] = yield* Effect.all(["home", "config", "data", "state", "cache", "temp", "bin"].map(folder))
  const instabox = (yield* run("sh", ["-c", "command -v instabox"])).stdout.trim()
  const restore = Option.match(realConfig, { onNone: () => "unset XDG_CONFIG_HOME", onSome: (dir) => `export XDG_CONFIG_HOME='${dir}'` })
  yield* fs.writeFileString(path.join(bin!, "instabox"), `#!/bin/sh\nexport HOME='${realHome}'\n${restore}\nexec '${instabox}' "$@"\n`)
  yield* fs.chmod(path.join(bin!, "instabox"), 0o755)
  const settings = path.join(base, "tsconfig.json")
  yield* fs.writeFileString(settings, toJson({ compilerOptions: { paths: { "pool-fixture-sdk": [path.join(fork, "packages/sdk/src/effect/index.ts")] } } }))

  /** One home of `wire` against boxes a and b, instabox and ssh being what `tools` (first on its PATH) names. */
  const homeRun = (wire: number, a: string, b: string, tools: string) => Effect.gen(function* () {
    // A free loopback port for the stubs: a home's auth plugin reads its endpoint from its environment at start.
    const stubPort = yield* Effect.scoped(Effect.map(BunHttpServer.make({ hostname: "127.0.0.1", port: 0 }), (server) =>
      Match.value(server.address).pipe(Match.tag("UnixPathAddress", () => 0), Match.orElse((address) => address.port))))
    return yield* Effect.scoped(Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(process.execPath, ["--tsconfig-override", settings, path.join(here, "prove-host.fixture.ts")], {
        cwd: root, extendEnv: false, forceKillAfter: "3 seconds",
        env: {
          PATH: `${tools}:${search}`, HOME: home!, XDG_CONFIG_HOME: config!, XDG_DATA_HOME: data!, XDG_STATE_HOME: state!, XDG_CACHE_HOME: cache!, TMPDIR: temp!,
          OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DEV: fork, PROVE_STUB_PORT: String(stubPort), ...Object.fromEntries(STUB_ENDPOINT_ENVS.map((name) => [name, `http://127.0.0.1:${stubPort}`])), PROVE_WIRE: String(wire), PROVE_ROOT: root, PROVE_BASE: base, PROVE_BOX_A: a, PROVE_BOX_B: b,
        },
      }))
      // Each item's line as it is checked, so a run that stalls shows where.
      const seen: Array<Checked> = []
      const stdout = child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach((line) => Option.match(Schema.decodeUnknownOption(Line)(line), {
        onNone: () => Effect.void,
        onSome: (read) => Effect.andThen(Effect.sync(() => seen.push(read)), Console.log(`  ${passWord(read.pass).toLowerCase()} ${read.item}`)),
      })))
      const [, stderr, code] = yield* Effect.all([stdout, Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 3 })
      return { lines: seen, stderr, code: Number(code) }
    }))
  })

  // The scratch home answers before any box is made: its pool reaches the box seam, which refuses (no real call).
  const refusing = yield* folder("refusing")
  for (const tool of ["instabox", "ssh"]) {
    yield* fs.writeFileString(path.join(refusing, tool), `#!/bin/sh\necho "prove preflight: ${tool} refused $*" >&2\nexit 3\n`)
    yield* fs.chmod(path.join(refusing, tool), 0o755)
  }
  const ghost = `mods-endpoint-preflight-${stamp}`
  const preflight = yield* homeRun(0, `${ghost}-a`, `${ghost}-b`, refusing)
  const said = [...preflight.lines.map((line) => line.detail), preflight.stderr].join("\n")
  if (said.includes("RPC is unavailable") || !said.includes(ghost))
    return [{ item: "preflight", pass: false, detail: `the scratch home did not answer before any box was made (exit ${preflight.code}): ${said.slice(-600)}` }] satisfies Array<Checked>
  yield* Console.log("  pass preflight: the scratch home's pool answers; no box made yet")
  if (Bun.argv.includes("--preflight-only")) return [{ item: "preflight", pass: true, detail: "" }] satisfies Array<Checked>

  if (Option.isNone(reuse))
    for (const box of [boxA, boxB]) {
      created.push(box)
      const made = yield* run("instabox", ["create", "--name", box, ...SIZE, "--secrets", "none", "--no-vault", "--auto-suspend", "10m", "--json"])
      if (made.code !== 0) return [{ item: "boxes", pass: false, detail: `instabox create ${box}: exit ${made.code} ${made.stderr.slice(0, 300)}` }] satisfies Array<Checked>
    }


  const checked: Array<Checked> = []
  for (const [wire] of WIRES.entries()) {
    const ran = yield* homeRun(wire, boxA, boxB, bin!)
    const lines = ran.lines
    checked.push(...lines)
    if (ran.code !== 0 && lines.every((line) => line.pass)) checked.push({ item: `run [wire ${wire}]`, pass: false, detail: `exit ${ran.code}: ${ran.stderr.slice(-600)}` })
  }
  return checked
})

BunRuntime.runMain(Effect.scoped(prove).pipe(
  Effect.flatMap((checked) => Effect.gen(function* () {
    const result = verdict(checked)
    for (const line of result.lines) yield* Console.log(line)
    yield* Effect.sync(() => void (process.exitCode = result.code))
  })),
  Effect.provide(BunServices.layer),
))
