// Every sign-in source kind the pool reads is registered by its provider
// module: its label kind, its exact sign-in step and how a read detects a bad
// sign-in. This table reads the kinds from the registry.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Option, type Schema } from "effect"
import { WireWhy } from "../antigravity/report.ts"
import {
  EMPTY,
  type IntegrationConnection,
  type PageHost,
  type SignInReadHost,
  type SignInSource,
  type SourceIdentity,
  decodeState,
  encodeState,
  noticeText,
  pageOnce,
  source,
} from "../sign-in-page.ts"
import { SIGN_IN_SOURCES } from "./registry.ts"

interface ReadLogin {
  readonly pool: string
  readonly credentialID: string
}

interface ReadAccount extends ReadLogin {
  readonly hold?: string
}

interface Reads {
  readonly lost: ReadonlyArray<ReadLogin>
  readonly accounts: ReadonlyArray<ReadAccount>
  readonly reports: ReadonlyMap<string, Schema.Json>
  readonly connections: ReadonlyMap<string, ReadonlyArray<IntegrationConnection>>
}

const NO_READS: Reads = { lost: [], accounts: [], reports: new Map(), connections: new Map() }
const readsOf = (patch: Partial<Reads>): Reads => ({ ...NO_READS, ...patch })

const hostOf = (reads: Reads): SignInReadHost => ({
  lostLogins: Effect.succeed(reads.lost),
  accounts: Effect.succeed(reads.accounts),
  report: (id) => Effect.succeed(Option.fromUndefinedOr(reads.reports.get(id))),
  connections: (id) => Effect.succeed(Option.fromUndefinedOr(reads.connections.get(id))),
})

const detect = (entry: SignInSource, reads: Reads) => entry.detect(hostOf(reads))

const sourceOf = (kind: string): SignInSource =>
  Option.getOrThrow(Option.fromUndefinedOr(SIGN_IN_SOURCES.find((entry) => entry.spec.kind === kind)))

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
    bad: readsOf({ lost: [{ pool: "anthropic", credentialID: "cred-store-secret@example.com" }] }),
    good: readsOf({}),
  },
  {
    kind: "go",
    secret: "cred-go-secret-123",
    bad: readsOf({ accounts: [{ pool: "opencode-go", credentialID: "cred-go-secret-123", hold: "signin" }] }),
    good: readsOf({ accounts: [{ pool: "opencode-go", credentialID: "cred-go-secret-123", hold: "rate-limit" }] }),
  },
  {
    kind: "antigravity",
    secret: "profile-secret-path",
    bad: readsOf({ reports: new Map<string, Schema.Json>([["antigravity", { host: "h", at: 1, readableSignIn: false }]]) }),
    good: readsOf({ reports: new Map<string, Schema.Json>([["antigravity", { host: "h", at: 1, readableSignIn: true }]]) }),
  },
  {
    kind: "google-plan",
    secret: "cred-google-secret-456",
    bad: readsOf({
      connections: new Map([
        [
          "google-ai-plan",
          [{ type: "credential", id: "cred-google-secret-456", status: { status: "needs_auth" } }],
        ],
      ]),
    }),
    good: readsOf({
      connections: new Map([["google-ai-plan", [{ type: "credential", id: "cred-google-secret-456" }]]]),
    }),
  },
]

const reportWith = (why: WireWhy): Schema.Json => ({ host: "h", at: 1, readableSignIn: true, failure: { at: 2, why } })

describe("every source kind the pool reads a sign-in for", () => {
  test("the registry names exactly the four registered kinds", () => {
    expect(SIGN_IN_SOURCES.map((entry) => entry.spec.kind).toSorted()).toEqual(Object.keys(EXPECTED).toSorted())
  })

  for (const row of TABLE)
    it.effect(row.kind + ": bad reads name the label kind and exact sign-in step, nothing secret; good reads name nobody", () =>
      Effect.gen(function* () {
        const entry = sourceOf(row.kind)
        expect(entry.spec.label).toBe(EXPECTED[row.kind].label)
        expect(entry.spec.signIn).toBe(EXPECTED[row.kind].signIn)
        expect(yield* detect(entry, row.good)).toEqual([])
        const found = yield* detect(entry, row.bad)
        expect(found.length).toBe(1)
        const s = Option.getOrThrow(Option.fromUndefinedOr(found[0]))
        expect(s.kind).toBe(row.kind)
        const text = noticeText(s)
        expect(text).toContain(EXPECTED[row.kind].label)
        expect(text).toContain(EXPECTED[row.kind].signIn)
        expect(text).not.toContain(row.secret)
        expect(text).not.toContain(s.key)
      }),
    )

  it.effect("Antigravity's expired and unreadable reasons page; an ordinary failed request does not", () =>
    Effect.gen(function* () {
      const entry = sourceOf("antigravity")
      const badWhys = [
        WireWhy.cases.SignInExpired.make({}),
        WireWhy.cases.NoSignIn.make({}),
        WireWhy.cases.NotReadableHere.make({}),
        WireWhy.cases.KeychainRefused.make({ outcome: "denied" }),
        WireWhy.cases.NotHeld.make({}),
        WireWhy.cases.NotSignedIn.make({}),
      ]
      for (const why of badWhys) {
        const reports = new Map<string, Schema.Json>([["antigravity", reportWith(why)]])
        expect((yield* detect(entry, readsOf({ reports }))).length).toBe(1)
      }
      const goodWhys = [
        WireWhy.cases.NotRead.make({}),
        WireWhy.cases.RequestFailed.make({ why: "failed" }),
        WireWhy.cases.NoQuota.make({}),
        WireWhy.cases.HostRefused.make({}),
        WireWhy.cases.StateUnreadable.make({}),
      ]
      for (const why of goodWhys) {
        const reports = new Map<string, Schema.Json>([["antigravity", reportWith(why)]])
        expect(yield* detect(entry, readsOf({ reports }))).toEqual([])
      }
      expect(yield* detect(entry, readsOf({}))).toEqual([])
    }),
  )

  it.effect("a Google plan route with no connection status is good; each needs_auth connection is one source", () =>
    Effect.gen(function* () {
      const entry = sourceOf("google-plan")
      expect(yield* detect(entry, readsOf({ connections: new Map([["google-ai-plan", []]]) }))).toEqual([])
      const connections = new Map([
        [
          "google-ai-plan",
          [
            { type: "credential", id: "a", status: { status: "needs_auth" } },
            { type: "credential", id: "b", status: { status: "needs_auth" } },
          ],
        ],
      ])
      const found = yield* detect(entry, readsOf({ connections }))
      expect(found.map((s) => s.key)).toEqual(["credential/a", "credential/b"])
    }),
  )
})


describe("the pager's host sink", () => {
  it.effect("pageOnce sends one notice per transition through the host sink, across a restarting store", () =>
    Effect.gen(function* () {
      let state = EMPTY
      const texts: Array<string> = []
      const host: PageHost = {
        read: Effect.sync(() => state),
        write: (next) =>
          Effect.sync(() => {
            state = decodeState(encodeState(next))
          }),
        notify: (text) =>
          Effect.sync(() => {
            texts.push(text)
            return true
          }),
      }
      const s = source({ kind: "alpha", label: "Alpha label", signIn: "sign-in alpha" }, "pool/cred-a")
      const send = (bad: ReadonlyArray<SourceIdentity>) => pageOnce(host, bad)
      expect(yield* send([s])).toEqual([])
      expect(yield* send([s])).toEqual([s])
      expect(yield* send([s])).toEqual([])
      expect(yield* send([])).toEqual([])
      expect(yield* send([s])).toEqual([])
      expect(yield* send([s])).toEqual([s])
      expect(texts).toEqual([noticeText(s), noticeText(s)])
      expect(texts.every((text) => !text.includes("cred-a"))).toBe(true)
    }),
  )

  it.effect("pageOnce reports only accepted notices and saves the paged mark when the host declines", () =>
    Effect.gen(function* () {
      let state = EMPTY
      const host: PageHost = {
        read: Effect.sync(() => state),
        write: (next) =>
          Effect.sync(() => {
            state = decodeState(encodeState(next))
          }),
        notify: () => Effect.succeed(false),
      }
      const s = source({ kind: "alpha", label: "Alpha label", signIn: "sign-in alpha" }, "a")
      expect(yield* pageOnce(host, [s])).toEqual([])
      expect(yield* pageOnce(host, [s])).toEqual([])
      expect(state.sources[s.kind + "\u0000" + s.key]).toEqual({ fails: 2, paged: true })
    }),
  )
})
