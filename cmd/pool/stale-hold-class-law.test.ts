// The hold-class law: a reader's failure reaches the gate and pool_available as a closed class only, never as a
// substring of agy's own output (tokens of several kinds, ids, emails, paths: 10,000 generated cases per seed,
// seeds 42 and 7). Also runs the real reader on fake agy output. Red at 96b6b268b2 (the hold copied agy's stderr),
// green once the reader maps its result to a closed failure class.
import { describe } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option } from "effect"
import { expect, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import * as Cli from "../../mods/acp-agent/process/cli.ts"
import type { UsageRead } from "../../mods/acp-agent/service.ts"
import { fromReport } from "../../mods/pool/antigravity/fleet.ts"
import { checkStartGate, gateText } from "../../mods/pool/antigravity/gate.ts"
import { afterRead, LoginRead, loginWidth, type LoginSeen } from "../../mods/pool/antigravity/logins.ts"
import { availableLine } from "../../mods/pool/antigravity/wiring.ts"
import * as Host from "./antigravity/host.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-02T17:00:00Z")
const NOW = T0 + 101 * MINUTE
const LABEL = "law-login-7f3a"

/** The closed wording the gate and pool_available may show: our words, the login's label, a class, numbers and the notice's time. */
const CLOSED_WORDING = /^[A-Za-z0-9 :;,.'()%/_+-]*$/u
const CLASSES: ReadonlyArray<string> = ["signed-out", "network", "timeout", "rate-limited", "malformed-answer", "exit-nonzero", "unavailable", "unknown"]

const fresh = (label: string): LoginSeen => ({ label, history: [], last: Option.none(), failedSince: Option.none() })
const good = (label: string): LoginSeen =>
  afterRead(fresh(label), T0, LoginRead.cases.Read.make({
    windows: [
      { group: "gemini", label: "Gemini Models", span: "7d", used: 0.01, resetAt: T0 + 3.5 * DAY },
      { group: "gemini", label: "Gemini Models", span: "5h", used: 0.95, resetAt: T0 + 4 * HOUR },
    ],
  }))

/** The login's hold words, the gate's words and its pool_available line after a LoginRead at NOW. */
export const textsOfLogin = (read: LoginRead, label = LABEL, now = NOW) => {
  const seen = afterRead(good(label), now, read)
  const login = loginWidth({ seen, spends: [], start: {}, now })
  const logins = Option.some([login])
  const decision = checkStartGate({ merged: fromReport({ host: "mac", at: now, readableSignIn: true, limits: [] }, now), ownBusy: [], peerBusy: [], logins, now, query: {} })
  const available = availableLine(Option.none(), Option.some({ decision, logins })).lines.join("\n")
  return { login, gate: gateText(decision), available, decision }
}

/** The same for the agent's UsageRead answer, as the host maps it. */
export const textsOf = (read: UsageRead, label = LABEL, now = NOW) => textsOfLogin(Host.loginReadOf(read), label, now)

/** All substrings of `raw` of 8 or more characters that appear in `text`. */
const leaksFrom = (raw: string, text: string): ReadonlyArray<string> => {
  if (raw.length < 8) return []
  const found = new Set<string>()
  for (let at = 0; at + 8 <= raw.length; at++) {
    const piece = raw.slice(at, at + 8)
    if (text.includes(piece)) found.add(piece)
  }
  return [...found]
}

/**
 * Check one generated output's texts: closed wording, no 8+ character piece of any fake secret it carried (token, id,
 * email, path), and the expected class. The protocol lines around the secrets ("please sign in...", "agy is not on
 * this host...") are the reader's own fixed wording and carry nothing private.
 */
export const checkTexts = (secrets: ReadonlyArray<string>, texts: ReturnType<typeof textsOfLogin>, expected: string) => {
  for (const [where, text] of [["hold", texts.login.text], ["gate", texts.gate], ["pool_available", texts.available]] as const) {
    expect(text, where + " closed wording").toMatch(CLOSED_WORDING)
    const leaks = secrets.flatMap((secret) => leaksFrom(secret, text))
    expect(leaks, where + " leaks an 8+ piece of the fake output").toEqual([])
  }
  if (expected === "signed-out") {
    expect(texts.login.text).toContain("needs a sign-in")
  } else {
    expect(CLASSES.includes(expected)).toBe(true)
    expect(texts.login.text).toContain(`; ${expected})`)
  }
}

const ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
const HEX = "0123456789abcdef"
const DIGITS = "0123456789"

/** A small deterministic PRNG (mulberry32): seeds 42 and 7 give the same generated cases every run. */
const rng = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const KINDS = ["bearer", "ya29", "sk", "jwt", "hex40", "project", "account", "email", "path"] as const
type Kind = (typeof KINDS)[number]

const randomWord = (next: () => number, length: number, chars: string) => Array.from({ length }, () => chars[Math.floor(next() * chars.length)]!).join("")

/** One fake secret or id of a kind, and its kind name. */
const secret = (next: () => number): readonly [Kind, string] => {
  const kind = KINDS[Math.floor(next() * KINDS.length)]!
  switch (kind) {
    case "bearer":
      return [kind, `Bearer ya29.${randomWord(next, 24, ALPHA)}`]
    case "ya29":
      return [kind, `ya29.${randomWord(next, 24, ALPHA)}`]
    case "sk":
      return [kind, `sk-${randomWord(next, 32, ALPHA)}`]
    case "jwt":
      return [kind, `eyJ${randomWord(next, 12, ALPHA)}.${randomWord(next, 16, ALPHA)}.${randomWord(next, 12, ALPHA)}`]
    case "hex40":
      return [kind, randomWord(next, 40, HEX)]
    case "project":
      return [kind, `projects/fake-proj-${randomWord(next, 8, HEX)}`]
    case "account":
      return [kind, `account ${randomWord(next, 15 + Math.floor(next() * 5), DIGITS)}`]
    case "email":
      return [kind, `${randomWord(next, 8, ALPHA)}@example-${randomWord(next, 4, ALPHA)}.com`]
    case "path":
      return [kind, `/home/${randomWord(next, 6, ALPHA)}/${randomWord(next, 10, ALPHA)}/token.json`]
  }
}

interface Generated {
  readonly out: string
  readonly errs: ReadonlyArray<string>
  readonly code: number
  readonly expected: string
  readonly secrets: ReadonlyArray<string>
}

/** One generated fake agy usage output, its exit code, its secrets, and the closed class it must show. */
const generate = (next: () => number, kinds: Set<Kind>): Generated => {
  const parts = [secret(next), secret(next)]
  for (const [kind] of parts) kinds.add(kind)
  const s1 = parts[0]![1]
  const s2 = parts[1]![1]
  const secrets = [s1, s2]
  const choice = Math.floor(next() * 8)
  if (choice === 0) {
    // A non-zero stderr line, with a known failure shape or just secrets.
    const which = Math.floor(next() * 3)
    if (which === 0) return { out: "", errs: [`Error: fetch failed ${s1}`], code: 1 + Math.floor(next() * 2), expected: "network", secrets }
    if (which === 1) return { out: "", errs: [`Error: too many requests ${s1}`], code: 1 + Math.floor(next() * 2), expected: "rate-limited", secrets }
    return { out: "", errs: [`Error: request refused: ${s1} ${s2}`], code: 1 + Math.floor(next() * 2), expected: "exit-nonzero", secrets }
  }
  if (choice === 1) {
    // A non-zero stdout line with secrets.
    return { out: `Error: ${s1} ${s2}`, errs: [], code: 1, expected: "exit-nonzero", secrets }
  }
  if (choice === 2) {
    // Exit 0 with output that is not the usage answer (malformed).
    return { out: `Error: ${s1} ${s2}`, errs: [], code: 0, expected: "malformed-answer", secrets }
  }
  if (choice === 3) {
    // Exit 0 with an empty body.
    return { out: "", errs: [], code: 0, expected: "malformed-answer", secrets: [] }
  }
  if (choice === 4) {
    // The missing-agy line on stderr, exit 127.
    return { out: "", errs: [`agy is not on this host: ${s1}`], code: 127, expected: "unavailable", secrets }
  }
  if (choice === 5) {
    // An old agy refusing the flags, exit 2.
    return { out: "", errs: [`unknown flag ${s1} ${s2}`], code: 2, expected: "unavailable", secrets }
  }
  if (choice === 6) {
    // A signed-out home (a hint line may come before or after the error).
    return { out: "", errs: [`Error: ${s1}`, "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.", s2], code: 1, expected: "signed-out", secrets }
  }
  // Several stderr lines, a hint line after the error, secrets throughout.
  return { out: "", errs: [`Error: ${s1}`, `hint: ${s2}`], code: 2, expected: "exit-nonzero", secrets }
}

describe("hold words carry a closed failure class, never agy's output", () => {
  it.effect("10,000 generated error outputs, seed 42: closed wording, no 8+ character piece of the fake output", () =>
    Effect.sync(() => {
      expect(Cli.usageOf).toBeDefined()
      const next = rng(42)
      const kinds = new Set<Kind>()
      for (let index = 0; index < 10_000; index++) {
        const generated = generate(next, kinds)
        const read = Cli.usageOf(generated.code, generated.out, generated.errs)
        checkTexts(generated.secrets, textsOf(read), generated.expected)
      }
      expect(kinds.size).toBe(KINDS.length)
    }),
  )

  it.effect("10,000 generated error outputs, seed 7: closed wording, no 8+ character piece of the fake output", () =>
    Effect.sync(() => {
      expect(Cli.usageOf).toBeDefined()
      const next = rng(7)
      const kinds = new Set<Kind>()
      for (let index = 0; index < 10_000; index++) {
        const generated = generate(next, kinds)
        const read = Cli.usageOf(generated.code, generated.out, generated.errs)
        checkTexts(generated.secrets, textsOf(read), generated.expected)
      }
      expect(kinds.size).toBe(KINDS.length)
    }),
  )

  it.effect("the real reader on a fake agy: tokens, ids, emails and paths never reach the hold or pool_available", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "stale-hold-class-" })
      const samples: ReadonlyArray<readonly [string, string, number, string, ReadonlyArray<string>]> = [
        ["Error: request refused: Authorization: Bearer ya29.FAKE-access-token-7f3c9e", "stderr", 1, "exit-nonzero", ["Bearer ya29.FAKE-access-token-7f3c9e", "ya29.FAKE-access-token-7f3c9e"]],
        ["Error: 403 for owner.one@example.com project projects/fake-proj-123456 account 109876543210987654321", "stderr", 1, "exit-nonzero", ["owner.one@example.com", "projects/fake-proj-123456", "109876543210987654321"]],
        ["Error: login law-login-7f3a at /home/accounts/zz-redacted-9c1e/token.json is refused", "stderr", 1, "exit-nonzero", ["/home/accounts/zz-redacted-9c1e/token.json"]],
        ["Error: fetch failed", "stderr", 1, "network", []],
        ["not a usage answer: sk-fake1234567890abcdef1234567890abcdef", "stdout", 0, "malformed-answer", ["sk-fake1234567890abcdef1234567890abcdef"]],
        ["", "empty", 0, "malformed-answer", []],
        ["Error: Please sign in to view account usage. Bearer ya29.FAKE-2", "stderr", 1, "signed-out", ["Bearer ya29.FAKE-2"]],
      ]
      const bodyOf = (where: string, said: string, code: number): string => {
        const quoted = said.replaceAll("'", "'\\''")
        if (where === "empty") return "#!/bin/sh\nexit 0\n"
        if (where === "stdout") return `#!/bin/sh\nprintf '%s' '${quoted}'\nexit ${code}\n`
        return `#!/bin/sh\nprintf '%s' '${quoted}' >&2\nexit ${code}\n`
      }
      for (const [said, where, code, expected, secrets] of samples) {
        const home = root + "/homes/" + LABEL
        yield* fs.makeDirectory(home, { recursive: true })
        const bin = root + "/agy"
        yield* fs.writeFileString(bin, bodyOf(where, said, code))
        yield* fs.chmod(bin, 0o755)
        const real = yield* Host.agyLogins(root + "/homes", [bin], spawner)
        const read = yield* real.read(LABEL)
        checkTexts(secrets, textsOfLogin(read), expected)
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
