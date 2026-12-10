// The fleet's peers over SSH: each peer is read by running report.ts on it
// (`bun run -`, the program on stdin), which asks that host's own OpenCode
// server on loopback. SSH keys authenticate both ways, no port opens to the
// tailnet, and no password or token crosses: only the report does. A peer that
// does not answer in time, refuses, or answers something that is not a report
// is unreachable; a refusal or an unreadable answer is marked `answered` (service.ts).
import { Effect, Layer, Match, Option, Schema } from "effect"
import { LeaseAnswer, type LeaseMessage } from "../lease.ts"
import { PushAnswer, type PushRequest } from "../push.ts"
import { Peers, PeerUnreachable } from "../service.ts"
import { Report } from "../status.ts"

/** A peer: its name in the fleet, and the SSH destination (an alias or user@host) that reaches it. */
export interface Peer {
  readonly name: string
  readonly ssh: string
  /** The command that prints its report with report.ts on stdin; tests run it locally. Default: `sshCommand(ssh)`. */
  readonly command?: ReadonlyArray<string>
}

/** How long a peer has to answer, the SSH handshake included. */
export const TIMEOUT_MS = 15_000

/** The SSH command that runs report.ts on `destination`: no prompt, a short connect, and Bun from its usual place. */
export const sshCommand = (destination: string): ReadonlyArray<string> => [
  "ssh",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=5",
  destination,
  'PATH="$HOME/.bun/bin:$PATH" bun run -',
]

/**
 * The exit report.ts and lease.ts give when the peer's server answered and gave no report or lease answer (a refusal
 * by HTTP status, a body with no output): the peer answered, so it is `answered`, not silent (service.ts). Any other
 * failure (1 from the program, 255 from ssh) is no answer.
 */
export const ANSWERED_EXIT = 2

/** How long a lease message's SSH run may take, the handshake included: past it the child is stopped (the asker stopped waiting earlier, model.ts). */
export const LEASE_TIMEOUT_MS = 15_000

/** How long a push request's SSH run may take: the peer plans on its pool, which reads its accounts. */
export const PUSH_TIMEOUT_MS = 30_000

/** What report.ts prints of the server's answer: the report under `output`. */
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ output: Report })))
/** The host's RPC error a refused report carries (the fork's `RpcError` body). */
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String, message: Schema.String })))

/**
 * The host answers rpc.unavailable while it replaces the pool plugin's registration (an instance reloaded, or released
 * by its routing cache): the next registration answers a moment later, so the report is asked once more after this.
 */
export const RETRY_MS = 1_000
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(LeaseAnswer))
const decodePush = Schema.decodeUnknownOption(Schema.fromJsonString(PushAnswer))

/** A failed run's peer: `answered` when its program says its server answered (ANSWERED_EXIT), else silent. */
const unreachable = (peer: string, message: string, code: number) =>
  Match.value(code).pipe(
    Match.when(ANSWERED_EXIT, () => new PeerUnreachable({ peer, message, answered: true })),
    Match.orElse(() => new PeerUnreachable({ peer, message })),
  )

/** The last line of what a failed command wrote, for the log and the pane. */
const lastLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1)

export const layer = (peers: ReadonlyArray<Peer>, timeoutMs = TIMEOUT_MS) =>
  Layer.effect(
    Peers,
    Effect.gen(function* () {
      const program = yield* Effect.promise(() => Bun.file(new URL("./report.ts", import.meta.url)).text())
      const leaseProgram = yield* Effect.promise(() => Bun.file(new URL("./lease.ts", import.meta.url)).text())
      const pushProgram = yield* Effect.promise(() => Bun.file(new URL("./push.ts", import.meta.url)).text())
      const byName = new Map(peers.map((peer) => [peer.name, peer]))

      const run = (peer: Peer, text = program, timeout = timeoutMs) =>
        Effect.tryPromise({
          try: async () => {
            const child = Bun.spawn([...(peer.command ?? sshCommand(peer.ssh))], {
              stdin: new Blob([text]),
              stdout: "pipe",
              stderr: "pipe",
              timeout,
            })
            const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
            return { out, err, code, killed: child.signalCode !== null }
          },
          catch: (error) => new PeerUnreachable({ peer: peer.name, message: String(error) }),
        })

      return {
        names: peers.map((peer) => peer.name),
        report: Effect.fn("Peers.report")(function* (name: string) {
          yield* Effect.annotateCurrentSpan("peer", name)
          const peer = byName.get(name)
          if (peer === undefined) return yield* new PeerUnreachable({ peer: name, message: "not a peer" })
          const refused = (answer: { readonly out: string; readonly code: number }) =>
            Option.filter(decodeRefusal(answer.out), () => answer.code !== 0)
          const first = yield* run(peer)
          const unavailable = Option.filter(refused(first), (refusal) => refusal.type === "rpc.unavailable" && !first.killed)
          const { out, err, code, killed } = yield* Option.match(unavailable, {
            onNone: () => Effect.succeed(first),
            onSome: () => Effect.sleep(RETRY_MS).pipe(Effect.andThen(run(peer))),
          })
          if (killed) return yield* new PeerUnreachable({ peer: name, message: `no answer in ${timeoutMs / 1000}s` })
          if (code !== 0) {
            const why = lastLine(err) ?? `exited ${code}`
            // A refusal names the host's RPC error, so the log and the pane say which one.
            return yield* Option.match(refused({ out, code }), {
              onNone: () => unreachable(name, why, code),
              onSome: (refusal) => new PeerUnreachable({ peer: name, message: `${why} (${refusal.type}: ${refusal.message})`, answered: true }),
            })
          }
          const report = decodeReport(out)
          if (report._tag === "None") return yield* new PeerUnreachable({ peer: name, message: "its answer is not a report", answered: true })
          return report.value.output
        }),
        // The message rides in the program, as a JSON literal on its first line: no argument, no file, no token.
        lease: Effect.fn("Peers.lease")(function* (name: string, message: LeaseMessage) {
          yield* Effect.annotateCurrentSpan("peer", name)
          const peer = byName.get(name)
          if (peer === undefined) return yield* new PeerUnreachable({ peer: name, message: "not a peer" })
          const text = `globalThis.POOL_LEASE = ${JSON.stringify(message)};\n${leaseProgram}`
          const { out, err, code, killed } = yield* run(peer, text, LEASE_TIMEOUT_MS)
          if (killed) return yield* new PeerUnreachable({ peer: name, message: `no answer in ${LEASE_TIMEOUT_MS / 1000}s` })
          if (code !== 0) return yield* unreachable(name, lastLine(err) ?? `exited ${code}`, code)
          const answer = decodeAnswer(out)
          if (answer._tag === "None") return yield* new PeerUnreachable({ peer: name, message: "its answer is not a lease's", answered: true })
          return answer.value
        }),
        push: Effect.fn("Peers.push")(function* (name: string, request: PushRequest) {
          yield* Effect.annotateCurrentSpan("peer", name)
          const peer = byName.get(name)
          if (peer === undefined) return yield* new PeerUnreachable({ peer: name, message: "not a peer" })
          const text = `globalThis.POOL_PUSH = ${JSON.stringify(request)};\n${pushProgram}`
          const { out, err, code, killed } = yield* run(peer, text, PUSH_TIMEOUT_MS)
          if (killed) return yield* new PeerUnreachable({ peer: name, message: `no answer in ${PUSH_TIMEOUT_MS / 1000}s` })
          if (code !== 0) return yield* new PeerUnreachable({ peer: name, message: lastLine(err) ?? `exited ${code}` })
          const answer = decodePush(out)
          if (answer._tag === "None") return yield* new PeerUnreachable({ peer: name, message: "its answer is not a push's" })
          return answer.value
        }),
      }
    }),
  )
