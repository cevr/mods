/**
 * The Prime Agent look for the session screen: the composition root of
 * @dotfiles/opencode-prime. It builds the look's Host from OpenCode's plugin
 * context (`@dotfiles/opencode-prime/opencode/host`), lays the transcript out
 * (`rowGap`, from `@dotfiles/opencode-prime/detail`), fills the session
 * screen's slots with the look's components (`@dotfiles/opencode-prime/tui/*`)
 * and binds its keys. Built on the public plugin API only: slots, ui.layout,
 * ui.Markdown and the session data reads. Load it by path through the tui
 * config's `plugins`, and pair it with themes/prime.json.
 */
import { Plugin } from "@opencode/plugin/tui"
import { detailOf, nextLevel, rowGap, type Level } from "@dotfiles/opencode-prime/detail"
import { emphasisOn } from "@dotfiles/opencode-prime/emphasis"
import { live as leafPane } from "@dotfiles/opencode-prime/opencode/leaf-pane"
import { linksOn, OPEN_COMMAND, OPEN_KEY } from "@dotfiles/opencode-prime/links"
import { replyLinks } from "@dotfiles/opencode-prime/opencode/links"
import { LinkWatch } from "@dotfiles/opencode-prime/tui/links"
import { asks } from "@dotfiles/opencode-prime/opencode/asks"
import { goals } from "@dotfiles/opencode-prime/opencode/goal"
import { readUpstream } from "@dotfiles/opencode-prime/filestore/upstream"
import { builds } from "@dotfiles/opencode-prime/opencode/build"
import { host } from "@dotfiles/opencode-prime/opencode/host"
import { shellActivity } from "@dotfiles/opencode-prime/notice"
import { inboxOf, isWaiting, waitingPrompts } from "@dotfiles/opencode-prime/pending"
import { arrowMoves } from "@dotfiles/opencode-prime/subagent"
import { Compaction } from "@dotfiles/opencode-prime/tui/compaction"
import { Dock, GoalLine, HintLine, Queued, Splash, StartingNotice, TopBar, UpdateNotice, useFamily, Working } from "@dotfiles/opencode-prime/tui/chrome"
import { Completion, joinedNotice, markInActivity, Notice, StepEnd } from "@dotfiles/opencode-prime/tui/notice"
import { MapRow } from "@dotfiles/opencode-prime/tui/map"
import { GroupRow, ToolRow } from "@dotfiles/opencode-prime/tui/tools"
import { AssistantText, GUTTER, PinnedAsk, UserBand } from "@dotfiles/opencode-prime/tui/transcript"
import { ownerZone } from "@dotfiles/opencode-prime/turn-time"
import { Array as Arr, Option } from "effect"
import { createSignal } from "solid-js"

export default Plugin.define({
  id: "dotfiles-opencode.prime",
  setup(context) {
    const goal = goals(context)
    const build = builds(context, () => readUpstream())
    // Each session's prompts, read apart from its transcript window for the pinned ask (opencode/asks.ts).
    const prompts = asks(context)
    const h = host(context, goal.read, build, prompts)
    // Ctrl+O's level: each run of work one row at first (mods/prime/detail.ts); Prime's rows draw what it shows.
    const [level, setLevel] = createSignal<Level>("collapsed")
    const detail = () => detailOf(level())
    // The owner's time zone, for when each turn ended (mods/prime/turn-time.ts).
    const zone = ownerZone(context.options)
    // Chips and queue labels in replies (mods/prime/emphasis.ts), unless the option `emphasis` is false.
    const emphasis = emphasisOn(context.options)
    // Paths, commits and pull requests in replies open in Leaf beside the TUI's Rex pane (mods/prime/links.ts), unless the option `links` is false.
    const links = replyLinks(context, () => leafPane())
    const forMessage = Option.liftPredicate(links.forMessage, () => linksOn(context.options))
    // A prompt the runner has not taken draws nothing in the transcript (tui/transcript.tsx UserBand), so its row takes no gap either.
    const hidden = (messageID: string | undefined) => {
      const sessionID = h.route()
      return messageID !== undefined && sessionID !== undefined && isWaiting(inboxOf(h, sessionID), messageID)
    }
    // A shell's stop notice joined to the call group above it is that group's node, so it adds no blank row (tui/notice.tsx).
    const joined = (kind: string, messageID: Option.Option<string>) =>
      kind === "notice" && Option.exists(Option.all([Option.fromUndefinedOr(h.route()), messageID]), ([sessionID, message]) => joinedNotice(h, sessionID, message))

    // A notice right under a shell's notice that is a node of the call group above stands a blank row apart from that group.
    const afterJoined = (kind: string, messageID: Option.Option<string>) =>
      Number(
        kind === "notice" &&
          Option.exists(Option.all([Option.fromUndefinedOr(h.route()), messageID]), ([sessionID, message]) => {
            const messages = h.messages(sessionID)
            const at = messages.findIndex((each) => each.id === message)
            return Option.exists(Arr.get(messages, at - 1), (above) => joinedNotice(h, sessionID, above.id))
          }),
      )
    const countedInActivity = (message: Parameters<typeof shellActivity>[0]) => {
      const words = shellActivity(message)
      Option.map(Option.all([Option.fromUndefinedOr(words), Option.fromUndefinedOr(h.route())]), ([, sessionID]) => markInActivity(sessionID, message.id))
      return words
    }

    context.ui.layout({
      inset: 1,
      // The host's own rows (a program's notice, a `+ N commands` summary, an error) start where Prime's do (the fork's layout `gutter`).
      gutter: GUTTER,
      // A subagent's view opens on its prompt, as a session's does: the family's rows under it already list what the
      // Subagents picker would (the fork's layout `composer.subagentPicker`; Down gives the dock the keys).
      composer: { chrome: "rail", subagentPicker: "closed" },
      rowGap: (row) =>
        hidden(row.messageID) || joined(row.kind, Option.fromUndefinedOr(row.messageID)) ? 0 : Math.max(rowGap(row), afterJoined(row.kind, Option.fromUndefinedOr(row.messageID))),
      // Prime shows every tool call and thought on its own row; Ctrl+O's level is the host's activity fold.
      // At the low verbosity a shell's stop notice under the host's activity row joins it (`+ 2 commands, 1 shell
      // finished`), drawn as Prime's group's last node once the row opens (mods/prime/notice.ts `shellActivity`).
      // The host asks only when it would join, so a notice it gets words for is noted as drawn there: no member of
      // the notice run beside it (tui/shown.ts `markInActivity`).
      transcript: { grouping: "none", thinking: "show", fold: level, activityItem: countedInActivity },
    })

    context.ui.slot({
      append: "session.header",
      render: (input) => <TopBar host={h} sessionID={input.sessionID} />,
    })
    context.ui.slot({
      append: "session.transcript.start",
      render: (input) => <Splash host={h} sessionID={input.sessionID} />,
    })
    // Scrolled up, the prompt the top of the view answers sits pinned over it (the fork's overlay slot).
    context.ui.slot({
      append: "session.transcript.overlay",
      render: (input) => <PinnedAsk host={h} input={input} />,
    })
    // Which messages are on screen, for the open-link list (<leader>o).
    context.ui.slot({
      append: "session.transcript.overlay",
      render: (input) => <LinkWatch input={input} rows={links.rows} />,
    })
    context.ui.slot({
      replace: "session.message.user",
      render: (input) => <UserBand host={h} sessionID={input.sessionID} messageID={input.messageID} />,
    })
    // A thought is a node of its step's group, as its calls are (tui/tools.tsx).
    context.ui.slot({
      replace: "session.part.reasoning",
      render: (input) => <GroupRow host={h} {...input} detail={detail} />,
    })
    context.ui.slot({
      replace: "session.part.text",
      render: (input) => <AssistantText host={h} {...input} emphasis={emphasis} links={forMessage} />,
    })
    context.ui.slot({
      replace: "session.part.tool",
      render: (input) => <ToolRow host={h} {...input} detail={detail} />,
    })
    // Notices other programs put in the session fold as a run of work does: a run of them one line tallying them (tui/notice.tsx).
    context.ui.slot({
      replace: "session.message.notice",
      render: (input) => <Notice host={h} sessionID={input.sessionID} messageID={input.messageID} detail={detail} />,
    })
    context.ui.slot({
      replace: "session.message.completion",
      render: (input) => <Completion host={h} sessionID={input.sessionID} messageID={input.messageID} detail={detail} />,
    })
    // Prime closes a turn with no agent, model or duration line, only when it ended (in the owner's zone, the
    // option `zone`, and the host's when it differs); a step that ended badly draws its retry, interrupt or error
    // row first (tui/notice.tsx).
    context.ui.slot({
      replace: "session.message.assistant.footer",
      render: (input) => <StepEnd host={h} sessionID={input.sessionID} messageID={input.messageID} detail={detail} zone={zone} />,
    })
    // The transcript map (ctrl+x g) folds each turn to one line; Prime draws the line as its transcript draws the
    // turn, so the map reads as the transcript folded (tui/map.tsx).
    context.ui.slot({
      replace: "session.map.turn",
      render: (input) => <MapRow host={h} input={input} zone={zone} />,
    })
    // A compaction is one line below All, and the host's whole block (its summary) at All (tui/compaction.tsx).
    context.ui.slot({
      replace: "session.message.compaction",
      render: (input) => <Compaction host={h} sessionID={input.sessionID} messageID={input.messageID} detail={detail} emphasis={emphasis} />,
    })
    // The prompts the runner has not taken, steers and queued ones in one list, in place of the host's queued box (tui/chrome.tsx).
    context.ui.slot({
      replace: "session.composer.queued",
      render: (input) => <Queued host={h} sessionID={input.sessionID} />,
    })
    // Navigation hints on the left, the update notice on the right; no standing Ctrl+O hint (tui/chrome.tsx).
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <HintLine host={h} sessionID={input.sessionID} />,
    })
    // The goal line sits right above the composer while the session has a goal (tui/chrome.tsx).
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <GoalLine host={h} sessionID={input.sessionID} />,
    })
    // Prime's loader is the transcript's last row, straight under the newest output.
    context.ui.slot({
      append: "session.transcript.end",
      render: (input) => <Working host={h} sessionID={input.sessionID} />,
    })
    context.ui.slot({
      replace: "prompt.footer",
      render: (input) => <Dock host={h} sessionID={input.sessionID} />,
    })
    // On the home screen the update notice sits in the footer's status, beside the MCP count (the line above the composer holds it in a session).
    context.ui.slot({
      append: "home.footer.status",
      render: () => <UpdateNotice host={h} />,
    })
    // And beside it while the service or its plugins start (in a session the line above the composer says it).
    context.ui.slot({
      append: "home.footer.status",
      render: () => <StartingNotice host={h} />,
    })

    // The dock under the composer holds its tabs inline (tui/dock-nav.tsx): Down from the prompt gives it the keys, so
    // nothing here opens the host's background-work panel. The queue has no tab in it: the sidebar's Queue section shows it.

    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [
        {
          id: "prime.detail.cycle",
          title: "Cycle transcript detail",
          group: "Session",
          bind: "ctrl+o",
          run() {
            setLevel(nextLevel)
          },
        },
      ],
    }))
    // In the base mode, as the host's own leader commands are: a global <leader>o would make the leader (ctrl+x) a
    // prefix in every mode, so the question form's ctrl+x (dismiss) and any other mode's own ctrl+x never fire.
    context.keymap.layer(() => ({
      commands: [
        {
          id: OPEN_COMMAND,
          title: "Open a reply link in Leaf",
          group: "Session",
          bind: OPEN_KEY,
          run() {
            Option.map(Option.filter(Option.fromNullishOr(h.route()), () => linksOn(context.options)), links.pick)
          },
        },
      ],
    }))

    // In a subagent's view ↑ goes back to the parent (as Escape does there) and
    // ←/→ move to the other running subagents; with none running, ←/→ fall
    // through. While the dock holds the keys (Down), ←/→ switch its tabs.
    const family = useFamily(h, h.route)
    const go = (sessionID: string | undefined) => {
      if (!sessionID) return false
      h.open(sessionID)
    }
    // On the prompt, above its own history layer (priority 1): only while it is empty and, for ↑, no prompt waits to
    // be taken back (subagent.ts `arrowMoves`); a draft keeps the arrows, and ↑ walks its history.
    const moves = (key: "up" | "left" | "right") =>
      Option.exists(Option.fromNullishOr(h.route()), (sessionID) =>
        arrowMoves(key, {
          draft: Option.map(Option.fromNullishOr(context.renderer.currentFocusedEditor), (editor) => editor.plainText),
          waiting: waitingPrompts(inboxOf(h, sessionID)).length,
        }),
      )
    context.keymap.layer(() => ({
      priority: 2,
      enabled: family.child,
      commands: [
        {
          id: "prime.subagent.prompt.parent",
          title: "Go to parent session",
          group: "Session",
          bind: "up",
          run: () => moves("up") && go(family.parentID()),
        },
        {
          id: "prime.subagent.prompt.next",
          title: "Go to next subagent",
          group: "Session",
          bind: "right",
          run: () => moves("right") && go(family.step(1)),
        },
        {
          id: "prime.subagent.prompt.previous",
          title: "Go to previous subagent",
          group: "Session",
          bind: "left",
          run: () => moves("left") && go(family.step(-1)),
        },
      ],
    }))
    return () => {
      goal.stop()
      build.stop()
      prompts.stop()
    }
  },
})
