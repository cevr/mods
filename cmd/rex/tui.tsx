// The Rex mod's TUI plugin: the composition root of the TUI half of
// @dotfiles/opencode-rex. It does two things in a Rex pane.
//
// It hands the pane to the family. The host's TUI sets the environment of
// the session it shows to its own (its pane's REX_SESSION and REX_BLOCK
// among it); the subagents of that session's family get none from it, so
// their shells ran in the server's environment and named whatever pane the
// server started in. This plugin hands them the same environment the host
// sends, when each appears and each time it starts to run again
// (`@dotfiles/opencode-rex/opencode/family`), so `rex-show` from a subagent
// draws beside the TUI that shows its family. A hand a server restart resets
// is tried again on the real timers until the server answers, and what still
// fails is one warning for the burst (`@dotfiles/opencode-rex/opencode/hand`),
// not one toast per subagent. Like the host, it does so only
// when the TUI runs on the server's machine: attached to another
// (`--server`), its pane means nothing there.
//
// It shows OpenCode's state in Rex's tab header and sidebar. It takes the
// terminal's program status from the host and writes one OSC 7501 record for
// the family on screen: working with what runs, blocked on a permission, a
// question or the owner's background questions (followed over the questions
// plugin's RPC), idle, or error
// (`@dotfiles/opencode-rex/opencode/state`). The record lives in the TUI's
// own terminal, so this holds attached to another machine too. A stop signal
// clears it at once, ahead of the teardown, and closing the plugin clears it
// and hands the program status back. Outside Rex nothing is written.
//
// It tells the terminal how to resume the TUI after a restart, in any
// terminal that gives it a token (OSC7577_TOKEN): `opencode -s <root>` for
// the session on screen, again on each switch, signed with the token, which
// it takes out of the environment its children inherit
// (`@dotfiles/opencode-rex/opencode/resume`). Quitting clears the record; a
// SIGTERM or SIGHUP (the terminal ending) leaves it. Attached to another
// machine's server, or with output that is no terminal, it reports nothing.
import { followAsked, keptView } from "@dotfiles/opencode-rex/opencode/asked"
import { membersOf } from "@dotfiles/opencode-rex/opencode/view"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { handFamily } from "@dotfiles/opencode-rex/opencode/family"
import { type Clock, fromClient } from "@dotfiles/opencode-rex/opencode/hand"
import { reportResume } from "@dotfiles/opencode-rex/opencode/resume"
import { reportState, seenOf } from "@dotfiles/opencode-rex/opencode/state"
import { TOKEN_VARIABLE } from "@dotfiles/opencode-rex/resume"
import { sessionVariables } from "@dotfiles/opencode-rex/pane"
import { inRex } from "@dotfiles/opencode-rex/state"
import { Plugin } from "@opencode/plugin/tui"
import { Option } from "effect"
import { createRoot } from "solid-js"

/** Whether this TUI was told to attach to a server elsewhere, as the host's `--server` (or `attach`) does. */
const attached = (argv: ReadonlyArray<string>) => argv.some((arg) => arg === "attach" || arg === "--server" || arg.startsWith("--server="))

/**
 * The signals that start OpenCode's teardown: OpenCode already listens for
 * both, so a listener here changes no default action.
 */
const STOP_SIGNALS = ["SIGTERM", "SIGINT"] as const

/** The real timers the hand-off retries on. */
const realClock: Clock = {
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

/** Hands the TUI's environment to each subagent of the family on screen; returns the stop of its retries. */
const handTheFamily = (context: Plugin.Context) => {
  const variables = sessionVariables(process.env)
  return handFamily(
    context.data,
    () => context.ui.router.current(),
    {
      environment: (sessionID) => fromClient(() => context.client.session.environment({ sessionID, variables })),
      warn: (title, message) => context.ui.toast.show({ title, message, variant: "warning" }),
    },
    realClock,
  )
}

/** Reports the family on screen to the pane's program status until the root is disposed; returns its stop-signal handler's removal. */
const showState = (context: Plugin.Context) => {
  const route = () => context.ui.router.current()
  const asked = followAsked(
    {
      open: (sessionIDs, signal) => context.client.rpc(QUESTIONS).open({ sessionIDs: [...sessionIDs] }, { location: context.location, signal }),
      listen: context.data.listen,
    },
    () => membersOf(context.data, route()),
  )
  const kept = keptView(context.data, route, asked)
  const reporter = reportState({
    rex: true,
    claim: () => context.ui.programStatus.claim(),
    seen: () => {
      const view = kept.view()
      return seenOf(
        view,
        Option.exists(Option.fromUndefinedOr(view.root), (root) => context.data.session.get(root.id)?.outcome === "failed"),
      )
    },
  })
  for (const signal of STOP_SIGNALS) process.on(signal, reporter.exit)
  return () => {
    for (const signal of STOP_SIGNALS) process.off(signal, reporter.exit)
    reporter.exit()
    kept.dispose()
  }
}

/** The signals that end the TUI with its terminal: the record stays, for the terminal to resume. The host turns SIGHUP into SIGTERM. */
const TERMINAL_ENDS = ["SIGTERM", "SIGHUP"] as const

/**
 * Reports how to resume the TUI (the root session on screen) to its terminal
 * with the terminal's token until the root is disposed; returns its signal
 * handlers' removal. The token is read once, taken out of the environment
 * the TUI's children inherit, and kept only in the reporter's closure.
 */
const reportResumable = (context: Plugin.Context, token: Option.Option<string>) => {
  const route = () => context.ui.router.current()
  const reporter = reportResume({
    token,
    sha256: (text) => new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    pid: process.pid,
    now: () => Date.now(),
    write: (report) => void process.stdout.write(report),
    root: () => Option.fromUndefinedOr(membersOf(context.data, route())[0]),
  })
  const ended = () => reporter.exit("signal")
  for (const signal of TERMINAL_ENDS) process.on(signal, ended)
  process.on("SIGCONT", reporter.again)
  return () => {
    for (const signal of TERMINAL_ENDS) process.off(signal, ended)
    process.off("SIGCONT", reporter.again)
    reporter.exit("user")
  }
}

/**
 * The terminal's resume token: the host hands it to TUI plugins (its plugin context, the fork's `resumeToken`, taken
 * out of the environment before children); an older host leaves it in the environment. Either way it is taken out of
 * this process's environment so nothing the TUI starts inherits it.
 */
const takeToken = (context: Plugin.Context): Option.Option<string> => {
  const token = Option.filter(
    Option.fromUndefinedOr(context.resumeToken ?? process.env[TOKEN_VARIABLE]),
    (value) => value !== "",
  )
  Reflect.deleteProperty(process.env, TOKEN_VARIABLE)
  return token
}

export default Plugin.define({
  id: "dotfiles-opencode.rex",
  setup(context) {
    const family = !attached(process.argv.slice(2))
    // A host without `ui.programStatus` (a fork older than the claim) keeps its own records.
    const state = inRex(process.env) && "programStatus" in context.ui
    // Attached to another machine's server, `opencode -s <id>` here would not bring it back; nor can a report reach a terminal through a pipe.
    const token = Option.filter(takeToken(context), () => family && process.stdout.isTTY === true)
    const resume = Option.isSome(token)
    if (!family && !state) return
    return createRoot((dispose) => {
      const stopHands = Option.map(Option.liftPredicate(context, () => family), handTheFamily)
      const stopState = Option.map(Option.liftPredicate(context, () => state), showState)
      const stopResume = Option.map(Option.liftPredicate(context, () => resume), (it) => reportResumable(it, token))
      return () => {
        Option.map(stopHands, (stop) => stop())
        Option.map(stopState, (stop) => stop())
        Option.map(stopResume, (stop) => stop())
        dispose()
      }
    })
  },
})
