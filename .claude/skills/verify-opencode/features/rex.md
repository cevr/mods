# Rex panes

In Rex, an agent shows its work in a pane beside the user's: `rex-show image FILE` draws a PNG, `rex-show md FILE` a Markdown page, and `rex-show tally TEXT` a line that is also the tab header's tally, all in the one pane labeled `showcase` that it splits off beside the caller's pane (or finds, keeping the oldest). A shell of a subagent draws beside the TUI that shows its family, and a shell whose session no TUI shows names no pane, so `rex-show` refuses it (exit 2) instead of drawing in another session's pane.

## Sub-features

- `rex-show`: `image`, `md` and `tally` draw in the session's showcase pane; a usage error or no pane exits 2, a failed Rex call 1.
- `rex-browse`: `rex-show browse URL` opens a live tab in a headless browser on the caller's host; its frames draw in the showcase, clicks, scrolls and keys in the pane reach the page, the header follows navigations, Ctrl-C (or `q` outside a field) quits and the browser goes with it.
- `rex-feed`: `rex-show feed [SESSION]` (also `open`, `sideshow`) runs the showcase as a Sideshow session's feed: the board (the post titled `Board`, its newest version) on top, as tall as its lines up to a third of the pane, a longer one cut with `… N more lines` and scrolled with `B` then `j`/`k` or the wheel over it, the timeline newest first with a dot on what came until the view shows it (picked or followed) and `vN` on a revised post, the picked post drawn by kind (Markdown, code, terminal and json as text, a diff side by side, Mermaid through Pele as a shot, images and html as pictures); `j`/`k`, arrows and clicks pick, `[`/`]` walk versions, `c` sends a comment as the user, `o` opens the post in the browser, `l` in leaf beside, `b` the board in the view, `B` the board's own scroll, `?` the keys, `q` quits. A spool write that keeps the feed (`rex-show tally`, the feed remembered or shown again) leaves the pane running: the tally shows in its header and Rex's tab, and the pick, version, half-typed comment, board scroll and dots stay; anything else shown (`image`, `md` without leaf, `url`, `browse`, `sim`, another feed) ends it, and back on the same feed the pane goes on from its kept state. Any call remembers the caller's own session as the feed; `url`, `browse` and `sim` then post their first shot to it and go back to it on `q`. `rex-show md` opens leaf beside when leaf is installed, `rex-show diff ARGS` runs `leaf diff ARGS` beside (exit 1 without leaf). Rex's tool is found by `$REX_BIN_DIR`, `PATH`, then the Rex Beta and Rex app bundles, else a clear error.
- `rex-showcase`: one showcase per session, split off beside the caller, made again when its viewer exited; never the caller's own pane.
- `rex-family`: each subagent of the family on screen gets the TUI's pane when it appears and each time it starts to run again.
- `rex-server`: the server drops `REX_SESSION` and `REX_BLOCK` it inherited, so a shell no TUI set names no pane.
- `rex-state`: in a Rex pane (`TERM_PROGRAM=rex` or a `REX_SESSION`) the TUI takes the terminal's program status from the host (`ui.programStatus.claim()`) and writes one OSC 7501 record for the family on screen: `working` with the running call (`shell: bun test`, `2 subagents`) or `thinking`, `blocked` on a permission or a question (a form, or the owner's background questions once nothing works), `error` when the root's last run failed, `idle`; titled with the root's title, at most four writes a second and only on a change, cleared at a stop signal and when the plugin closes. Outside Rex it writes nothing and the host keeps its own records.
- `rex-resume`: in any terminal that gives a resume token (`OSC7577_TOKEN`) the TUI tells it how to bring the TUI back (OSC 7577): `opencode -s <root>` for the session on screen, a bare `opencode` off one, again on each switch; signed with the token (the mac is SHA-256 of the body, `:`, the token), which it takes out of the environment its children inherit and never writes; `/exit` clears the record, a SIGTERM or SIGHUP keeps it; attached to another machine or writing to no terminal, nothing.

## How to get to it (user POV)

- An agent's shell, in a session a Rex pane's TUI shows, runs `rex-show image|md|tally …` (on `PATH` as `~/.local/bin/rex-show`).
- The user sees the `showcase` pane beside the TUI's, and the tally in Rex's tab header.

## Driving it with the world

- **Preconditions:** none.
- **States:** default (a picture, a page, a tally), refused (outside a pane, a usage error), error (a failing Rex tool). Loading and empty are `n/a`.
- **World suites:** none yet. Rex is an outside app with its own tool, which the world does not host, so a drive of this feature runs its real checks with --real: the command and the Rex adapter against a stand-in tool.
- **Code:** `mods/rex/`, `cmd/rex/`, `scenarios/rex-state.ts`, `tests/rex-state.test.ts`
- **Regression:** `mods/rex/memory/model.test.ts` (the showcase rule over interleaved calls), `mods/rex/pane.test.ts` (the pane's variables, the family's due rule), `mods/rex/opencode/family.test.ts` (the family the TUI hands its pane to), `mods/rex/frame.test.ts` (the pane's frame, the tally's OSC 7501 report), `cmd/rex/server.test.ts` (the server's seam), `mods/rex/live.test.ts` (a click lands in its cell's part of the page; SGR mouse reports and keys), `mods/rex/process/cdp.test.ts` (the DevTools client against a stand-in debugger), `cmd/rex/browse.test.ts` (the live tab's viewer over a stand-in tab), `mods/rex/state.test.ts` (the record of each state, the write rule), `mods/rex/opencode/resume.test.ts` (the resume report against the spec's own macs; the reporter: one report per command, a clear on a quit and none on a signal, nothing without a token), `mods/rex/opencode/state.test.ts` (the record of each view; the model over session events: exit always clears, nothing outside Rex, writes are spaced changes; the reporter over a stand-in claim), `mods/rex/timeline.test.ts` (rex-feed: the board, the timeline order and a post's versions as properties), `mods/rex/surface.test.ts` (rex-feed: the render of each surface kind, the side-by-side diff, what leaf is handed), `mods/rex/feedview.test.ts` (rex-feed: the pane's steps, keys, clicks, regions and tally; the domain of `mods/rex/feedview.ts`, its pane loop `mods/rex/feedpane.ts`), `cmd/rex/sideshow.test.ts` (rex-feed: the command, the caller and the viewer over a memory Sideshow; a live view's entry and its way back), `cmd/rex/feed-pty.test.ts` (rex-feed: `rex-show view` in a real pty over a stand-in Sideshow: a post on top, the board's newest version, `[`, `c`, `q`), `mods/rex/process/rex.test.ts` (where Rex's tool is found). Adapters: `mods/rex/process/diagrams.ts` (Pele), `mods/rex/process/opener.ts` (`open`/`xdg-open`), `mods/rex/process/sideshow.ts` (posts, versions, comments, uploads).

1. **Show.** Run `cmd/rex/show.test.ts`: from a caller's pane, one showcase splits off beside it and the viewer is told the spool; outside a pane the command exits 2.
2. **Rex's tool.** Run `mods/rex/process/rex.test.ts`: each call names the session, a split asks for the showcase beside the caller, a failing tool is a failure with what it said.

## Driving it with real OpenCode

- **Real:** `cmd/rex/show.test.ts`, `mods/rex/process/rex.test.ts`, `tests/rex-state.test.ts` (real TUIs in ptys, believing they are in a Rex pane: blocked on a question, working with the command, idle, cleared on exit; resume per session with macs that verify, cleared by the /exit command, kept on SIGTERM, none without a token, the token never in any output; needs a fork with ui.programStatus.claim)

1. **In Rex.** Only in a Rex pane on the owner's Mac or the workbox, never his own session: open a pane with a TUI on the verify root, and have it run `verify: call bash {"command":"rex-show tally 'verify tally' --state working"}`. A pane labeled `showcase` opens beside it, and the tab header reads `verify tally`.
2. **Picture.** `verify: call bash {"command":"rex-show image notes.png"}` with a PNG in the root: the showcase draws it, the tally's line above.
3. **Outside.** `verify: call bash {"command":"env -u REX_SESSION -u REX_BLOCK rex-show tally x"}`: exit 2, nothing drawn.
4. **State.** In that pane, `rex block call -s "$REX_SESSION" -b "$REX_BLOCK" program_status` (from another shell of the same session) shows one `opencode` record: `working` with the running call during a turn, `idle` after it, and none once the TUI quits.
5. **Proof.** A screenshot of the pane and the command's output into `$EVIDENCE/rex/`.

## Gotchas

- rex-show names a pane by `REX_SESSION` and `REX_BLOCK` together: one alone is no pane. A reply link's Leaf needs only `REX_BLOCK` (Rex 1.0 sets no `REX_SESSION`; its tool takes the block's id as the session).
- A TUI attached to another machine's server (`--server`) hands no pane: its pane means nothing there.
- In Rex, OpenCode's own tab strip stays off with `tabs.mode` `"auto"` (a pane already holds one session).
