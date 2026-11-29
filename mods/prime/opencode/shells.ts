// The dock's Shells tab reads (tui/host.ts shellTail, showShell): a command's
// output tail, for its row's last line, and Enter's view of its output in the
// host's alert dialog, read fresh from the host's shell routes each time.
import type { Plugin } from "@opencode/plugin/tui"
import { shellTitle } from "../shells.ts"

/** How many bytes of each command's output a row reads for its last line. */
const TAIL_BYTES = 4096
/** How many bytes the output view shows. */
const VIEW_BYTES = 16_384

async function tail(context: Plugin.Context, id: string, bytes: number) {
  const location = context.location
  const end = await context.client.shell.output({ id, location, cursor: Number.MAX_SAFE_INTEGER })
  const page = await context.client.shell.output({
    id,
    location,
    cursor: Math.max(0, end.data.size - bytes),
    limit: bytes,
  })
  return { output: page.data.output, cut: end.data.size > bytes }
}

/** The tail of a command's output a row reads its last line from; empty when it does not read. */
export const shellTail = (context: Plugin.Context, id: string): Promise<string> =>
  tail(context, id, TAIL_BYTES).then(
    (read) => read.output,
    () => "",
  )

/** Shows the session's command `id`'s output, its last VIEW_BYTES, in the host's alert dialog. */
export async function showShell(context: Plugin.Context, sessionID: string, id: string): Promise<void> {
  const shell = context.data.shell.list(context.location).find((each) => each.id === id && each.metadata.sessionID === sessionID)
  if (!shell) return
  const read = await tail(context, id, VIEW_BYTES).catch(() => undefined)
  const body = read === undefined ? "Its output is no longer available." : read.output.trimEnd() || "(no output yet)"
  await context.ui.dialog.alert({
    title: `${shellTitle(shell)} · ${shell.id}`,
    message: read?.cut ? `…\n${body}` : body,
  })
}
