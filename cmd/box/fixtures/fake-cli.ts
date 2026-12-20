// The fake instabox CLI and ssh on a PATH, for the real-host law and the prove commands' dry runs: fakeCli(root,
// boxPath) writes <root>/bin/instabox (fake-instabox.ts over <root>) and <root>/bin/ssh, an ssh that runs the command of
// `ssh -F <config> ... instabox-<box> '<command>'` (mods/box/cli/instabox.ts sshArgv) in <root>/boxes/<box>/home as a
// real ssh to the box would: a clean environment whose HOME is the box's home and whose PATH is boxPath (where the box
// finds bun and git), stdin and stdout passed through byte for byte. A box that is not there answers ssh's 255.
import { Effect, FileSystem, Path } from "effect"
import { quote } from "@dotfiles/opencode-box/cli/instabox"

/** The shim of `instabox`: the fake over root. */
const instaboxShim = (program: string, root: string) => `#!/bin/sh
exec bun ${quote(program)} ${quote(root)} "$@"
`

/** The fake ssh: the last argument is the command, the one before it the host (instabox-<box>). */
const sshShim = (root: string, boxPath: string) => `#!/bin/sh
host=""; command=""
for arg in "$@"; do host="$command"; command="$arg"; done
box="\${host#instabox-}"
home=${quote(root)}/boxes/"$box"/home
if [ -z "$box" ] || [ ! -d "$home" ]; then echo "fake ssh: \${host}: connection closed" >&2; exit 255; fi
exec /usr/bin/env -i HOME="$home" PATH=${quote(boxPath)} /bin/sh -c 'cd "$HOME" && eval "$1"' sh "$command"
`

/** Writes the two shims under root/bin and answers that directory, to put first on the home's PATH. */
export const fakeCli = Effect.fnUntraced(function* (root: string, boxPath: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = path.join(root, "bin")
  const program = yield* path.fromFileUrl(new URL("./fake-instabox.ts", import.meta.url))
  yield* fs.makeDirectory(path.join(root, "boxes"), { recursive: true })
  yield* fs.makeDirectory(bin, { recursive: true })
  yield* fs.writeFileString(path.join(bin, "instabox"), instaboxShim(program, root), { mode: 0o755 })
  yield* fs.writeFileString(path.join(bin, "ssh"), sshShim(root, boxPath), { mode: 0o755 })
  return bin
})
