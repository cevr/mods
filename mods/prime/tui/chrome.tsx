// The frame around the transcript in the Prime look: a one-line top bar, a
// text splash, the hint line (with the update notice) and the goal line
// above the editor, and
// the tray, rule, dock line (subagents, jobs with the running shells, wakes; drawn only while one
// is active) and a live row per subagent under it. The words are
// chrome.ts's; this file draws them.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { pendingIn } from "@dotfiles/opencode-model-next/pending"
import { isLive as isPaneWorkerLive } from "@dotfiles/opencode-pane-agent/worker"
import type { BoxRenderable, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Boolean as Bool, Option } from "effect"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor } from "solid-js"
import {
  cost,
  dockShown,
  plural,
  splashAgent,
  splashModel,
} from "../chrome.ts"
import { type HintLeft, hintRow, type Run, runsText, trayRow } from "../composer-rows.ts"
import { inboxOf, loader, loaderWord, queuedRow, SEND_COMMAND, sendHint, waitingPrompts } from "../pending.ts"
import { elapsed } from "../clock.ts"
import { GOAL_LINGER_MS, goalLine, goalShown, type Goal } from "../goal.ts"
import { startingLine } from "../starting.ts"
import { dockSegments, jobRows, jobsOf, runningRows } from "../jobs.ts"
import { type HintMove, neighbour, othersWorking, subagentOrder, topTitle } from "../subagent.ts"
import { UPDATE_LEAD, UPDATE_REST, upstreamNotice } from "../update.ts"
import { AUTOMATIONS_TAB } from "../wakes.ts"
import { markText, type Piece, type TabCounts, tabLine } from "../tabline.ts"
import { useNow } from "./clock.ts"
import { useWorking, working } from "./family.ts"
import type { Host } from "./host.ts"
import { HOME_TAB } from "../dock.ts"
import { HintText } from "./dock.tsx"
import { useWidth } from "./panel.tsx"
import { shellsOf } from "./jobs.tsx"
import { Words } from "./words.tsx"
import { DockBody, useDockNav } from "./dock-nav.tsx"
import { SubagentRows } from "./live.tsx"
import { toneColor } from "./tone.ts"
import { GUTTER } from "./transcript.tsx"

/**
 * Where a session sits among its subagents: whether it is one, its parent,
 * and the subagent ←/→ moves to. Plain reads, so a keymap can use them
 * outside a component; reactive inside one. How many others run is
 * family.ts `useOthers`, a memo.
 */
export function useFamily(host: Host, sessionID: () => string | undefined) {
  const parentID = () => {
    const id = sessionID()
    return (id ? host.session(id)?.parentID : undefined) ?? undefined
  }
  // Working as the host's live state says, as its row reads it: one waiting on its own running shell or subagent counts.
  const running = () => {
    const id = sessionID()
    return id ? working(host, id) : () => false
  }
  const order = () => {
    const id = sessionID()
    return id ? subagentOrder(host.sessions(), id) : []
  }
  return {
    parentID,
    child: () => parentID() !== undefined,
    step: (by: 1 | -1) => {
      const id = sessionID()
      return id ? neighbour(order(), id, by, running()) : undefined
    },
  }
}

/**
 * A run of text a click acts on: brighter while the pointer is over it, the
 * same cells either way, its words after `lead` (a tab's glyph) underlined
 * while `on` (the dock's caret on its tab). A drag that selected text is a
 * copy, not a click.
 */
function Pressable(props: { host: Host; lead: string; text: string; fg: RGBA; on: boolean; shrink: number; press: () => void }) {
  const [hover, setHover] = createSignal(false)
  const fg = () => {
    if (hover()) return props.host.theme().text.base
    return props.fg
  }
  return (
    <box
      flexShrink={props.shrink}
      onMouseOver={() => setHover(true)}
      onMouseOut={() => setHover(false)}
      onMouseUp={() => {
        if (!props.host.selecting()) props.press()
      }}
    >
      <text wrapMode="none" truncate fg={fg()}>
        <span style={{ fg: fg() }}>{props.lead}</span>
        <Words text={props.text} fg={fg()} on={props.on} />
      </text>
    </box>
  )
}

export function TopBar(props: { host: Host; sessionID: string }) {
  // A subagent's title reads behind its parent's, which a click goes back to.
  const parent = createMemo(() =>
    // A grandchild's goes to its own parent, the subagent above it, not the session at the top.
    Option.flatMap(Option.fromNullishOr(props.host.session(props.sessionID)?.parentID), (id) => Option.fromNullishOr(props.host.session(id))),
  )
  const title = createMemo(() => topTitle(props.host.session(props.sessionID), Option.getOrUndefined(parent())))
  const spent = createMemo(() => cost(props.host.cost(props.sessionID)))
  return (
    <box height={1} flexShrink={0} flexDirection="row" justifyContent="center">
      <Show when={title().parent}>
        {(parentTitle) => (
          <>
            <Pressable
              host={props.host}
              lead=""
              text={parentTitle()}
              fg={props.host.theme().text.muted}
              on={false}
              shrink={1}
              press={() => {
                const shown = parent()
                if (Option.isSome(shown)) props.host.open(shown.value.id)
              }}
            />
            <text wrapMode="none" flexShrink={0} fg={props.host.theme().text.muted}>
              {" › "}
            </text>
          </>
        )}
      </Show>
      <text wrapMode="none" truncate fg={props.host.theme().text.base}>
        {title().title}
        <span style={{ fg: props.host.theme().text.faint }}>
          {"  "}
          {spent()}
        </span>
      </text>
    </box>
  )
}

export function Splash(props: { host: Host; sessionID: string }) {
  const theme = () => props.host.theme()
  const session = createMemo(() => props.host.session(props.sessionID))
  const cwd = createMemo(() => {
    const directory = session()?.location?.directory
    return directory ? props.host.path(directory) : ""
  })
  // A subagent runs its own agent and model, not the prompt's.
  const agent = createMemo(() => splashAgent(session()))
  const model = createMemo(() => splashModel(session(), props.host.model()))
  const line = (label: string, value: string) => (
    <text wrapMode="none" truncate fg={theme().text.base}>
      <span style={{ fg: theme().text.muted }}>{label} </span>
      {value}
    </text>
  )
  return (
    <box flexDirection="column" flexShrink={0} paddingLeft={GUTTER} marginTop={1}>
      {line("opencode", `v${props.host.version()}`)}
      <Show when={agent()}>{(name) => line("agent", name())}</Show>
      {line("model", model())}
      {line("cwd", cwd())}
    </box>
  )
}

/**
 * The line above the composer: while a turn runs with a prompt waiting, the
 * key that interrupts it and sends (pending.ts `sendHint`) on the left; the
 * update notice on the right. The way to move among a family's sessions sits
 * under the composer, on the dock's first line (`Dock`), in a session and in
 * a subagent alike. It keeps its row while both are empty, so the composer
 * never jumps.
 */
export function HintLine(props: { host: Host; sessionID: string }) {
  const theme = () => props.host.theme()
  const now = useNow(() => Option.isSome(props.host.starting()))
  // While a leader chord waits for its next key, that takes the hint's place, until the chord completes, is
  // cancelled or times out; while the service or its plugins start, that does: a prompt sent then waits for it.
  const left = createMemo(
    (): HintLeft =>
      Option.match(props.host.leader(), {
        onSome: (keys) => ({ kind: "leader", keys }),
        onNone: () =>
          Bool.match(Option.isSome(props.host.starting()), {
            onTrue: () => ({ kind: "starting", line: startingLine(props.host.starting(), now()) }),
            onFalse: () => ({
              kind: "send",
              hint: sendHint({
                shortcut: props.host.shortcut(SEND_COMMAND),
                running: props.host.status(props.sessionID) === "running",
                waiting: waitingPrompts(inboxOf(props.host, props.sessionID)).length,
              }),
            }),
          }),
      }),
  )
  const { width, measure } = useWidth()
  // Fitted to its own width (../composer-rows.ts `hintRow`): short forms, then whole segments dropped, never a cut.
  const row = createMemo(() =>
    hintRow(width(), { left: left(), update: props.host.update(), upstream: Option.fromNullishOr(upstreamNotice(props.host.upstream(), props.host.installed())) }),
  )
  // A lead reads brighter: a leader's keys in the accent, a notice's lead muted, the rest faint.
  const runs = (shown: ReadonlyArray<Run>, lead: RGBA) => (
    <For each={shown}>{(run) => <span style={{ fg: Bool.match(run.tone === "lead", { onTrue: () => lead, onFalse: () => theme().text.faint }) }}>{run.text}</span>}</For>
  )
  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      gap={2}
      height={1}
      marginTop={1}
      flexShrink={0}
      onSizeChange={measure}
    >
      <Show
        when={left().kind === "starting"}
        fallback={
          // opentui before 0.9 never painted a text's own left padding: these cells only reserved room on the right.
          <text wrapMode="none" flexShrink={0} fg={theme().text.faint} paddingRight={GUTTER}>
            {runs(row().left, theme().hue.accent[300])}
          </text>
        }
      >
        <box paddingLeft={GUTTER} flexShrink={0}>
          <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>
            {runs(row().left, theme().text.muted)}
          </text>
        </box>
      </Show>
      <Show when={row().right.length > 0}>
        <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>
          {runs(row().right, theme().text.muted)}
        </text>
      </Show>
    </box>
  )
}

/**
 * `server starting · 42s · a prompt sent now waits for it` while the TUI waits for its service, then
 * `plugins starting · …` while the location's plugins activate (starting.ts): the lead muted, the rest faint, the
 * time ticking each second. Nothing for a wait under STARTING_SHOWN_AFTER_MS, nor once it is over.
 */
export function StartingNotice(props: { host: Host }) {
  const theme = () => props.host.theme()
  const now = useNow(() => Option.isSome(props.host.starting()))
  const line = createMemo(() => startingLine(props.host.starting(), now()))
  return (
    <Show when={Option.getOrUndefined(line())}>
      {(shown) => (
        <text wrapMode="none" truncate fg={theme().text.faint}>
          <span style={{ fg: theme().text.muted }}>{shown().lead}</span>
          {shown().rest}
        </text>
      )}
    </Show>
  )
}

/**
 * The session's goal while it shows (goal.ts `goalShown`): a met goal is
 * dropped once its moment passes, by a timer set for that moment.
 */
function useGoal(host: Host, sessionID: () => string | undefined): Accessor<Goal | undefined> {
  const [now, setNow] = createSignal(TuiClock.now())
  const goal = createMemo(() => {
    const id = sessionID()
    return id ? host.goal(id) : undefined
  })
  createEffect(() => {
    const current = goal()
    if (current?.status !== "complete") return
    const left = current.updatedAt + GOAL_LINGER_MS - TuiClock.now()
    if (left <= 0) return setNow(TuiClock.now())
    onCleanup(TuiClock.once(left, () => setNow(TuiClock.now())))
  })
  return createMemo(() => {
    const current = goal()
    return goalShown(current, now()) ? current : undefined
  })
}

/**
 * `update available · restart to update` while this TUI runs an older build
 * than its service, then `upstream +12` (` · merge blocked`) while upstream
 * OpenCode has commits the installed build lacks (update.ts). Quiet: each
 * lead muted, the rest faint, no toast. Nothing while neither holds. The
 * right end of the line above the composer holds it in a session
 * (`HintLine`), the home footer's status on the home screen.
 */
export function UpdateNotice(props: { host: Host }) {
  const theme = () => props.host.theme()
  const upstream = createMemo(() => upstreamNotice(props.host.upstream(), props.host.installed()))
  return (
    <Show when={props.host.update() || upstream()}>
      <text wrapMode="none" truncate fg={theme().text.faint}>
        <Show when={props.host.update()}>
          <span style={{ fg: theme().text.muted }}>{UPDATE_LEAD}</span>
          {UPDATE_REST}
        </Show>
        <Show when={upstream()}>
          {(shown) => (
            <>
              {props.host.update() ? DOCK_SEP : ""}
              <span style={{ fg: theme().text.muted }}>{shown().lead}</span>
              {shown().rest}
            </>
          )}
        </Show>
      </text>
    </Show>
  )
}

const DOCK_SEP = "  ·  "

export function Dock(props: { host: Host; sessionID?: string }) {
  const theme = () => props.host.theme()
  // A switch queued for the session (mods/model-next, in its metadata) shows beside the model until it applies.
  const queuedNext = () =>
    Option.map(
      Option.flatMap(Option.flatMap(Option.fromNullishOr(props.sessionID), (id) => Option.fromNullishOr(props.host.session(id))), pendingIn),
      (queued) => ({ providerID: queued.model.providerID, modelID: queued.model.id, variant: queued.model.variant }),
    )
  // A subagent waiting on a shell or subagent of its own that still runs is idle to the host but counts, as its row does.
  const busy = useWorking(props.host, () => Option.fromNullishOr(props.sessionID))
  const paneWorkers = props.host.paneAgents(() => Option.fromNullishOr(props.sessionID))
  // The count is the family's, in a session and in each of its subagents alike, as the rows under it are: the dock
  // keeps its height as the view moves between them, so the composer above it stays put.
  const subagents = createMemo(() => busy().length + paneWorkers().filter((worker) => isPaneWorkerLive(worker.state)).length)
  // The ones ←/→ reach from here: in a session all of them, in a subagent the others.
  const others = createMemo(() => othersWorking(busy(), props.sessionID ?? "", () => true))
  // A subagent's view keeps the session's layout: its way back and across, and its family's rows, sit where a session's way down and rows do.
  const child = createMemo(() => Boolean(props.sessionID && props.host.session(props.sessionID)?.parentID))
  // Where a click on the hint goes: the parent, as ↑ and Escape do there, or the subagent ← / → moves to; in a
  // session, what ↓ does there (the caret on the dock's Subagents tab).
  const family = useFamily(props.host, () => props.sessionID)
  const move = (to: HintMove) => {
    if (to === "subagents") return props.host.openTab(HOME_TAB)
    const target = { parent: family.parentID, previous: () => family.step(-1), next: () => family.step(1) }[to]()
    if (target) props.host.open(target)
  }
  const wakes = props.host.wakes(() => props.sessionID)
  // The session's jobs and shells, one list (../jobs.ts `jobRows`): the job item counts its running rows, and its tab
  // lists them all.
  const jobReading = props.host.jobs(() => Option.fromNullishOr(props.sessionID))
  const rows = createMemo(() => jobRows(jobsOf(jobReading()), Option.match(Option.fromNullishOr(props.sessionID), { onNone: () => [], onSome: (id) => shellsOf(props.host, id) })))
  const jobs = createMemo(() => runningRows(rows()))
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  // The session's pending automations and unread notices, as the reading gives them (none before the first).
  const reading = createMemo(() => Option.fromNullishOr(wakes()))
  const automations = createMemo(() => Option.match(reading(), { onNone: () => [], onSome: (shown) => shown.entries }))
  const notices = createMemo(() => Option.match(reading(), { onNone: () => 0, onSome: (shown) => shown.notices }))
  // The count line shows only while something is active (chrome.ts `dockShown`), read from the same live values it draws.
  const segments = (focused: boolean) =>
    dockSegments({
      subagents: subagents(),
      rows: rows(),
      wakes: Option.toArray(Option.map(Option.liftPredicate(automations().length, (count) => count > 0), (count) => ({ tab: AUTOMATIONS_TAB, text: plural(count, "automation") }))),
      shown: shown(),
      focused,
    })
  const shown = createMemo(() =>
    dockShown({
      subagents: subagents(),
      jobs: jobs(),
      automations: automations().length,
      notices: notices(),
    }),
  )
  // The tray's row at its own width: the way to move, the model and the usage (../composer-rows.ts `trayRow`).
  const trayWidth = useWidth()
  const tray = createMemo(() =>
    trayRow(trayWidth.width(), {
      model: Option.fromNullishOr(props.host.model()),
      queued: queuedNext(),
      usage: Option.flatMap(Option.fromNullishOr(props.sessionID), (id) => Option.fromNullishOr(props.host.usage(id))),
      child: child(),
      others: others(),
      counted: shown() && subagents() > 0,
    }),
  )
  // Each count is a tab of the dock, and a click on it gives the dock the keys there (Pressable, brighter under the
  // pointer), as Down from the prompt and ←/→ do.
  const nav = useDockNav(props.host, {
    sessionID: () => Option.fromNullishOr(props.sessionID),
    wakeRows: () => wakes()?.entries.length ?? 0,
    jobs: jobReading,
    // The tabs are the line's items (../jobs.ts `dockSegments`): a tab the line names, an item that opens one.
    tabs: (focused) => segments(focused).map((segment) => segment.tab),
  })
  /** Whether the caret is on the tab line, on `tab`: the one tab whose label is underlined, in its own colour. */
  const caretOn = (tab: string) => nav.state().focus.at === "tabs" && nav.state().tab === tab
  // The jobs' count: the running rows; while the dock holds the keys, `0 jobs` for a tab of ended ones only (../jobs.ts).
  const jobCount = createMemo(() => Option.liftPredicate(jobs(), (count) => count > 0 || (nav.focused() && rows().length > 0)))
  // The line at the row's own width: full words while they fit, short ones next, a window of counts that follows the caret's tab.
  const counts = createMemo((): TabCounts => ({ subagents: subagents(), jobs: jobCount(), automations: automations().length, notices: notices() }))
  const line = createMemo(() => tabLine(counts(), measured() ?? terminal().width - 2, nav.state().tab))
  /** One piece of the line, drawn: a tab's count (a click opens it), the notices' count, a separator, or a cut edge's arrow. */
  const piece = (drawn: Piece) => {
    if (drawn.kind === "tab")
      return <Pressable host={props.host} lead={drawn.lead} text={drawn.text} fg={toneColor(theme(), drawn.tone)} on={caretOn(drawn.tab)} shrink={0} press={() => props.host.openTab(drawn.tab)} />
    if (drawn.kind === "notice") return <text wrapMode="none" flexShrink={0} fg={toneColor(theme(), drawn.tone)}>{drawn.text}</text>
    if (drawn.kind === "mark") return <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>{markText(drawn.side)}</text>
    return <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>{drawn.text}</text>
  }
  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1}>
      {/* Right under the composer: the way to move (in a session down to its subagents, in a subagent back to its parent and across), then the model and usage at the right. */}
      {/* Fitted to its own width (../composer-rows.ts `trayRow`): short forms, then whole segments dropped, never a cut. */}
      <box
        flexDirection="row"
        height={1}
        gap={2}
        onSizeChange={trayWidth.measure}
      >
        {/* A click on the way back or on an arrow across moves as its key does. */}
        <box flexDirection="row" flexShrink={0}>
          <For each={tray().left}>
            {(part) => (
              <Show
                when={part.move}
                fallback={
                  <text wrapMode="none" fg={theme().text.faint} flexShrink={0}>
                    {part.text}
                  </text>
                }
              >
                {(to) => <Pressable host={props.host} lead="" text={part.text} fg={theme().text.faint} on={false} shrink={0} press={() => move(to())} />}
              </Show>
            )}
          </For>
        </box>
        <box flexGrow={1} />
        <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>
          {runsText(tray().right)}
        </text>
      </box>
      <box height={1} border={["top"]} borderColor={theme().border.base} />
      <Show when={shown() || nav.focused()}>
      <box
        flexDirection="row"
        height={1}
        onSizeChange={function (this: BoxRenderable) {
          const value = this.width
          queueMicrotask(() => setMeasured(value))
        }}
      >
        {/* Every count in the line's one order: a tab whose label is underlined while the caret is on it, or the arrow
            at the edge a narrow line cut it at. The hints take what the counts leave, never a cell of one. */}
        <For each={line().pieces}>{(drawn) => piece(drawn)}</For>
        <box flexGrow={1} flexShrink={1} />
        <Show when={nav.tabLineHints().length > 0 && line().room > 0}>
          <HintText host={props.host} cells={nav.tabLineHints()} />
        </Show>
      </box>
      </Show>
      {/* A row per unit the family's subagents work under the count, sidebar open or closed; inside a subagent the
          unit of the one shown is marked. While the dock holds the keys on another tab, that tab's rows show in their
          place; the unit rows stay mounted, so the caret knows them. The rows take the lines of the tallest tab
          (rows.ts `dockHeight`), whichever shows and whether the dock holds the keys or not, so moving through the tabs
          moves nothing above; they all show while the dock line does, and in a subagent's view its own unit's row stays. */}
      <Show when={props.sessionID}>
        {(id) => (
          <box flexDirection="column" flexShrink={0} minHeight={nav.height()}>
            <box flexDirection="column" flexShrink={0} visible={nav.body() === HOME_TAB}>
              <SubagentRows host={props.host} sessionID={id()} child={child()} lined={shown() || nav.focused()} caret={nav.subagentCaret} />
            </box>
            <DockBody host={props.host} sessionID={id()} nav={nav} />
          </box>
        )}
      </Show>
    </box>
  )
}

/**
 * The goal line right above the composer while the session has a goal, in
 * its state's colour (goal.ts): what it is after, the rounds sent and the
 * commands that pause, resume or cancel it. Nothing without a goal.
 */
export function GoalLine(props: { host: Host; sessionID: string }) {
  const theme = () => props.host.theme()
  const goal = useGoal(props.host, () => props.sessionID)
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  const line = createMemo(() => {
    const shown = goal()
    return shown ? goalLine(shown, (measured() ?? terminal().width - 2) - GUTTER) : undefined
  })
  return (
    <Show when={line()}>
      {(shown) => (
        <box
          flexDirection="row"
          flexShrink={0}
          paddingLeft={GUTTER}
          onSizeChange={function (this: BoxRenderable) {
            const value = this.width
            queueMicrotask(() => setMeasured(value))
          }}
        >
          <text wrapMode="none" truncate fg={theme().text.faint}>
            <span style={{ fg: toneColor(theme(), shown().tone) }}>{shown().lead}</span>
            <span style={{ fg: shown().tone === "muted" ? theme().text.muted : theme().text.base }}>{shown().body}</span>
            {shown().rest}
          </text>
        </box>
      )}
    </Show>
  )
}

/**
 * Above the composer, in place of the host's queued box, one row per prompt
 * waiting behind the turn the runner is busy on (a prompt sent to an idle
 * session is none), steers and queued prompts in one list, oldest
 * first (`◌ queued · Also update the docs.`, `◌ after the turn · …`,
 * pending.ts): the prompt leaves the transcript until the runner takes it,
 * and its row goes the moment it does. A click offers that kind's actions
 * (`pendingActions`). Nothing while none waits.
 */
export function Queued(props: { host: Host; sessionID: string }) {
  const theme = () => props.host.theme()
  const prompts = createMemo(() => waitingPrompts(inboxOf(props.host, props.sessionID)))
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  return (
    <Show when={prompts().length > 0}>
      <box
        flexDirection="column"
        flexShrink={0}
        marginTop={1}
        paddingLeft={GUTTER}
        onSizeChange={function (this: BoxRenderable) {
          const value = this.width
          queueMicrotask(() => setMeasured(value))
        }}
      >
        <For each={prompts()}>
          {(prompt) => {
            const [hover, setHover] = createSignal(false)
            return (
              <box
                height={1}
                onMouseOver={() => setHover(true)}
                onMouseOut={() => setHover(false)}
                onMouseUp={() => {
                  if (!props.host.selecting()) props.host.openPending(props.sessionID, prompt)
                }}
              >
                <text wrapMode="none" truncate fg={hover() ? theme().text.base : theme().text.muted}>
                  {queuedRow(prompt, (measured() ?? terminal().width - 2) - GUTTER)}
                </text>
              </box>
            )
          }}
        </For>
      </box>
    </Show>
  )
}

/**
 * While a turn runs: a blank row, then the host's spinner in the primary
 * accent (Prime #7c6faf), turning with every other spinner on screen, and
 * `Executing · 13s` (Prime's loader row; `Thinking · 13s` while the model
 * writes a thought), timed as pending.ts `loader` says.
 * While the run compacts it draws nothing: the compaction's own row spins and
 * counts (`Automatic compaction · 4s`).
 */
export function Working(props: { host: Host; sessionID: string }) {
  const running = createMemo(() => props.host.status(props.sessionID) === "running")
  const shown = createMemo(() => loader(props.host.messages(props.sessionID), props.host.pending(props.sessionID)))
  // The time counts on the shared clock, which ticks only while the turn runs.
  const now = useNow(running)
  const [seen, setSeen] = createSignal(TuiClock.now())
  createEffect(() => {
    if (running()) setSeen(TuiClock.now())
  })
  return (
    <Show when={running() ? shown() : undefined}>
      {(loader) => (
        <box paddingLeft={GUTTER} marginTop={1} flexShrink={0} flexDirection="row" gap={1}>
          <props.host.Spinner color={props.host.theme().hue.accent[300]} />
          <text wrapMode="none" fg={props.host.theme().text.muted}>
            {loaderWord(loader())} · {elapsed(now() - (loader().since ?? seen()))}
          </text>
        </box>
      )}
    </Show>
  )
}
