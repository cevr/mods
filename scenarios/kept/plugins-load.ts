// Every plugin of the tree loads on the scratch server, with no plugin or module error in its logs. Picked by every
// run: a change anywhere can break a plugin's load. Its evidence lists the plugins the server answered, and the ones
// the scratch leaves out (scenarios/runner/server.ts `LEFT_OUT`). The compiled build tells its clients that side threads
// are on, under the flags the installed launcher sets (mods/update/filestore/launcher.ts `launcherFlags`).
import { Effect, FileSystem, Schema } from "effect"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { LEFT_OUT } from "../runner/server.ts"

const Plugins = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.Struct({ status: Schema.String }) })) }))
const Flags = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ side_threads: Schema.Boolean }) }))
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
        [pluginErrors.length === 0, `no plugin error in the logs (${pluginErrors.slice(0, 3).join(" | ") || "none"})`],
        [moduleErrors.length === 0, `no module error in the logs (${moduleErrors.slice(0, 3).join(" | ") || "none"})`],
      ],
      [`note: left out of the scratch copy: ${LEFT_OUT.join(", ")}`],
    )
  }),
}
