// The Antigravity provider keeps the laws every provider's Layer owes, over a
// fake read authority of its own: its start gate, its pane limit line, its
// sign-in mark and its peer report. No law reaches Google, a token or the
// state file on the host.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Clock, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import { AccountId, Answer, familyOf, kindsOf, priceOf, rolling, windowOfKey } from "../provider/domain.ts"
import { gateLaws, type GateProbe, providerLaws, type ProbeWindow, reportLaws, type ReportProbe, signInLaws, T0 } from "../provider/laws.ts"
import { type PeerReport, PoolProvider } from "../provider/service.ts"
import { GateDecision } from "./gate.ts"
import { LoginRead } from "./logins.ts"
import * as Antigravity from "./provider.ts"
import { type AntigravityReport, type HostReading, peerReport, Span as GroupSpan, WireWhy } from "./report.ts"
import { Answer as GroupAnswer } from "./state.ts"

const SECRET = "antigravity-law-secret-0001"

const decodeSpan = Schema.decodeUnknownOption(GroupSpan)

/** A scripted window `<span>:<group>` as the group's window of the authority's report. */
const groupWindows = (windows: ReadonlyArray<ProbeWindow>): HostReading["windows"] =>
  windows.flatMap((window) =>
    Option.toArray(
      Option.map(
        Option.all({ group: Option.flatMap(windowOfKey(window.key), (found) => found.model), span: decodeSpan(window.key.split(":")[0]) }),
        ({ group, span }) => ({ group, label: group, span, used: window.used, resetAt: window.resetsAt }),
      ),
    ),
  )

const admitted = GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: GroupAnswer.cases.Open.make({}), geminiFleetCount: 0, geminiAgentCount: 0 })
const held = GateDecision.cases.Held.make({ group: "gemini", why: "gemini-cap-fleet", retryAt: 0, reason: "the fleet's Gemini agents are all busy", answer: GroupAnswer.cases.Open.make({}), geminiFleetCount: 8, geminiAgentCount: 1 })

/** The fake read authority's world: the accounts it holds a sign-in for, their windows, a backend that fails, a gate that is full, and the readings other hosts carried. */
interface World {
  readonly signed: Array<AccountId>
  readonly windows: Map<AccountId, ReadonlyArray<ProbeWindow>>
  failing: boolean
  /** The accounts whose sign-in the authority still holds but reads as expired. */
  readonly expired: Set<AccountId>
  full: boolean
  carried: Option.Option<Queue.Queue<{ readonly account: AccountId; readonly reading: HostReading }>>
}

/** A probe of the Antigravity Layer, with the authority's own hand on its world: a sign-in it still holds but reads as expired. */
interface Probe extends GateProbe, ReportProbe {
  readonly expire: (account: AccountId, expired: boolean) => Effect.Effect<void>
}

/** A probe of the Antigravity Layer: the provider laws, the gate, the sign-in mark and the peer report, over one fake authority. */
const probeOf = (): Probe => {
  const world: World = { signed: [], windows: new Map(), failing: false, expired: new Set(), full: false, carried: Option.none() }
  /** This host's own record, once it has read its accounts. */
  let record: Option.Option<AntigravityReport> = Option.none()
  const carried = Effect.sync(() => Option.getOrThrow(world.carried))
  const report: PeerReport = peerReport({ report: Effect.sync(() => record), status: () => Effect.succeed({ lines: [] }) })
  /** Why the authority's read of an account fails: its sign-in expired, else the backend unreachable. */
  const whyOf = (account: AccountId): WireWhy => {
    if (world.expired.has(account)) return WireWhy.cases.SignInExpired.make({})
    return WireWhy.cases.RequestFailed.make({ why: "unreachable" })
  }
  const sourceOf = (account: AccountId): Antigravity.Signed["source"] => ({
    read: () => Effect.succeed({ note: "read", lines: [] }),
    report: Effect.map(
      Clock.currentTimeMillis,
      (now): AntigravityReport => ({
        host: "law-host",
        at: now,
        readableSignIn: world.signed.includes(account),
        limits: [],
        ...Option.match(Option.liftPredicate(now, () => !world.failing && !world.expired.has(account)), {
          onNone: () => ({
            failure: { at: now, why: whyOf(account) },
          }),
          onSome: (at) => ({ reading: { at, host: "law-host", windows: groupWindows(Option.getOrElse(Option.fromUndefinedOr(world.windows.get(account)), () => [])) } }),
        }),
      }),
    ),
    gate: () => {
      if (world.full) return Effect.succeed(held)
      return Effect.succeed(admitted)
    },
  })
  return {
    layer: Layer.unwrap(
      Effect.map(Queue.unbounded<{ readonly account: AccountId; readonly reading: HostReading }>(), (made) => {
        world.carried = Option.some(made)
        return Antigravity.layer.pipe(
          Layer.provide(
            Layer.succeed(
              Antigravity.Sources,
              Antigravity.Sources.of({
                signedIn: Effect.sync(() => world.signed.map((account) => ({ account, label: `${account}@example.test`, source: sourceOf(account) }))),
                carried: Stream.fromQueue(made),
                report,
              }),
            ),
          ),
        )
      }),
    ),
    secret: SECRET,
    signIn: (account, windows) =>
      Effect.sync(() => {
        if (!world.signed.includes(account)) world.signed.push(account)
        world.windows.set(account, windows)
      }),
    signOut: (account) => Effect.sync(() => void world.signed.splice(0, world.signed.length, ...world.signed.filter((each) => each !== account))),
    fail: Effect.sync(() => void (world.failing = true)),
    mend: Effect.sync(() => void (world.failing = false)),
    expire: (account, expired) =>
      Effect.sync(() => {
        if (expired) world.expired.add(account)
        else world.expired.delete(account)
      }),
    saturate: Effect.sync(() => void (world.full = true)),
    drain: Effect.sync(() => void (world.full = false)),
    carry: (account, windows) => Effect.flatMap(carried, (made) => Queue.offer(made, { account, reading: { at: T0, host: "peer-host", windows: groupWindows(windows) } })),
    read: Effect.sync(() => void (record = Option.some({ host: "law-host", at: T0, readableSignIn: true, limits: [] }))),
    limited: (until) => Answer.Line({ text: `Individual quota reached for ${SECRET}. Resets in ${(until - T0) / 1000}s.`, model: Option.some("gemini-3-pro") }),
    ordinary: Answer.Line({ text: "Working on it", model: Option.some("gemini-3-pro") }),
  }
}

const NAME = "the Antigravity provider over each account's read authority"

providerLaws(NAME, probeOf)
signInLaws(NAME, probeOf)
gateLaws(NAME, probeOf)
reportLaws(NAME, probeOf)

describe("the Antigravity provider's sign-in mark", () => {
  const A = AccountId.make("law-account-a")
  const probe = probeOf()
  it.effect.layer(probe.layer)("an account the authority still lists but reads as expired is marked, until it reads again", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        const marks = Effect.map(provider.accounts(true), (accounts) => accounts.map((account) => [account.id, account.signIn === true]))
        yield* probe.signIn(A, [])
        yield* probe.expire(A, true)
        expect((yield* Effect.flip(provider.usage(A))).cause).toBe("signed-out")
        expect(yield* marks).toEqual([[A, true]])
        yield* probe.expire(A, false)
        yield* provider.usage(A)
        expect(yield* marks).toEqual([[A, false]])
      })))
})

describe("the Antigravity provider's pane limit line", () => {
  test("names the quota group of the model it was reached on, until the reset the text gives", () => {
    const line = Answer.Line({ text: "Third-party quota reached. Resets in 30s.", model: Option.some("claude-sonnet-4-6") })
    expect(Antigravity.limitOf(line, T0)).toEqual(Option.some({ kind: "usage-limit", scope: "model", model: "claude-gpt", until: T0 + 30_000 }))
    const body = Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("Third-party quota reached. Resets in 30s."), model: Option.some("claude-sonnet-4-6") })
    expect(Antigravity.limitOf(body, T0)).toEqual(Antigravity.limitOf(line, T0))
  })

  test("is the account's when the model names no group, and none for an ordinary answer", () => {
    expect(Antigravity.limitOf(Answer.Line({ text: "quota exceeded", model: Option.some("law-model") }), T0)).toEqual(Option.some({ kind: "usage-limit", scope: "account" }))
    expect(Antigravity.limitOf(Answer.Line({ text: "Working on it", model: Option.some("gemini-3-pro") }), T0)).toEqual(Option.none())
  })
})

describe("the Antigravity provider's usage is each agy login's agy usage --json", () => {
  const A = AccountId.make("law-login-a")
  const answers: Array<LoginRead> = []
  const source: Antigravity.Signed["source"] = {
    read: () => Effect.die("the read authority is not read for a login"),
    report: Effect.die("the read authority is not read for a login"),
    gate: () => Effect.succeed(admitted),
  }
  const layer = Antigravity.layer.pipe(
    Layer.provide(Layer.succeed(Antigravity.Sources, Antigravity.Sources.of({ signedIn: Effect.succeed([{ account: A, source, usage: Effect.sync(() => answers.shift() ?? LoginRead.cases.NotRead.make({ failure: "unknown" })) }]), carried: Stream.empty }))),
  )
  it.effect.layer(layer)("a read is its windows; a home with no sign-in is marked; no reading is unread", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        answers.push(LoginRead.cases.Read.make({ windows: [{ group: "gemini", label: "Gemini Models", span: "7d", used: 0.25, resetAt: T0 + 1000 }] }))
        const usage = yield* provider.usage(A)
        expect(usage.windows).toEqual([{ span: rolling(10_080), model: "gemini", used: 0.25, resetsAt: T0 + 1000 }])
        answers.push(LoginRead.cases.SignedOut.make({}))
        expect((yield* Effect.flip(provider.usage(A))).cause).toBe("signed-out")
        expect((yield* provider.accounts(true)).map((account) => account.signIn === true)).toEqual([true])
        answers.push(LoginRead.cases.NotRead.make({ failure: "network" }))
        expect((yield* Effect.flip(provider.usage(A))).cause).toBe("unknown")
      })))

  test("its data weighs agy's Gemini models as one family, three kinds, priced by their rows", () => {
    expect(familyOf([Antigravity.provider], "gemini-4-neon-high")).toBe("Gemini")
    expect(familyOf([Antigravity.provider], "gemini-helium-high")).toBe("Gemini")
    expect(familyOf([Antigravity.provider], "gemini-3-pro")).toBe("gemini-3-pro")
    expect(kindsOf(Antigravity.provider)).toEqual(["input", "cacheRead", "output"])
    expect(priceOf([Antigravity.provider], "gemini-4-carbon")).toEqual(Option.some([2, 2, 0.2, 12]))
    expect(priceOf([Antigravity.provider], "gemini-helium-high")).toEqual(Option.some([2, 2, 0.2, 12]))
  })
})
