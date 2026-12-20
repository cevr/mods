// The REAL instabox under the prove's names, for cmd/box/prove.ts and prove-agy.ts: `bun named-instabox.ts <root>
// <instabox> <args...>`, run by the shim namedCli writes as <root>/bin/instabox. Every box name the plugin gives
// (box-<hex>) is mods-fix-<hex> at instabox, and back in what instabox answers (an ssh config: its Host line only);
// a create is the smallest size (2 vCPUs, 4096 MiB, whatever it asked) and deletes itself after 30 minutes whatever
// happens here. Every call is one JSON line in <root>/calls.log, as the fake writes it (its time, argv, exit code), in
// the plugin's names, so the prove counts creates and removes the way the law does.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Effect, Exit, FileSystem, Option, Path, Schema, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { quote } from "@dotfiles/opencode-box/cli/instabox"

/** The prove's prefix: every box it makes is named so, and only those are its own. */
export const PREFIX = "mods-fix-"
const SIZE: ReadonlyArray<readonly [string, string]> = [
  ["--vcpus", "2"],
  ["--mem-mib", "4096"],
]
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** box-<hex> as instabox knows it. */
export const toReal = (arg: string) => arg.replace(/^box-([0-9a-f]{8,})$/, `${PREFIX}$1`)
/** mods-fix-<hex> back as the plugin knows it, wherever it is in a text. */
export const toPlugin = (text: string) => text.replace(new RegExp(`${PREFIX}([0-9a-f]{8,})`, "g"), "box-$1")

/** A create's args at the prove's size and self-deletion; any other call's names mapped. */
export const realArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const mapped = args.map(toReal)
  if (mapped[0] !== "create") return mapped
  const sized = SIZE.map(([flag]) => flag)
  const kept = mapped.filter((arg, index) => !sized.includes(arg) && !sized.includes(mapped[index - 1] ?? "") && arg !== "--delete-after" && mapped[index - 1] !== "--delete-after")
  return [...kept, ...SIZE.flat(), "--delete-after", "30m"]
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const stdio = yield* Stdio.Stdio
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [root = "", instabox = "", ...args] = yield* stdio.args
  const real = realArgs(args)
  const ran = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(instabox, real, { stdin: "inherit", forceKillAfter: "5 seconds" }))
      const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)
      const [stdout, stderr, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: 3 })
      return { stdout, stderr, code: Number(code) }
    }),
  )
  /** An ssh config's Host lines only (its HostName is instabox's), any other answer whole. */
  const hostLine = (line: string) => Option.getOrElse(Option.map(Option.liftPredicate(line, (each) => /^\s*Host\s/.test(each)), toPlugin), () => line)
  const stdout = Option.getOrElse(
    Option.map(Option.liftPredicate(ran.stdout, () => real[0] === "ssh-config"), (config) => config.split("\n").map(hostLine).join("\n")),
    () => toPlugin(ran.stdout),
  )
  yield* fs.writeFileString(path.join(root, "calls.log"), json({ at: yield* Clock.currentTimeMillis, argv: args, exit: ran.code }) + "\n", { flag: "a" })
  yield* Stream.run(Stream.make(stdout), stdio.stdout({ endOnDone: false }))
  yield* Stream.run(Stream.make(toPlugin(ran.stderr)), stdio.stderr({ endOnDone: false }))
  return ran.code
})

/** The shim of `instabox`: this wrapper over root and the real CLI, signed in as the owner's home is (its HOME, no scratch XDG dirs). */
const shim = (program: string, root: string, instabox: string, home: string) => `#!/bin/sh
exec env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME HOME=${quote(home)} bun ${quote(program)} ${quote(root)} ${quote(instabox)} "$@"
`

/** The shim of `ssh`: the real one, with the home its keys and known hosts are under. */
const sshShim = (ssh: string, home: string) => `#!/bin/sh
exec env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME HOME=${quote(home)} ${quote(ssh)} "$@"
`

/**
 * Writes root/bin/instabox over the real instabox and root/bin/ssh over the real ssh (both with the real HOME, where
 * their sign-in and keys are; the scratch host's own HOME stays scratch) and answers root/bin, first on its PATH.
 */
export const namedCli = Effect.fnUntraced(function* (root: string, instabox: string, ssh: string, home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = path.join(root, "bin")
  const self = yield* path.fromFileUrl(new URL("./named-instabox.ts", import.meta.url))
  yield* fs.makeDirectory(bin, { recursive: true })
  yield* fs.writeFileString(path.join(bin, "instabox"), shim(self, root, instabox, home), { mode: 0o755 })
  yield* fs.writeFileString(path.join(bin, "ssh"), sshShim(ssh, home), { mode: 0o755 })
  return bin
})

if (import.meta.main)
  BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: (code) => Number(code), onFailure: () => 1 })),
  })
