// The Fleet aggregate's stories: this host records the agents it admits, takes
// each peer's newest report, records a peer that stops answering once, and its
// pace counts every start in the fleet until it settles.
import { describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { fold } from "@dotfiles/decider/decider"
import * as Story from "@dotfiles/decider/story"
import {
  type Event,
  blindOf,
  BUCKET_MS,
  BUCKETS_KEEP_MS,
  bucketsFrom,
  bucketsOf,
  BUSY_FRESH_MS,
  ClaimPoll,
  Fleet,
  inflight,
  running,
  KEEP_MS,
  MissPeer,
  ownStarts,
  PeerMissed,
  PeerReported,
  peers,
  PollClaimed,
  RecordStart,
  report,
  StartRecorded,
  StartsExpired,
  TakeReport,
} from "./fleet.ts"
import { AccountId, ProviderId, type Spend } from "./provider/domain.ts"
import { Report } from "./status.ts"
import { windowReading } from "./quota.ts"

const MINUTE = 60_000
const T0 = 1_800_000_000_000
const SETTLE = 10 * MINUTE

const story = Story.make(Fleet)
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps))

const workbox = (at: number, starts: Report["starts"] = []): Report => ({ host: "bite-cristian", at, starts, readings: [] })

describe("Fleet", () => {
  test("records each agent this host admits, at the time it was admitted", () =>
    run(
      Story.clock(T0),
      Story.when(RecordStart.make({ providerID: "anthropic" })),
      Story.then(StartRecorded.make({ start: { providerID: "anthropic", at: T0 } })),
      Story.state({ starts: [{ providerID: "anthropic", at: T0 }], peers: {} }),
    ))

  test("takes a peer's newer report and ignores an older or the same one", () =>
    run(
      Story.clock(T0),
      Story.when(TakeReport.make({ peer: "workbox", report: workbox(T0 - 1000) })),
      Story.then(PeerReported.make({ peer: "workbox", report: workbox(T0 - 1000), at: T0 })),
      Story.when(TakeReport.make({ peer: "workbox", report: workbox(T0 - 1000) })),
      Story.then(),
      Story.when(TakeReport.make({ peer: "workbox", report: workbox(T0 - 5000) })),
      Story.then(),
    ))

  test("records a peer that stops answering once, keeps its last report, and takes it back when it answers", () =>
    run(
      Story.given(PeerReported.make({ peer: "workbox", report: workbox(T0 - 1000), at: T0 - 1000 })),
      Story.clock(T0),
      Story.when(MissPeer.make({ peer: "workbox", message: "ssh: connect timed out" })),
      Story.then(PeerMissed.make({ peer: "workbox", at: T0, message: "ssh: connect timed out" })),
      Story.when(MissPeer.make({ peer: "workbox", message: "ssh: connect timed out" })),
      Story.then(),
      Story.state({
        starts: [],
        peers: { workbox: { report: workbox(T0 - 1000), seenAt: T0 - 1000, missed: { since: T0, message: "ssh: connect timed out" } } },
      }),
      // The same report as before still clears the miss: the peer answers again.
      Story.when(TakeReport.make({ peer: "workbox", report: workbox(T0 - 1000) })),
      Story.then(PeerReported.make({ peer: "workbox", report: workbox(T0 - 1000), at: T0 })),
      Story.state({ starts: [], peers: { workbox: { report: workbox(T0 - 1000), seenAt: T0 } } }),
    ))

  test("forgets this host's old launch history when the next one is recorded", () =>
    run(
      Story.given(StartRecorded.make({ start: { providerID: "anthropic", at: T0 } })),
      Story.clock(T0 + KEEP_MS - 1),
      Story.when(RecordStart.make({ providerID: "anthropic" })),
      Story.then(StartRecorded.make({ start: { providerID: "anthropic", at: T0 + KEEP_MS - 1 } })),
      Story.clock(T0 + KEEP_MS + 1),
      Story.when(RecordStart.make({ providerID: "openai" })),
      Story.then<Event>(StartRecorded.make({ start: { providerID: "openai", at: T0 + KEEP_MS + 1 } }), StartsExpired.make({ before: T0 + 1 })),
      Story.state({
        starts: [
          { providerID: "anthropic", at: T0 + KEEP_MS - 1 },
          { providerID: "openai", at: T0 + KEEP_MS + 1 },
        ],
        peers: {},
      }),
    ))

  test("lets one of the host's instances read a peer at a time: a peer read lately is not read again", () =>
    run(
      Story.clock(T0),
      Story.when(ClaimPoll.make({ peer: "workbox", everyMs: 15_000 })),
      Story.then(PollClaimed.make({ peer: "workbox", at: T0 })),
      Story.clock(T0 + 14_999),
      Story.when(ClaimPoll.make({ peer: "workbox", everyMs: 15_000 })),
      Story.then(),
      // Another peer is its own claim.
      Story.when(ClaimPoll.make({ peer: "laptop", everyMs: 15_000 })),
      Story.then(PollClaimed.make({ peer: "laptop", at: T0 + 14_999 })),
      Story.clock(T0 + 15_000),
      // A report keeps when the peer was asked.
      Story.when(TakeReport.make({ peer: "workbox", report: workbox(T0) })),
      Story.then(PeerReported.make({ peer: "workbox", report: workbox(T0), at: T0 + 15_000 })),
      Story.when(ClaimPoll.make({ peer: "workbox", everyMs: 15_000 })),
      Story.then(PollClaimed.make({ peer: "workbox", at: T0 + 15_000 })),
      Story.state({
        starts: [],
        peers: { workbox: { report: workbox(T0), seenAt: T0 + 15_000, polledAt: T0 + 15_000 }, laptop: { polledAt: T0 + 14_999 } },
      }),
    ))
})

describe("the fleet's starts", () => {
  const state = fold(Fleet, [
    StartRecorded.make({ start: { providerID: "anthropic", at: T0 - 12 * MINUTE } }),
    StartRecorded.make({ start: { providerID: "anthropic", at: T0 - 2 * MINUTE } }),
    PeerReported.make({
      peer: "workbox",
      report: workbox(T0 - MINUTE, [
        { providerID: "openai", at: T0 - 3 * MINUTE },
        { providerID: "anthropic", at: T0 - 11 * MINUTE },
        // A clock far ahead of this one's: not counted.
        { providerID: "anthropic", at: T0 + 5 * MINUTE },
      ]),
      at: T0 - MINUTE,
    }),
    PeerMissed.make({ peer: "laptop", at: T0 - MINUTE, message: "no route to host" }),
  ])

  test("count this host's and every peer's starts within the settle time", () => {
    expect(inflight(state, T0, SETTLE)).toEqual([
      { providerID: "anthropic", at: T0 - 2 * MINUTE },
      { providerID: "openai", at: T0 - 3 * MINUTE },
    ])
    expect(ownStarts(state, T0, SETTLE)).toEqual([{ providerID: "anthropic", at: T0 - 2 * MINUTE }])
  })

  test("a report carries only this host's own starts and busy sessions, never a peer's, so nothing counts twice", () => {
    expect(report(state, "mac", T0, SETTLE, [], ["anthropic", "openai"])).toEqual({
      host: "mac",
      at: T0,
      starts: [{ providerID: "anthropic", at: T0 - 2 * MINUTE }],
      busy: ["anthropic", "openai"],
      readings: [],
    })
  })

  test("the agents running are the sessions busy now on this host and on each peer that answered lately, however long ago they started", () => {
    // The workbox has run two sessions for hours: no start of the last hour, and both count while it answers.
    const busy = fold(Fleet, [
      PeerReported.make({ peer: "workbox", report: { ...workbox(T0 - MINUTE), busy: ["anthropic", "anthropic"] }, at: T0 - MINUTE }),
      PeerReported.make({ peer: "laptop", report: { ...workbox(T0 - MINUTE), host: "laptop", busy: [] }, at: T0 - MINUTE }),
    ])
    expect(running(busy, ["anthropic"], T0)).toEqual({ busy: ["anthropic", "anthropic", "anthropic"], hosts: 2 })
    // Nothing busy here: this host still counts as one.
    expect(running(busy, [], T0)).toEqual({ busy: ["anthropic", "anthropic"], hosts: 2 })
    // A peer not heard from within BUSY_FRESH_MS runs nothing known.
    expect(running(busy, ["anthropic"], T0 - MINUTE + BUSY_FRESH_MS + 1)).toEqual({ busy: ["anthropic"], hosts: 1 })
    // A peer older than the field reports no busy sessions.
    expect(running(state, [], T0)).toEqual({ busy: [], hosts: 1 })
  })

  test("the pane's rows name each peer's host, its starts that count and since when it is missed", () => {
    expect(peers(state, ["workbox", "laptop", "studio"], T0, SETTLE)).toEqual([
      { name: "workbox", host: "bite-cristian", seenAt: T0 - MINUTE, starts: 1 },
      { name: "laptop", starts: 0, missed: { since: T0 - MINUTE, message: "no route to host" } },
      { name: "studio", starts: 0 },
    ])
  })

  test("fleet reports carry reported, absent, and unknown window states; an older host without absent decodes as unknown", () => {
    const codec = Schema.fromJsonString(Report)
    const modern: Report = {
      host: "workbox",
      at: T0,
      starts: [],
      readings: [
        {
          pool: "anthropic",
          credentialID: "cred-ultra",
          reading: { at: T0, windows: [{ name: "7d", utilization: 0.3, resetAt: T0 + 10 * MINUTE }], absent: [{ name: "5h", at: T0 }], unrecognised: [] },
        },
      ],
    }
    const decoded = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(modern))
    const reading = Option.fromUndefinedOr(decoded.readings[0]?.reading)
    expect(Option.map(reading, (item) => [windowReading(item, "7d")._tag, windowReading(item, "5h")._tag])).toEqual(Option.some(["Reported", "Absent"]))
    const olderJson = `{"host":"old-host","at":${T0},"starts":[],"readings":[{"pool":"anthropic","credentialID":"cred-old","reading":{"at":${T0},"windows":[{"name":"7d","utilization":0.3}]}}]}`
    const older = Option.fromUndefinedOr(Schema.decodeUnknownSync(codec)(olderJson).readings[0]?.reading)
    expect(Option.map(older, (item) => [windowReading(item, "7d")._tag, windowReading(item, "5h")._tag])).toEqual(Option.some(["Reported", "Unknown"]))
  })
})

// ── The tokens a host tells its peers ──

describe("the report's tokens by kind", () => {
  const provider = ProviderId.make("law-provider")
  const spendOf = (id: string, account: string, family: string, at: number): Spend => ({ id, provider, account: AccountId.make(account), family, at, tokens: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } })
  /** A report as a host older than the field writes it: sums on a login, no tokens by kind. */
  const older: Report = {
    host: "law-host-old",
    at: T0,
    starts: [{ providerID: "anthropic", at: T0 - MINUTE, id: "law-launch" }],
    launchProtocol: 1,
    busy: ["anthropic"],
    readings: [],
    plans: { claims: [], spends: [] },
    limits: { since: T0 - 60 * MINUTE, rows: [{ key: "law-pool|law-login-a|7d|1800500000000", sums: { big: { w: 2, raw: 3 } } }, { key: "law-pool|law-login-a|5h|1800100000000", sums: { big: { w: 1, raw: 1 } } }] },
  }
  const newer: Report = { ...older, host: "law-host-new", spends: bucketsOf("law-host-new", [spendOf("m1", "law-login-a", "big", T0 - 7 * MINUTE)], T0) }

  test("the report's keys are today's and the one new optional field, in their order", () => {
    expect(Object.keys(Report.fields)).toEqual(["host", "at", "starts", "launchProtocol", "busy", "readings", "plans", "limits", "spends", "antigravity"])
  })

  test("an older reader takes a newer writer's report: the field is ignored and every old field decodes to the same bytes", () => {
    const { spends: _spends, ...fields } = Report.fields
    const OldWire = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct(fields) }))
    const NewWire = Schema.fromJsonString(Schema.Struct({ output: Report }))
    const { spends: _told, ...without } = newer
    const bytes = (wire: string) => Schema.encodeSync(OldWire)(Schema.decodeUnknownSync(OldWire)(wire))
    // what an older reader keeps of a newer writer's report is, byte for byte, what it keeps of the same report without the field
    expect(bytes(Schema.encodeSync(NewWire)({ output: newer }))).toBe(bytes(Schema.encodeSync(NewWire)({ output: without })))
    expect(Schema.decodeUnknownSync(OldWire)(Schema.encodeSync(NewWire)({ output: newer }))).toEqual({ output: without })
  })

  test("a newer reader takes an older writer's report: its span on each login it has sums on is blind", () => {
    const { limits: _limits, ...unsummed } = older
    expect(Schema.decodeUnknownSync(Report)(older)).toEqual(older)
    expect(blindOf(older, Option.some(T0 - 5 * MINUTE))).toEqual([{ pool: "law-pool", account: AccountId.make("law-login-a"), from: T0 - 5 * MINUTE, to: T0 }])
    expect(blindOf(older, Option.none())).toEqual([{ pool: "law-pool", account: AccountId.make("law-login-a"), from: T0 - 60 * MINUTE, to: T0 }])
    expect([blindOf(newer, Option.none()), blindOf({ ...newer, spends: [] }, Option.none()), blindOf(unsummed, Option.none())]).toEqual([[], [], []])
  })

  test("a bucket is the host's tokens by kind of one login and family in one 5-minute bucket, at its end", () => {
    const start = Math.floor((T0 - 7 * MINUTE) / BUCKET_MS) * BUCKET_MS
    const spends = [spendOf("m1", "law-login-a", "big", T0 - 7 * MINUTE), spendOf("m2", "law-login-a", "big", T0 - 6 * MINUTE - 1), spendOf("m3", "law-login-a", "small", T0 - 7 * MINUTE)]
    const buckets = bucketsOf("law-host", spends, T0)
    expect(buckets.map((bucket) => [bucket.id, bucket.at, bucket.tokens.output])).toEqual([[`law-host:law-login-a:big:${start}`, start + BUCKET_MS, 8], [`law-host:law-login-a:small:${start}`, start + BUCKET_MS, 4]])
    // a bucket another host told is never told again as this host's own
    expect(bucketsOf("law-host-c", [...spends, ...buckets], T0)).toEqual(bucketsOf("law-host-c", spends, T0))
    // a peer's report gives only its own buckets
    expect(bucketsFrom({ ...older, host: "law-host", spends: [...buckets, ...bucketsOf("law-host-c", spends, T0)] })).toEqual(buckets)
  })

  test("the field never exceeds its bound: per login and family, the buckets of the last day at most", () => {
    const logins = ["law-login-a", "law-login-b", "law-login-c"]
    const families = ["big", "small"]
    const spends = logins.flatMap((login) => families.flatMap((family) => Array.from({ length: 3 * 24 * 60 }, (_, minute) => spendOf(`${login}-${family}-${minute}`, login, family, T0 - 2 * BUCKETS_KEEP_MS + minute * MINUTE + 7))))
    for (const now of [T0, T0 - BUCKETS_KEEP_MS / 2 + 1, T0 + 3 * MINUTE]) {
      const buckets = bucketsOf("law-host", spends, now)
      expect(buckets.length).toBeLessThanOrEqual(logins.length * families.length * (BUCKETS_KEEP_MS / BUCKET_MS))
      expect(buckets.every((bucket) => bucket.at - BUCKET_MS > now - BUCKETS_KEEP_MS && bucket.at - BUCKET_MS <= now)).toBe(true)
    }
    expect(bucketsOf("law-host", spends, T0 + BUCKET_MS - 1).length).toBe(logins.length * families.length * (BUCKETS_KEEP_MS / BUCKET_MS))
  })

  test("the report tells the host's buckets when its state holds them, and no field when it holds none", () => {
    const spends = bucketsOf("law-host", [spendOf("m1", "law-login-a", "big", T0 - MINUTE)], T0)
    expect(report({ starts: [], peers: {}, spends }, "law-host", T0, SETTLE, [], []).spends).toEqual(spends)
    expect("spends" in report({ starts: [], peers: {} }, "law-host", T0, SETTLE, [], [])).toBe(false)
  })
})
