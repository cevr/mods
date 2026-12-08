// Picking an antigravity model never makes the host install anything from npm (scenarios/agy-no-npm.ts). Every
// outbound request the driven OpenCode makes goes to a proxy here that refuses it and records it: the run's paths onto
// an agy model (a session opened on it, a variant, a switch mid-session, a generation, a subagent start on another
// agent, `opencode run -m`, the session's title) record none, and each says, once, that the model runs only through
// the agy agent and with which call. The package each provider the plugins touch resolves to is the host's own or our
// file, never a name npm would be asked for. Needs OPENCODE_DEV (a fork with the seam) or AGY_NO_NPM_BIN (a built one).
// On a host that dispatches by model (feat/provider-dispatch: its plugin API's ExternalAgent declares `provider`, read
// from the fork's source at AGY_NO_NPM_FORK, else OPENCODE_DEV) each of those turns is agy's: the fake answers it, and
// agy took the model each named, effort and all; still nothing leaves the machine.
import { readFakeAgyLog } from "../scenarios/fake-agy-log.ts"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { createServer, type Server } from "node:net"
import { platformTest } from "../sim-tui/effect-test.ts"
import { hangGuard } from "./hang-guard.ts"
import { owned } from "./owned.ts"
import { onlyThroughAgy } from "../mods/acp-agent/opencode/session-package.ts"

const host = Option.orElse(Option.fromUndefinedOr(import.meta.env.AGY_NO_NPM_BIN), () => Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV))
/** Where the run's record is kept for a reader, when the runner names a folder. */
const keep = Option.fromUndefinedOr(import.meta.env.AGY_NO_NPM_KEEP)
/** The fork checkout whose plugin API tells whether the host dispatches by model. */
const source = Option.orElse(Option.fromUndefinedOr(import.meta.env.AGY_NO_NPM_FORK), () => Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV))

const Said = Schema.Struct({
  opened: Schema.Array(Schema.String),
  variant: Schema.Array(Schema.String),
  high: Schema.Array(Schema.String),
  titles: Schema.Array(Schema.String),
  switched: Schema.Array(Schema.String),
  generated: Schema.Array(Schema.String),
  wrongAgent: Schema.Array(Schema.String),
  cli: Schema.Struct({ code: Schema.Number, lines: Schema.Array(Schema.String) }),
})
const decodeSaid = Schema.decodeUnknownSync(Schema.fromJsonString(Said))
const decodePackages = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))
const decodePort = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Number }))
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A proxy that refuses every request and records its first line: CONNECT host:port, or the request line. */
const refusingProxy = Effect.acquireRelease(
  Effect.callback<{ readonly url: string; readonly seen: Array<string>; readonly server: Server }>((resume) => {
    const seen: Array<string> = []
    const server = createServer((socket) => {
      socket.on("error", () => {})
      socket.once("data", (chunk) => {
        seen.push(chunk.toString("latin1").split("\r\n")[0] ?? "")
        socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const port = Option.getOrElse(Option.map(decodePort(server.address()), (address) => address.port), () => 0)
      resume(Effect.succeed({ url: `http://127.0.0.1:${port}`, seen, server }))
    })
  }),
  (proxy) => Effect.sync(() => proxy.server.close()),
)

describe.skipIf(Option.isNone(host))("an agy model never makes the host install from npm (OPENCODE_DEV or AGY_NO_NPM_BIN)", () => {
  platformTest(
    "every path onto an agy model asks nothing of the network and says once how the model runs",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "agy-no-npm-scenario-" })
      const gemini = path.join(out, "logins", "main", ".gemini", "antigravity-cli")
      yield* fs.makeDirectory(gemini, { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(path.join(gemini, "fake-agy-signed-in"), "")
      const proxy = yield* refusingProxy
      // Every request the host makes leaves through the proxy; only loopback (the drive's fakes) goes direct.
      const through = { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, https_proxy: proxy.url, http_proxy: proxy.url, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" }
      const child = owned(["bunx", "opencode-drive", "run", "scenarios/agy-no-npm.ts"], { cwd: root, env: { ...import.meta.env, ...through, SCENARIO_OUT: out, ACP_ROOT: root }, stdout: "pipe", stderr: "pipe" })
      const code = yield* Effect.promise(() => child.exited)
      const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => `(no ${name})`))
      const said = yield* read("said.json")
      const packages = yield* read("providers.json")
      yield* Effect.forEach(Option.toArray(keep), (folder) => fs.writeFileString(path.join(folder, "agy-no-npm-run.json"), encode({ code, proxy: proxy.seen, said, packages })))
      // Nothing left the machine: no package registry, no other host.
      expect(proxy.seen).toEqual([])
      expect(code).toBe(0)
      const answers = decodeSaid(said)
      const once = (lines: ReadonlyArray<string>) => [...new Set(lines)]
      const refused = (model: string, start: string) => `Cannot initialize antigravity/${model}: ${onlyThroughAgy(start)}`
      const api = yield* Option.match(source, { onNone: () => Effect.succeed(""), onSome: (dir) => fs.readFileString(path.join(dir, "packages/plugin/src/effect/agent.ts")).pipe(Effect.orElseSucceed(() => "")) })
      const byModel = api.includes("readonly provider?: string")
      // A host that serves generation refuses it with the line; one that does not (404) reaches no model at all.
      expect(answers.generated.length).toBeGreaterThan(0)
      expect(answers.generated.every((line) => line === "not served (404)" || line.includes(onlyThroughAgy("antigravity/gemini-4-carbon")))).toBe(true)
      expect(answers.cli.lines.filter((line) => line.includes("install"))).toEqual([])
      // Naming a session on an agy model surfaces no refusal: no title carries the line or the host's "Cannot initialize".
      expect(answers.titles.length).toBeGreaterThan(0)
      expect(answers.titles.filter((title) => title.includes("agy model") || title.includes("Cannot initialize"))).toEqual([])
      if (byModel) {
        // Each session on an agy model is answered by agy, and nothing says it runs only through the agy agent.
        const agys = (lines: ReadonlyArray<string>) => [once(lines).length > 0, lines.every((line) => line.startsWith("cell said:"))]
        expect([answers.opened, answers.variant, answers.high, answers.switched].map(agys)).toEqual([[true, true], [true, true], [true, true], [true, true]])
        expect(answers.wrongAgent.filter((line) => line.includes("is an agy model"))).toEqual([])
        expect([answers.cli.code, answers.cli.lines.some((line) => line.includes("cell said:")), answers.cli.lines.some((line) => line.includes("is an agy model"))]).toEqual([0, true, false])
        // agy took the model each path named: a family with no effort is its highest, a variant its own.
        const taken = readFakeAgyLog(yield* fs.readFileString(path.join(out, "fake-agy.log")).pipe(Effect.orElseSucceed(() => ""))).flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))
        expect(taken.toSorted()).toEqual(["gemini-4-carbon-high", "gemini-4-carbon-high", "gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-medium", "gemini-4-neon-low"])
      } else {
        expect(once(answers.opened)).toEqual([refused("gemini-4-carbon", "antigravity/gemini-4-carbon")])
        expect(once(answers.variant)).toEqual([refused("gemini-4-carbon", "antigravity/gemini-4-carbon#medium")])
        expect(once(answers.high)).toEqual([refused("gemini-4-carbon", "antigravity/gemini-4-carbon#high")])
        expect(once(answers.switched)).toEqual([refused("gemini-4-neon", "antigravity/gemini-4-neon#low")])
        expect(once(answers.wrongAgent)).toEqual([onlyThroughAgy("antigravity/gemini-4-carbon#medium")])
        expect(answers.cli.lines.some((line) => line.includes(onlyThroughAgy("antigravity/gemini-4-carbon")))).toBe(true)
      }
      // Ours is a file beside the plugin; the pool's are the host's own bundled packages.
      const resolved = decodePackages(packages)
      expect(resolved["antigravity"]?.startsWith("file://")).toBe(true)
      for (const id of ["anthropic", "openai", "opencode-go"]) expect([id, resolved[id]?.startsWith("@opencode/ai/providers/")]).toEqual([id, true])
    }),
    hangGuard("acceptance"),
  )
})
