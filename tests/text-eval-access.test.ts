// accept: deep (11.4 s alone on a quiet host: 1-minute load 22 on 12 cores, none quieter to be had; it clones a fixture twice and boots real OpenCode twice, one turn each, through the relay)
// The lent login end to end (scripts/text-eval/lend.ts): a fake login store holds one login, `lend` lends it to the
// eval's out folder, `run` runs two conditions through the relay on the fake Anthropic API with the Anthropic auth
// plugin and no pool, and gives the login back at its end; `blind` writes the judge's packets under the same folder.
// The fake API saw every turn signed with the lent access token and no refresh; the two conditions' system texts are
// the same but for the condition's own line (what the auth plugin adds is byte-identical across them); and no file
// under the out folder holds the access or the refresh token after, by their digests. It needs OPENCODE_DEV.
import { describe, expect } from "bun:test"
import { Duration, Effect, FileSystem, Option, Path, Predicate, Schema } from "effect"
import { platformTest } from "../sim-tui/effect-test.ts"
import { gitInit } from "./git-repo.ts"
import { holding, rollOf } from "../scripts/text-eval/lend.ts"
import { exec } from "../scripts/text-eval/run.ts"
import { Input, Record } from "../scripts/text-eval/spec.ts"
import { OAUTH_BETA } from "../mods/anthropic-auth/betas.ts"
import { CLAUDE_CODE_IDENTITY } from "../mods/anthropic-auth/system-prompt.ts"
import { sha256Hex } from "../mods/anthropic-auth/sha256.ts"
import { fakeAccount, startFakeAnthropic } from "./fake-anthropic.ts"
import { hangGuard, stamp } from "./hang-guard.ts"
import { openSlotStore } from "./store/store.ts"

const fork = Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV)
const HOUR = 3_600_000
const encoder = new TextEncoder()
const LINES = { A: "Root line A-5c1d: keep every change small.", B: "Root line B-9e2f: name each commit for its change." }

/** A token as the scan names it: its digests and length, never the token. */
const digestOf = (token: string) => ({ token: sha256Hex(token), length: token.length, roll: rollOf(encoder.encode(token)) })

describe.skipIf(Option.isNone(fork))("a lent login through the text eval's run (real OpenCode, fake Anthropic)", () => {
  platformTest(
    "the turns go out on the lent access token, never a refresh, and no file under the out folder holds a token after",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* path.fromFileUrl(new URL("..", import.meta.url))
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "text-eval-access-" }))
      const env = { PATH: Option.getOrElse(Option.fromUndefinedOr(import.meta.env.PATH), () => "/usr/bin:/bin"), HOME: root, GIT_CONFIG_NOSYSTEM: "1" }
      const run = (argv: ReadonlyArray<string>, extra: { readonly [name: string]: string } = {}) => exec(argv, repo, { ...env, ...extra }, Duration.minutes(4))

      // A fixture repository: a base and two conditions that differ only in their AGENTS.md line.
      const fixture = `${root}/fixture`
      yield* fs.makeDirectory(fixture)
      const git = (args: ReadonlyArray<string>) => exec(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...args], fixture, env, Duration.minutes(1))
      yield* Effect.sync(() => gitInit(fixture, ["-q", "-b", "base"], env))
      yield* fs.writeFileString(`${fixture}/value.txt`, "old\n")
      yield* git(["add", "-A"])
      yield* git(["commit", "-qm", "base"])
      yield* Effect.forEach(Object.entries(LINES), ([name, line]) =>
        Effect.gen(function* () {
          yield* git(["checkout", "-q", "-b", `cond-${name}`, "base"])
          yield* fs.writeFileString(`${fixture}/AGENTS.md`, `# fixture\n\n${line}\n`)
          yield* git(["add", "-A"])
          yield* git(["commit", "-qm", `condition ${name}`])
        }), { discard: true })

      // The pool's store, faked: one login, its token good for eight hours.
      const alpha = fakeAccount()
      const store = `${root}/store`
      yield* Effect.promise(() => openSlotStore(store).signIn("alpha", { ...alpha, expires: stamp() + 8 * HOUR }))
      const fake = yield* Effect.acquireRelease(
        Effect.sync(() => startFakeAnthropic({ accounts: { alpha }, script: () => ({ kind: "ok", text: "done" }) })),
        (api) => Effect.promise(() => api.stop()),
      )

      const out = `${root}/out`
      const input: Input = {
        repository: fixture,
        fork: Option.getOrElse(fork, () => ""),
        model: "anthropic/claude-haiku-4-5",
        relay: { provider: "anthropic", upstream: `${fake.url}/v1` },
        plugins: [],
        replicates: 1,
        out,
        tasks: [{ id: "fix", base: "base", conditions: { A: "cond-A", B: "cond-B" }, prompt: "say done", acceptance: "true", wallMinutes: 3, turns: 4 }],
      }
      yield* fs.writeFileString(`${root}/input.json`, Schema.encodeSync(Schema.fromJsonString(Input))(input))

      const lent = yield* run(["bun", "scripts/text-eval/main.ts", "lend", "--store", store, "--out", out, "--minutes", "30"], { TEXT_EVAL_LOGIN: "alpha" })
      expect(lent.exit, lent.output).toBe(0)
      expect(lent.output).toContain("lent 1 login to the out folder; the token expires")
      const ran = yield* run(["bun", "scripts/text-eval/main.ts", "run", "--input", `${root}/input.json`, "--keep"])
      expect(ran.exit, ran.output.slice(-3000)).toBe(0)
      expect(ran.output).toContain("returned the lent login:")
      expect(ran.output).toContain(", 0 left holding it")
      const blinded = yield* run(["bun", "scripts/text-eval/main.ts", "blind", "--runs", `${out}/runs`, "--seed", "s", "--judge", `${out}/judge`, "--key", `${out}/key.json`])
      expect(blinded.exit, blinded.output).toBe(0)
      const returned = yield* run(["bun", "scripts/text-eval/main.ts", "return", "--out", out])
      expect(returned.output).toContain("nothing lent: 0 files removed")

      // Every turn went out on the lent token, and nothing asked the token endpoint.
      const messages = fake.received.filter((request) => request.path === "/v1/messages")
      expect(messages.filter((request) => request.tools > 0).length).toBeGreaterThanOrEqual(2)
      expect(messages.map((request) => request.account)).toEqual(messages.map(() => "alpha"))
      expect(fake.received.filter((request) => request.path.includes("oauth/token"))).toEqual([])
      // …as Claude Code sends it, through the auth plugin: its OAuth beta and its session header.
      expect(messages.every((request) => request.betas.includes(OAUTH_BETA) && Predicate.isString(request.sessionHeader))).toBe(true)

      // What the auth plugin adds to the system text is the same in both conditions: they differ by their own line only.
      const records = yield* Effect.forEach(["A", "B"], (name) => Effect.flatMap(fs.readFileString(`${out}/runs/fix/${name}/1/record.json`), Schema.decodeUnknownEffect(Schema.fromJsonString(Record))))
      const systems = yield* Effect.forEach(records, (record) =>
        Effect.map(fs.readFileString(`${out}/runs/fix/${record.condition}/1/system.txt`), (text) => ({ record, text })),
      )
      expect(systems.every(({ text }) => text.includes(CLAUDE_CODE_IDENTITY))).toBe(true)
      const neutral = systems.map(({ record, text }) => text.replaceAll(record.work, "<work>").replaceAll(record.home, "<home>").replaceAll(LINES.A, "<line>").replaceAll(LINES.B, "<line>"))
      expect(neutral[0]).toBe(neutral[1] ?? "")
      expect(systems.map(({ text }) => [text.includes(LINES.A), text.includes(LINES.B)])).toEqual([[true, false], [false, true]])

      // No token anywhere under the out folder (records, transcripts, system texts, packets, kept homes), by digest.
      expect(yield* holding(out, digestOf(alpha.access))).toEqual([])
      expect(yield* holding(out, digestOf(alpha.refresh))).toEqual([])
      expect(yield* fs.exists(`${out}/lease`)).toBe(false)
      expect(lent.output + ran.output + blinded.output + returned.output).not.toContain(alpha.access)
    }),
    hangGuard("acceptance"),
  )
})
