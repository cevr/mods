// The Prime look's Host (tui/host.ts), from OpenCode's TUI plugin context.
// Every read delegates to the context when it is called and hands the host's
// value over unchanged, so a read inside a Solid computation stays reactive;
// the compiler checks that the host's values fit the look's own types.
// The part, the context usage and the goal are worked out here from the
// host's base reads (`partOf`, `contextUsage`, `opencode/goal.ts`).
import { keptPer } from "@dotfiles/opencode-subagents/solid/reader"
import { ownerRows } from "@dotfiles/opencode-subagents/solid/owner-rows"
import type { Plugin } from "@opencode/plugin/tui"
import type { Goal } from "../goal.ts"
import { keepBy } from "../keep.ts"
import { partOf } from "../session.ts"
import type { Host } from "../tui/host.ts"
import { Option } from "effect"
import { createEffect, createSignal, onCleanup } from "solid-js"
import type { Starting } from "../starting.ts"
import { updateAvailable, type UpstreamReading } from "../update.ts"
import { contextUsage, effectiveWindow } from "../usage.ts"
import type { asks } from "./asks.ts"
import { readDock } from "./dock.ts"
import { killJob, readJobs } from "./jobs.ts"
import { readPaneAgents } from "./pane-agent.ts"
import { pendingLeader } from "../pending.ts"
import { openPending } from "./pending.ts"
import { shellTail, showShell } from "./shells.ts"
import { cancelWake, readWakes } from "./wakes.ts"

/** The keymap mode the dock holds the keys in. */
const DOCK_MODE = "prime.dock"

/**
 * The Host over `context`, with each session's goal read through `goal`
 * (`goals` in opencode/goal.ts) and the service's build and upstream's
 * reading through `build` (`builds` in opencode/build.ts), and each session's
 * prompts apart from its transcript through `prompts` (`asks` in opencode/asks.ts).
 */
export function host(
  context: Plugin.Context,
  goal: (sessionID: string) => Goal | undefined,
  build: {
    readonly served: () => string | undefined
    readonly upstream: () => UpstreamReading | undefined
    readonly starting: () => Option.Option<Starting>
  },
  prompts: Pick<ReturnType<typeof asks>, "index" | "read" | "learn">,
): Host {
  const data = context.data
  // The rows, the dock's count and the hints all read the family; a token re-reads only its own message.
  const family = ownerRows(context)
  // The tab openTab asked for, until the dock takes it.
  const [wantedTab, setWantedTab] = createSignal<Option.Option<string>>(Option.none())
  return {
    theme: () => context.theme,
    version: () => context.app.version,
    update: () => updateAvailable(context.app.version, build.served()),
    installed: () => Option.fromNullishOr(build.served()),
    upstream: build.upstream,
    starting: build.starting,
    session: (sessionID) => data.session.get(sessionID),
    sessions: () => data.session.list(),
    // What the look finds in a transcript is kept in the store's own terms: a part is read again only once it changed.
    messages: (sessionID) => keepBy(data.session.message.list(sessionID), keptPer),
    message: (sessionID, messageID) => data.session.message.get(sessionID, messageID),
    asks: prompts.index,
    readAsks: prompts.read,
    learnAsks: prompts.learn,
    part: (sessionID, messageID, partID) => partOf(data.session.message.get(sessionID, messageID), partID),
    cost: (sessionID) => data.session.cost(sessionID),
    status: (sessionID) => data.session.status(sessionID),
    usage: (sessionID) => {
      const session = data.session.get(sessionID)
      if (!session) return undefined
      const models = data.location.model.list(session.location)
      const agents = data.location.agent.list(session.location)
      // Against the window compaction plans for: the model's, capped by the step's agent's compaction window.
      return contextUsage(
        data.session.message.list(sessionID),
        (model, agent) =>
          effectiveWindow(
            models?.find((item) => item.providerID === model.providerID && item.id === model.id)?.limit,
            agents?.find((item) => item.id === agent)?.request.settings["compactionWindow"],
          ),
        session.revert?.messageID,
      )
    },
    goal,
    pending: (sessionID) => data.session.pending.list(sessionID),
    openPending: (sessionID, prompt) => void openPending(context, sessionID, prompt),
    wakes: (sessionID) => readWakes(context, sessionID),
    familyIDs: (sessionID) => data.session.family(sessionID),
    // The same registry as the shells count, so a row waits on a shell exactly while the dock counts it.
    subagents: (sessionID) => family(data, sessionID, context.location),
    family: (sessionID) => family.follow(data, sessionID, context.location),
    paneAgents: (sessionID) => readPaneAgents(context, sessionID),
    // The host syncs only the open transcript on route entry. Drawing a row
    // also needs that child's messages; the host coalesces and retains this
    // read, and the family observes its result through the native store.
    syncSubagentMessages: (sessionID) => void data.session.message.sync(sessionID).catch(() => void 0),
    shellList: (sessionID) =>
      data.shell.list(context.location).filter((shell) => shell.metadata.sessionID === sessionID),
    shellTail: (id) => shellTail(context, id),
    model: () => context.ui.model.current(),
    path: (directory) => context.ui.format.path(directory),
    route: () => {
      const current = context.ui.router.current()
      return current.type === "session" ? current.sessionID : undefined
    },
    open: (sessionID) => context.ui.router.navigate({ type: "session", sessionID }),
    selecting: () => Boolean(context.renderer.getSelection()?.getSelectedText()),
    openTab: (id) => setWantedTab(Option.some(id)),
    wantedTab,
    tookTab: () => setWantedTab(Option.none()),
    showShell: (sessionID, id) => void showShell(context, sessionID, id),
    // A kill or an interrupt that fails leaves the row as it was, which says so.
    killShell: (id) => void context.client.shell.kill({ id, location: context.location }).catch(() => {}),
    interrupt: (sessionID) => void context.client.session.interrupt({ sessionID }).catch(() => {}),
    cancelWake: (sessionID, id) => cancelWake(context, sessionID, id),
    jobs: (sessionID) => readJobs(context, sessionID),
    dock: (sessionID, ask, again) => readDock(context, sessionID, ask, again),
    killJob: (sessionID, id) => killJob(context, sessionID, id),
    showDetail: (title, message) => void context.ui.dialog.alert({ title, message }),
    notify: (message, tone) => context.ui.toast.show({ message, variant: tone }),
    // On the prompt the dock's keys sit between the prompt's (priority 1: a line below, its history) and the
    // session's (priority 0: the host's panel on Down), so Down reaches the dock only where the prompt declines it.
    // Holding the keys, the dock's mode rests every layer of the prompt's and the session's but the global ones, and its
    // layer sits above those (priority 110 over cmd/prime's 100), so its ctrl+o shows the landed units, not the detail.
    dockKeys: (layer) =>
      context.keymap.layer(() => {
        const shown = layer()
        if (shown.where === "prompt") return { priority: 0.5, commands: [...shown.keys] }
        return { mode: DOCK_MODE, priority: 110, commands: [...shown.keys] }
      }),
    holdKeys: (on) =>
      createEffect(() => {
        if (on()) onCleanup(context.keymap.mode.push(DOCK_MODE))
      }),
    onTyped: (typed) => {
      const key = (event: { readonly sequence: string; readonly ctrl: boolean; readonly meta: boolean }) => {
        if (!event.ctrl && !event.meta && [...event.sequence].length === 1 && event.sequence >= " " && event.sequence !== "\x7f") typed()
      }
      context.renderer.keyInput.on("keypress", key)
      context.renderer.keyInput.on("paste", typed)
      onCleanup(() => {
        context.renderer.keyInput.off("keypress", key)
        context.renderer.keyInput.off("paste", typed)
      })
    },
    shortcut: (commandID) => context.keymap.shortcuts(commandID)[0],
    leader: () => pendingLeader(context.keymap.pending()),
    Markdown: context.ui.Markdown,
    Code: context.ui.Code,
    Spinner: context.ui.Spinner,
  }
}
