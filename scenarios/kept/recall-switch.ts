// Turning session search on and off under live sessions (SESSION_SEARCH in mods/update/filestore/launcher.ts). An
// install's hand-off restarts the service through the new launcher (mods/update/model.ts restartAndRead), which is
// this restart with the flag the launcher exports; the kernel's frozen lists live in the session store, keyed by
// plugin, so they outlive either alike: a root made while it was off is told by the kernel's "tools changed"
// notice that sessions_search and sessions_read joined, and calls them, with no new session; a root made while it was
// on, after it is turned off, keeps its frozen tool list (the prompt cache) and is told they are gone, and a call fails
// plainly.
import { Effect, Option } from "effect"
import { cell, context, plain, printed, session } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const READ = "tools.sessions_read({}).then((r) => \"READ \" + r.session.sessionID, (e) => \"ERR \" + e.message)"

export const recallSwitch: Scenario = {
  name: "recall-switch",
  covers: ["mods/memory/", "cmd/memory/", "mods/kernel/frozen.ts", "mods/update/filestore/launcher.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const said = (id: string, mark: string) => Effect.map(cell(server, id, printed(mark, READ), mark), (text) => Option.getOrElse(text, () => "none"))
    yield* server.restart({ ...DEFAULT_KNOBS, sessionSearch: false })
    const old = yield* session(server)
    const offRead = yield* said(old, "OFF")
    const before = (yield* server.requests).length
    yield* server.restart(DEFAULT_KNOBS)
    const onRead = yield* said(old, "ON")
    const told = plain(yield* context(server, old))
    // What the model itself was sent for that root after the switch: the old root's requests hold its OFF cell.
    const oldBodies = (yield* server.requests).slice(before).filter((body) => body.includes("OFF="))
    const notified = oldBodies.map((body) => body.includes("The kernel's tools changed") && body.includes("tools.sessions_read"))
    const onRoot = yield* session(server)
    const onRootRead = yield* said(onRoot, "FRESH")
    yield* server.restart({ ...DEFAULT_KNOBS, sessionSearch: false })
    const afterRead = yield* said(onRoot, "AFTER")
    const gone = plain(yield* context(server, onRoot))
    yield* server.restart(DEFAULT_KNOBS)
    return outcomeOf([
      [offRead.startsWith("ERR") && offRead.includes("not a tool here"), `switched off, a root has no sessions_read (${offRead.slice(0, 120)})`],
      [onRead === `READ ${old}`, `switched on, that same root calls sessions_read with no new session (${onRead.slice(0, 120)})`],
      [told.includes("New tools") && told.includes("tools.sessions_read"), "and the kernel's tools-changed notice told it the tool joined"],
      [notified.at(0) === true, `the old root's very first request after the switch already carries the notice: ${notified.filter((each) => each).length} of its ${notified.length} requests after the switch, first request ${notified.at(0) === true}`],
      [onRootRead === `READ ${onRoot}`, `a root made while on reads (${onRootRead.slice(0, 120)})`],
      [afterRead.startsWith("ERR") && afterRead.includes("not a tool here"), `switched off again, its call fails plainly (${afterRead.slice(0, 120)})`],
      [gone.includes("Gone (a call now throws)") && /Gone[^]*tools\.sessions_read/.test(gone), "and the notice told it the tool is gone, though its frozen list still names it"],
    ])
  }),
}
