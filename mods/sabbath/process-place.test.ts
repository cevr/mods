// The configured place reaches every process that reads the rest: each consumer process reads the Sabbath
// plugin's options from the opencode config, with no server plugin loaded in it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Path, Stream } from "effect"
import { it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const VANCOUVER_ONLY = Date.parse("2026-12-26T22:00:00Z")
const KNOWLTON_ONLY = Date.parse("2026-12-25T21:30:00Z")

const VANCOUVER_CONFIG = `{
  "plugins": [
    {
      "package": "opencode-0.0.0.plugins/entries/server/sabbath",
      "options": { "name": "Vancouver, BC", "lat": 49.2827, "lon": -123.1207, "timeZone": "America/Vancouver" }
    }
  ]
}
`

interface Consumer {
  readonly name: string
  readonly file: string
}

const CONSUMERS: ReadonlyArray<Consumer> = [
  { name: "update-gate", file: "mods/update/gate.ts" },
  { name: "pool-working-time", file: "mods/pool/working-time.ts" },
  { name: "acp-agent-admission", file: "mods/acp-agent/admission.ts" },
  { name: "cache-keep-warm", file: "mods/cache/plugin/keep-warm.ts" },
]

const lit = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`

/** The child process's source: one consumer from this checkout, saying whether it is at rest at both instants. */
const sourceOf = (consumer: Consumer, modulePath: string, effectPath: string): string => {
  if (consumer.name === "update-gate")
    return [
      `const { gate, Gate } = await import(${lit(modulePath)})`,
      `const read = (t: number): string => Gate.$match(gate(t), { Open: () => "open", Sabbath: () => "rest" })`,
      `console.log(read(${VANCOUVER_ONLY}))`,
      `console.log(read(${KNOWLTON_ONLY}))`,
    ].join("\n")
  if (consumer.name === "pool-working-time")
    return [
      `const { restsBetween } = await import(${lit(modulePath)})`,
      `const read = (t: number): string => restsBetween(t - 1, t + 1).some((r: { start: number; end: number }) => r.start <= t && t < r.end) ? "rest" : "open"`,
      `console.log(read(${VANCOUVER_ONLY}))`,
      `console.log(read(${KNOWLTON_ONLY}))`,
    ].join("\n")
  if (consumer.name === "acp-agent-admission")
    return [
      `const { Option } = await import(${lit(effectPath)})`,
      `const { admit, Admission } = await import(${lit(modulePath)})`,
      `const read = (t: number): string => Admission.match(admit({ now: t, logins: [], pool: Option.none(), law: () => ({}) }), { Admitted: () => "open", Held: ({ hold }) => (hold === "sabbath" ? "rest" : "open") })`,
      `console.log(read(${VANCOUVER_ONLY}))`,
      `console.log(read(${KNOWLTON_ONLY}))`,
    ].join("\n")
  if (consumer.name === "cache-keep-warm")
    return [
      `const { restOf } = await import(${lit(modulePath)})`,
      `const read = (t: number): string => restOf(t).on ? "rest" : "open"`,
      `console.log(read(${VANCOUVER_ONLY}))`,
      `console.log(read(${KNOWLTON_ONLY}))`,
    ].join("\n")
  return ""
}

const outputOf = (command: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, env, extendEnv: true, stdin: "ignore", forceKillAfter: "3 seconds" }))
    const [stdout, stderr] = yield* Effect.all(
      [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.stderr.pipe(Stream.decodeText(), Stream.mkString)],
      { concurrency: 2 },
    )
    const code = yield* handle.exitCode
    return { stdout, stderr, code: Number(code) }
  }).pipe(Effect.scoped)

describe("every consumer process reads the configured place from the opencode config", () => {
  it.live.layer(BunServices.layer)(
    "with a Vancouver config, each consumer process says rest or not rest by Vancouver, never by Knowlton",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* path.fromFileUrl(new URL("../../", import.meta.url))
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sabbath-process-place-" })
        const home = path.join(dir, "home")
        yield* fs.makeDirectory(home, { recursive: true })
        const configPath = path.join(dir, "opencode.json")
        yield* fs.writeFileString(configPath, VANCOUVER_CONFIG)
        const effectPath = path.join(root, "node_modules/effect/dist/index.js")
        const env = { OPENCODE_CONFIG: configPath, HOME: home, XDG_CONFIG_HOME: path.join(dir, "config") }
        const results = yield* Effect.forEach(
          CONSUMERS,
          (consumer) =>
            Effect.gen(function* () {
              const scriptPath = path.join(dir, `${consumer.name}.ts`)
              yield* fs.writeFileString(scriptPath, sourceOf(consumer, path.join(root, consumer.file), effectPath))
              const ran = yield* outputOf(process.execPath, [scriptPath], env, root)
              return { name: consumer.name, code: ran.code, stderr: ran.stderr.trim(), stdout: ran.stdout.trim() }
            }),
          { concurrency: CONSUMERS.length },
        )
        for (const result of results)
          expect({ name: result.name, code: result.code, stderr: result.stderr, stdout: result.stdout }).toEqual({
            name: result.name,
            code: 0,
            stderr: "",
            stdout: "rest\nopen",
          })
      }).pipe(Effect.scoped),
    120_000,
  )
})
