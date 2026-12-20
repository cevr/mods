// Every sign-in source kind the pool reads is registered by its provider
// module: its label kind, its exact sign-in step and how a read detects a bad
// sign-in. This table reads the kinds from the registry.
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { SIGN_IN_SOURCES } from "./registry.ts"
import { noticeText, type IntegrationConnection, type SignInReadHost, type SignInSource } from "../sign-in-page.ts"

interface Reads {
  readonly lost?: ReadonlyArray<{ readonly pool: string; readonly credentialID: string }>
  readonly accounts?: ReadonlyArray<{ readonly pool: string; readonly credentialID: string; readonly hold?: string }>
  readonly reports?: Readonly<Record<string, unknown>>
  readonly connections?: Readonly<Record<string, ReadonlyArray<IntegrationConnection> | undefined>>
}

const hostOf = (reads: Reads): SignInReadHost => ({
  lostLogins: Effect.succeed(reads.lost ?? []),
  accounts: Effect.succeed(reads.accounts ?? []),
  report: (id) => Effect.succeed(Option.fromNullishOr(reads.reports?.[id])),
  connections: (id) => Effect.succeed(Option.fromNullishOr(reads.connections?.[id])),
})

const detect = (entry: SignInSource, reads: Reads) => Effect.runPromise(entry.detect(hostOf(reads)))

const sourceOf = (kind: string): SignInSource => {
  const found = SIGN_IN_SOURCES.find((entry) => entry.spec.kind === kind)
  if (found === undefined) throw new Error(`no sign-in source registered for ${kind}`)
  return found
}

const EXPECTED = {
  "anthropic-store": { label: "Anthropic store login", signIn: "bun cmd/pool/signin.ts" },
  go: { label: "OpenCode Go login", signIn: "opencode auth login" },
  antigravity: { label: "Antigravity sign-in", signIn: "bun cmd/pool/antigravity/read.ts --profile-env" },
  "google-plan": { label: "Google AI Ultra plan sign-in", signIn: "/connect" },
} as const

const TABLE: ReadonlyArray<{
  readonly kind: keyof typeof EXPECTED
  readonly secret: string
  readonly bad: Reads
  readonly good: Reads
}> = [
  {
    kind: "anthropic-store",
    secret: "cred-store-secret@example.com",
    bad: { lost: [{ pool: "anthropic", credentialID: "cred-store-secret@example.com" }] },
    good: { lost: [] },
  },
  {
    kind: "go",
    secret: "cred-go-secret-123",
    bad: { accounts: [{ pool: "opencode-go", credentialID: "cred-go-secret-123", hold: "signin" }] },
    good: { accounts: [{ pool: "opencode-go", credentialID: "cred-go-secret-123", hold: "rate-limit" }] },
  },
  {
    kind: "antigravity",
    secret: "profile-secret-path",
    bad: { reports: { antigravity: { host: "h", at: 1, readableSignIn: false } } },
    good: { reports: { antigravity: { host: "h", at: 1, readableSignIn: true } } },
  },
  {
    kind: "google-plan",
    secret: "cred-google-secret-456",
    bad: {
      connections: {
        "google-ai-plan": [{ type: "credential", id: "cred-google-secret-456", status: { status: "needs_auth" } }],
      },
    },
    good: { connections: { "google-ai-plan": [{ type: "credential", id: "cred-google-secret-456" }] } },
  },
]

describe("every source kind the pool reads a sign-in for", () => {
  test("the registry names exactly the four registered kinds", () => {
    expect(SIGN_IN_SOURCES.map((entry) => entry.spec.kind).toSorted()).toEqual(Object.keys(EXPECTED).toSorted())
  })

  for (const row of TABLE)
    test(`${row.kind}: bad reads name the label kind and exact sign-in step, nothing secret; good reads name nobody`, async () => {
      const entry = sourceOf(row.kind)
      expect(entry.spec.label).toBe(EXPECTED[row.kind].label)
      expect(entry.spec.signIn).toBe(EXPECTED[row.kind].signIn)
      expect(await detect(entry, row.good)).toEqual([])
      const found = await detect(entry, row.bad)
      expect(found.length).toBe(1)
      const s = found[0]!
      expect(s.kind).toBe(row.kind)
      const text = noticeText(s)
      expect(text).toContain(EXPECTED[row.kind].label)
      expect(text).toContain(EXPECTED[row.kind].signIn)
      expect(text).not.toContain(row.secret)
      expect(text).not.toContain(s.key)
    })

  test("Antigravity's expired and unreadable reasons page; an ordinary failed request does not", async () => {
    const entry = sourceOf("antigravity")
    for (const why of [
      { _tag: "SignInExpired" },
      { _tag: "NoSignIn" },
      { _tag: "NotReadableHere" },
      { _tag: "KeychainRefused", outcome: "denied" },
      { _tag: "NotHeld" },
      { _tag: "NotSignedIn" },
    ])
      expect((await detect(entry, { reports: { antigravity: { host: "h", at: 1, readableSignIn: true, failure: { at: 2, why } } } })).length).toBe(1)
    for (const why of [
      { _tag: "NotRead" },
      { _tag: "RequestFailed", why: "failed" },
      { _tag: "NoQuota" },
      { _tag: "HostRefused" },
      { _tag: "StateUnreadable" },
    ])
      expect(await detect(entry, { reports: { antigravity: { host: "h", at: 1, readableSignIn: true, failure: { at: 2, why } } } })).toEqual([])
    expect(await detect(entry, { reports: {} })).toEqual([])
  })

  test("a Google plan route with no connection status is good; each needs_auth connection is one source", async () => {
    const entry = sourceOf("google-plan")
    expect(await detect(entry, { connections: { "google-ai-plan": [] } })).toEqual([])
    const found = await detect(entry, {
      connections: {
        "google-ai-plan": [
          { type: "credential", id: "a", status: { status: "needs_auth" } },
          { type: "credential", id: "b", status: { status: "needs_auth" } },
        ],
      },
    })
    expect(found.map((s) => s.key)).toEqual(["credential/a", "credential/b"])
  })
})
