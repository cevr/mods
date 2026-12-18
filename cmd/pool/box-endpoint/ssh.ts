// The real ssh seams of the box endpoint (mods/box/endpoint.ts Keys, Tunnel) and the instabox exec they need, over
// the instabox CLI and OpenSSH: no macOS-only call, so a Linux home runs them too.
//
// instabox's ssh gateway refuses remote forwards, so the forward rides a second connection: a direct-tcpip channel
// through the gateway (`ssh -W 127.0.0.1:22`) to the box's own sshd, signed in with a key the home made for this box,
// holding `-R 127.0.0.1:<boxPort>:127.0.0.1:<homePort>`. Its remote command reads the home's end of a pipe, so the
// connection ends when the home process ends, whatever way it ends (EndpointDiesWithHome).
import { Effect, Exit, FileSystem, Match, Option, Path, Schedule, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { BoxFailed } from "@dotfiles/opencode-box/service"
import { type BoxKey, type BoxRequest, type BoxSees, type Keys, TOKEN_FILE, type Tunnel } from "@dotfiles/opencode-box/endpoint"
import { GRANT_CHECK_PATH } from "@dotfiles/opencode-pool/box-endpoint"
import type { BoxName, ExecResult, Instabox } from "@dotfiles/opencode-box/instabox"
import { InstaboxFailure } from "@dotfiles/opencode-box/instabox"

/** One argument quoted for a POSIX shell. */
export const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

const encoder = new TextEncoder()

/** Runs a command to its end: its exit code and its output; stdin given or closed. */
const runCommand = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"], command: string, args: ReadonlyArray<string>, stdin: Option.Option<string>) =>
  Effect.scoped(Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, {
      stdin: Option.match(stdin, { onNone: () => "ignore" as const, onSome: (text) => Stream.make(encoder.encode(text)) }),
      forceKillAfter: "2 seconds",
    }))
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr)),
      handle.exitCode,
    ], { concurrency: "unbounded" })
    const result: ExecResult = { exitCode: Number(code), stdout, stderr }
    return result
  }))

export interface SshSeams {
  readonly instabox: Instabox
  readonly keys: Keys
  readonly tunnel: Tunnel
}

const gatewayHost = (box: BoxName) => `instabox-${box}`

/** The seams over the instabox CLI (`instabox` on PATH, signed in) and OpenSSH (`ssh`, `ssh-keygen`). */
export const sshSeams = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-box-" })
  const run = (command: string, args: ReadonlyArray<string>, stdin: Option.Option<string> = Option.none()) =>
    runCommand(spawner, command, args, stdin).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))

  /** The gateway's ssh config for a box, fetched fresh (its certificate is short-lived). */
  const gatewayConfig = (box: BoxName) => Effect.gen(function* () {
    const made = yield* run("instabox", ["ssh-config", box])
    if (made.exitCode !== 0) return yield* new InstaboxFailure({ kind: "box-missing", message: `instabox ssh-config ${box}: exit ${made.exitCode}` })
    const file = path.join(home, `${box}.gateway`)
    yield* fs.writeFileString(file, made.stdout, { mode: 0o600 }).pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
    return file
  })

  const instabox: Instabox = {
    create: () => Effect.fail(new InstaboxFailure({ kind: "unknown", message: "the box endpoint does not create boxes" })),
    remove: () => Effect.fail(new InstaboxFailure({ kind: "unknown", message: "the box endpoint does not remove boxes" })),
    list: () => Effect.fail(new InstaboxFailure({ kind: "unknown", message: "the box endpoint does not list boxes" })),
    exec: (box, argv, stdin) => Effect.gen(function* () {
      const config = yield* gatewayConfig(box)
      return yield* run("ssh", ["-F", config, "-o", "BatchMode=yes", gatewayHost(box), argv.map(quote).join(" ")], Option.fromUndefinedOr(stdin))
    }),
  }

  const keys: Keys = {
    make: (tag) => Effect.gen(function* () {
      const dir = yield* fs.makeTempDirectory({ directory: home, prefix: "key-" })
      const file = path.join(dir, "key")
      const made = yield* runCommand(spawner, "ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", tag, "-f", file], Option.none())
      if (made.exitCode !== 0) return yield* new BoxFailed({ reason: `ssh-keygen: exit ${made.exitCode}` })
      const publicKey = yield* fs.readFileString(`${file}.pub`)
      const key: BoxKey = { publicKey, privateKeyPath: file, remove: fs.remove(dir, { recursive: true }).pipe(Effect.ignore) }
      return key
    }).pipe(Effect.mapError((error) => Match.value(error).pipe(Match.tag("BoxFailed", (failed) => failed), Match.orElse((other) => new BoxFailed({ reason: `key: ${other.message}` }))))),
  }

  /** A request inside the box, by curl in the box: connection refused when nothing listens on the port. */
  const request = (box: BoxName, boxPort: number, sent: BoxRequest) => Effect.gen(function* () {
    const script = `curl -s -w '\\n%{http_code}' -H @- -H 'content-type: application/json' --data-binary ${quote(sent.body)} http://127.0.0.1:${boxPort}/v1${sent.path}`
    const header = Option.match(sent.token, { onNone: () => "x-none: 1\n", onSome: (token) => `authorization: Bearer ${token}\n` })
    const result = yield* instabox.exec(box, ["sh", "-c", script], header)
    if (result.exitCode === 7) return { kind: "connection-refused" } satisfies BoxSees
    const lines = result.stdout.split("\n")
    const status = Number(lines.at(-1))
    return { kind: "http", status, body: lines.slice(0, -1).join("\n") } satisfies BoxSees
  }).pipe(Effect.mapError((error) => new BoxFailed({ reason: `request in the box: ${error.kind}` })))

  const tunnel: Tunnel = {
    open: (box, ports, key) => Effect.gen(function* () {
      const dir = path.dirname(key.privateKeyPath)
      const user = yield* instabox.exec(box, ["id", "-un"]).pipe(Effect.map((result) => result.stdout.trim()))
      const gateway = yield* gatewayConfig(box)
      const config = path.join(dir, "ssh_config")
      yield* fs.writeFileString(config, [
        `Include ${gateway}`,
        "Host box-endpoint",
        "  HostName 127.0.0.1",
        "  Port 22",
        `  User ${user}`,
        `  ProxyCommand ssh -F ${gateway} -o BatchMode=yes -W 127.0.0.1:22 ${gatewayHost(box)}`,
        "  StrictHostKeyChecking accept-new",
        `  UserKnownHostsFile ${path.join(dir, "known_hosts")}`,
        "  IdentitiesOnly yes",
        `  IdentityFile ${key.privateKeyPath}`,
        "",
      ].join("\n"), { mode: 0o600 })
      const scope = yield* Scope.make()
      const handle = yield* spawner.spawn(ChildProcess.make("ssh", [
        "-F", config, "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
        "-R", `127.0.0.1:${ports.boxPort}:127.0.0.1:${ports.homePort}`, "box-endpoint", "cat >/dev/null",
      ], { stdin: "pipe", stdout: "ignore", stderr: "ignore", forceKillAfter: "2 seconds" })).pipe(Scope.provide(scope))
      const close = Scope.close(scope, Exit.void)
      // Up when the box's port answers this grant's check with the token the box holds (204): a port another forward
      // holds answers otherwise, and the ssh exiting first (ExitOnForwardFailure) fails.
      const check = `curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $(cat ${TOKEN_FILE})" http://127.0.0.1:${ports.boxPort}/v1${GRANT_CHECK_PATH}`
      const up = Effect.gen(function* () {
        if (!(yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false)))) return yield* new BoxFailed({ reason: "the forward's ssh ended (is the box's port taken?)" })
        const seen = yield* instabox.exec(box, ["sh", "-c", check]).pipe(Effect.mapError((error) => new BoxFailed({ reason: `grant check: ${error.kind}` })))
        if (seen.stdout.trim() === "000") return yield* new BoxFailed({ reason: "the forward is not up yet" })
        if (seen.stdout.trim() !== "204") return yield* new BoxFailed({ reason: `the box's port ${ports.boxPort} answers another grant (${seen.stdout.trim()})` })
      })
      yield* up.pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 20, while: (error) => error.reason === "the forward is not up yet" }),
        Effect.onError(() => close),
      )
      return { close }
    }).pipe(Effect.mapError((error) => Match.value(error).pipe(Match.tag("BoxFailed", (failed) => failed), Match.tag("InstaboxFailure", (other) => new BoxFailed({ reason: `forward: ${other.kind}` })), Match.orElse((other) => new BoxFailed({ reason: `forward: ${other.message}` }))))),
    request,
  }

  const seams: SshSeams = { instabox, keys, tunnel }
  return seams
})
