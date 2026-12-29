// @reads all
// @reads-reason subprocess reads at mods/pool/ssh/peers.ts: const child = Bun.spawn([...(peer.command ?? sshCommand(peer.ssh))], {
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { peersLaws } from "../laws.ts"
import { Peers } from "../service.ts"
import type { Report } from "../status.ts"
import * as SshPeers from "./peers.ts"
import { GO, sshThird, throughPoolPace } from "../memory/launch-world.fixture.ts"

// The laws, with each peer a local command standing in for `ssh <peer> bun run -`:
// one that prints its server's answer (the report under `output`, as report.ts
// prints it), one that fails as ssh does when the host is down.
peersLaws("SSH Peers", (world) =>
  SshPeers.layer(
    world.map(({ name, answer }) => ({
      name,
      ssh: `${name}.invalid`,
      command:
        "down" in answer
          ? [process.execPath, "-e", `process.stderr.write(${JSON.stringify(`ssh: connect to host ${name}: ${answer.down}\n`)}); process.exit(255)`]
          : [process.execPath, "-e", `process.stdout.write(${JSON.stringify(JSON.stringify({ output: answer }))})`],
    })),
  ),
)

const run = <A, E>(layer: ReturnType<typeof SshPeers.layer>, effect: Effect.Effect<A, E, Peers>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)))

const report: Report = {
  host: "bite-cristian",
  at: 1_800_000_000_000,
  starts: [{ providerID: "anthropic", at: 1_799_999_900_000 }],
  readings: [
    {
      pool: "anthropic",
      credentialID: "store:work",
      reading: { at: 1_799_999_950_000, status: "allowed", windows: [{ name: "7d", utilization: 0.4, resetAt: 1_800_300_000_000 }] },
    },
  ],
}

/** A loopback server standing in for a peer's OpenCode server: it answers the pool's report RPC to the right password only. */
const seen: Array<{ readonly path: string; readonly auth: string | null; readonly body: string }> = []
const header = (password: string) => `Basic ${Schema.encodeSync(Schema.StringFromBase64)(`opencode:${password}`)}`
/** The fork's RPC refusal body (probed on a real server: `{"_tag":"RpcError","type":…,"message":…}`), less its tag. */
const refusal = (type: string, message: string, status = 400) => () => Response.json({ type, message }, { status })
const unavailable = refusal("rpc.unavailable", "RPC is unavailable: dotfiles-opencode.pool")
const swaps = { count: 0 }
/** Each password's answer: the report; a refusal while the pool's registration is replaced, once or for good; another RPC error. */
const answers = new Map<string, () => Response>([
  [header("sesame"), () => Response.json({ output: report })],
  [header("gone"), unavailable],
  [header("swap"), () => {
    swaps.count += 1
    if (swaps.count === 1) return unavailable()
    return Response.json({ output: report })
  }],
  [header("typed"), refusal("rpc.method_not_found", "Unknown RPC method: dotfiles-opencode.pool.report")],
  [header("forbid"), refusal("rpc.forbidden", "the pool refuses this host", 403)],
  [header("broken"), refusal("rpc.internal", "the pool failed", 500)],
])
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = await request.text()
    seen.push({ path: new URL(request.url).pathname, auth: request.headers.get("authorization"), body })
    const answer = Option.flatMap(Option.fromNullishOr(request.headers.get("authorization")), (auth) => Option.fromUndefinedOr(answers.get(auth)))
    return Option.match(answer, { onNone: () => new Response("unauthorized", { status: 401 }), onSome: (respond) => respond() })
  },
})
const dir = mkdtempSync(join(tmpdir(), "pool-ssh-"))
afterAll(() => {
  server.stop(true)
  rmSync(dir, { recursive: true, force: true })
})
const serviceFile = (name: string, password: string, url = server.url.origin) => {
  const path = join(dir, `${name}.json`)
  writeFileSync(path, JSON.stringify({ id: name, url, pid: process.pid, password }))
  return path
}
/** report.ts run as a peer runs it, on stdin, against the service file `file`. */
const local = (name: string, file: string): SshPeers.Peer => ({
  name,
  ssh: `${name}.invalid`,
  command: ["env", `OPENCODE_SERVICE_FILE=${file}`, process.execPath, "run", "-"],
})

describe("report.ts, the program a peer runs", () => {
  test("asks the host's own server for the pool's report with its password, and the report comes back whole", async () => {
    const answer = await run(
      SshPeers.layer([local("workbox", serviceFile("good", "sesame"))]),
      Effect.flatMap(Peers, (peers) => peers.report("workbox")),
    )
    expect(answer).toEqual(report)
    const last = seen.at(-1)
    expect(last?.path).toBe("/api/rpc/dotfiles-opencode.pool/report")
    expect(last?.auth).toBe(header("sesame"))
    expect(JSON.parse(last?.body ?? "")).toEqual({ input: {} })
  })

  test("a server that refuses it, or no server at all, leaves the peer unreachable with the reason", async () => {
    const refused = await run(
      SshPeers.layer([local("workbox", serviceFile("wrong", "guess")), local("studio", join(dir, "missing.json"))]),
      Effect.gen(function* () {
        const peers = yield* Peers
        return [yield* Effect.flip(peers.report("workbox")), yield* Effect.flip(peers.report("studio"))] as const
      }),
    )
    expect(refused[0].message).toBe("the pool's report answered 401")
    expect(refused[0].answered).toBe(true)
    expect(refused[1].message).toContain("missing.json is missing")
    expect(refused[1].answered).toBeUndefined()
  })

  it.live("a registration being replaced is asked once more; a refusal that stays names the host's RPC error", () =>
    Effect.gen(function* () {
      const peers = yield* Peers
      const asked = (from: number) => seen.length - from
      const before = seen.length
      expect(yield* peers.report("swap")).toEqual(report)
      expect(asked(before)).toBe(2)
      const gone = seen.length
      expect((yield* Effect.flip(peers.report("gone"))).message).toBe(
        "the pool's report answered 400 (rpc.unavailable: RPC is unavailable: dotfiles-opencode.pool)",
      )
      // Still unavailable on the second ask: missed, and named.
      expect(asked(gone)).toBe(2)
      const typed = seen.length
      // Not a registration swap: asked once, and named.
      expect((yield* Effect.flip(peers.report("typed"))).message).toBe(
        "the pool's report answered 400 (rpc.method_not_found: Unknown RPC method: dotfiles-opencode.pool.report)",
      )
      expect(asked(typed)).toBe(1)
    }).pipe(Effect.provide(SshPeers.layer([
      local("swap", serviceFile("swap", "swap")),
      local("gone", serviceFile("gone", "gone")),
      local("typed", serviceFile("typed", "typed")),
    ]))), hangGuard("process-fixture"))

  test("an answer that is not a report, or none in time, is unreachable too", async () => {
    const failed = await run(
      SshPeers.layer(
        [
          { name: "garbled", ssh: "garbled.invalid", command: [process.execPath, "-e", "process.stdout.write('{\"output\":{\"host\":1}}')"] },
          { name: "slow", ssh: "slow.invalid", command: [process.execPath, "-e", "await Bun.sleep(5000)"] },
        ],
        300,
      ),
      Effect.gen(function* () {
        const peers = yield* Peers
        return [yield* Effect.flip(peers.report("garbled")), yield* Effect.flip(peers.report("slow"))] as const
      }),
    )
    expect(failed[0].message).toBe("its answer is not a report")
    expect(failed[1].message).toBe("no answer in 0.3s")
  })

  test("the default command reaches a peer through ssh without a prompt", () => {
    expect(SshPeers.sshCommand("bite-workbox")).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "bite-workbox",
      'PATH="$HOME/.bun/bin:$PATH" bun run -',
    ])
  })
})

// A launch asked as the orchestrator asks it (PoolPace.reserveLaunch), the third peer reached through lease.ts and
// report.ts as a peer runs them. A server that answers the lease ask with an HTTP refusal answered: it holds every
// paced provider's start, quickly. A peer that does not answer (ssh cannot connect, no server answers on its host) is
// silence: every paced provider's start goes on past it and names the skipped peer.
describe("a launch past the third peer's server", () => {
  const launches = (command: ReadonlyArray<string>) => Effect.gen(function* () {
    const third = yield* sshThird(command)
    return {
      go: yield* throughPoolPace(third, GO, "deepseek-v4-pro"),
      claude: yield* throughPoolPace(third, "anthropic", "claude-opus-5-5"),
      openai: yield* throughPoolPace(third, "openai", "gpt-6.1-sol"),
    }
  })
  const held = { pace: { ok: false, reasonCode: "fleet-unavailable", reason: "launch agreement unavailable: third" } }

  for (const [password, status] of [["forbid", 403], ["broken", 500]] as const) {
    it.live(`a lease ask its server refuses with ${status} holds Go, Anthropic and OpenAI starts`, () =>
      Effect.gen(function* () {
        const { go, claude, openai } = yield* launches(local("third", serviceFile(password, password)).command ?? [])
        expect(go.reply).toMatchObject(held)
        expect(claude.reply).toMatchObject(held)
        expect(openai.reply).toMatchObject(held)
        expect(go.ms).toBeLessThan(5_000)
      }).pipe(Effect.scoped), 30_000)
  }

  it.live("a peer ssh cannot connect to, or whose host has no server answering, is silence: Go, Anthropic and OpenAI starts pass it", () =>
    Effect.gen(function* () {
      // A service file whose server is gone: nothing listens on its port.
      const closed = serviceFile("closed", "closed", "http://127.0.0.1:9")
      for (const command of [
        ["sh", "-c", "echo 'ssh: connect to host third port 22: Connection refused' >&2; exit 255"],
        local("third", closed).command ?? [],
      ]) {
        const { go, claude, openai } = yield* launches(command)
        for (const result of [go, claude, openai]) {
          expect(result.reply).toMatchObject({ pace: { ok: true, reason: expect.stringContaining("launch agreement skipped third") } })
        }
      }
    }).pipe(Effect.scoped), 30_000)
})
