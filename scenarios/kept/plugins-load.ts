// Every plugin of the tree loads on the scratch server, with no plugin or module error in its logs. Picked by every
// run: a change anywhere can break a plugin's load. Its evidence lists the plugins the server answered, and the ones
// the scratch leaves out (scenarios/runner/server.ts `LEFT_OUT`). The compiled build tells its clients that side threads
// are on, under the flags the installed launcher sets (mods/update/filestore/launcher.ts `launcherFlags`), and under
// the same flags the host sends a session on a Claude model the direct tools: the fork turns `full_codemode` on by
// default for Claude, which leaves `execute` in their place.
import { Array as Arr, Effect, FileSystem, Option, Schema } from "effect"
import { prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { LEFT_OUT, type Server, SIM_OPUS } from "../runner/server.ts"

const Plugins = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.Struct({ status: Schema.String }) })) }))
const Flags = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ side_threads: Schema.Boolean, full_codemode: Schema.Boolean }) }))
const Request = Schema.fromJsonString(Schema.Struct({ model: Schema.String, tools: Schema.Array(Schema.Struct({ function: Schema.Struct({ name: Schema.String }) })) }))
const Project = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
/** The tools Code Mode's `execute` replaces where `full_codemode` is on (a Claude edits with `edit` and `write`, never `patch`). */
const DIRECT = ["shell", "read", "edit", "write", "websearch"]

/** The names of the tools a new session on a Claude model in `directory` is sent, by the request its prompt `words` makes; none when no request came. */
const sentTo = (server: Server, directory: string, words: string) =>
  Effect.gen(function* () {
    const id = yield* session({ ...server, project: directory }, { providerID: "anthropic", id: SIM_OPUS }, "build")
    yield* prompt(server, id, words)
    // The turn's own request: the one with tools (a title's request has none).
    const turn = Effect.map(server.requests, (bodies) =>
      Arr.findFirst(Arr.getSomes(bodies.filter((body) => body.includes(words)).map((body) => Schema.decodeUnknownOption(Request)(body))), (request) => request.model === SIM_OPUS && request.tools.length > 0),
    )
    return Option.match((yield* until(turn, Option.isSome, 60_000)).value, { onNone: (): ReadonlyArray<string> => [], onSome: (request) => request.tools.map((tool) => tool.function.name) })
  })

const PLUGIN_ERROR = /[^\n]{0,120}\b[Pp]lugin\b[^\n]{0,120}\b(error|Error|failed|Failed)\b[^\n]{0,160}/g
const MODULE_ERROR = /[^\n]{0,160}(Cannot find module|Cannot find package|is not exported|does not provide an export)[^\n]{0,160}/g

export const pluginsLoad: Scenario = {
  name: "plugins-load",
  covers: [],
  always: true,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const fs = yield* FileSystem.FileSystem
    const server = yield* scratch.server
    const plugins = yield* Effect.flatMap(server.get("/api/plugin"), (text) => Schema.decodeUnknownEffect(Plugins)(text)).pipe(Effect.orDie)
    const flags = yield* Effect.flatMap(server.get("/api/experimental/flag"), (text) => Schema.decodeUnknownEffect(Flags)(text)).pipe(Effect.orDie)
    // The tree's kernel is its sessions' runtime and offers no other tool than the memory ones, so what the host itself
    // offers shows in a project that turns the kernel off.
    const bare = `${server.project}-without-kernel`
    const config = yield* fs.readFileString(`${server.project}/opencode.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Project)), Effect.orDie)
    yield* fs.makeDirectory(bare).pipe(Effect.orDie)
    yield* fs.writeFileString(`${bare}/opencode.json`, Schema.encodeSync(Project)({ ...config, plugins: ["-dotfiles-opencode.kernel"] })).pipe(Effect.orDie)
    const hosted = yield* sentTo(server, bare, "DIRECT_TOOLS_HOST")
    const tree = yield* sentTo(server, server.project, "DIRECT_TOOLS_TREE")
    const missing = DIRECT.filter((name) => !hosted.includes(name))
    const ours = plugins.data.filter((each) => each.id.startsWith("dotfiles-opencode."))
    const failed = plugins.data.filter((each) => each.state.status !== "active")
    const logs = yield* server.logs
    const pluginErrors = [...logs.matchAll(PLUGIN_ERROR)].map((found) => found[0])
    const moduleErrors = [...logs.matchAll(MODULE_ERROR)].map((found) => found[0])
    yield* fs.writeFileString(`${scratch.evidence}/plugins.json`, `${plugins.data.map((each) => `${each.id} ${each.state.status}`).join("\n")}\n`).pipe(Effect.orDie)
    return outcomeOf(
      [
        [ours.length >= server.entries - 1, `the tree's plugins answer: ${ours.length} of the ${server.entries} entries (${plugins.data.length} plugins in all)`],
        [failed.length === 0, `none failed (${failed.map((each) => `${each.id}=${each.state.status}`).join(", ") || "none"})`],
        [flags.data.side_threads, `side threads are on in the build, so /btw and /side open one (${flags.data.side_threads})`],
        [!flags.data.full_codemode, `Code Mode's full tools are off in the build (full_codemode ${flags.data.full_codemode})`],
        [hosted.length > 0 && missing.length === 0, `without the kernel a session on a Claude model is sent the direct tools, not \`execute\` in their place (missing: ${missing.join(", ") || "none"}; sent: ${hosted.join(", ") || "none"})`],
        [tree.includes("kernel") && !tree.includes("execute"), `the tree's own session on a Claude model is sent the kernel and no execute (sent: ${tree.join(", ") || "none"})`],
        [pluginErrors.length === 0, `no plugin error in the logs (${pluginErrors.slice(0, 3).join(" | ") || "none"})`],
        [moduleErrors.length === 0, `no module error in the logs (${moduleErrors.slice(0, 3).join(" | ") || "none"})`],
      ],
      [`note: left out of the scratch copy: ${LEFT_OUT.join(", ")}`],
    )
  }),
}
