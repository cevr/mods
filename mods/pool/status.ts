// The pool's own RPC, which other mods read: orchestrate asks `pace` before a
// new agent starts, the status pane draws `status`, and the status sidebar
// draws `session`, the account one session is on, and `alerts`, the logins
// that need a sign-in and a token endpoint that keeps failing; the cache mod
// reads `logins`, the login each of a session's steps went out on. Orchestrate
// tells it each new agent it `started`; the pool on another host of ours reads
// `report`, this host's recent starts and readings, and the status pane draws
// `fleet`, the peers it reads. The definition is the wire contract; the
// schemas below describe the answers of the older methods. No answer carries
// a secret.
import { Array as Arr, type Effect, Match, Option, Schema } from "effect"
import { Hold } from "./hold.ts"
import { QuotaReading, UsageReadFailure } from "./quota.ts"
import { HeldSendAnswer } from "./refuse.ts"
import { Claim, Reset, Spend } from "./resets.ts"
import { NoPoolLogin } from "./pace.ts"
import { REPORT_FIELDS, REPORT_METHODS } from "./provider/catalog.ts"
import { Spend as TokenSpend } from "./provider/domain.ts"
import type { Worth } from "./provider/service.ts"
export const LaunchRequest = Schema.Struct({
  providerID: Schema.String, model: Schema.String, sessionID: Schema.String, launchID: Schema.String,
  /** An orchestrator's forced start (orchestrate decides who may force): decided past the pool's spend-evenly lines alone. */
  force: Schema.optionalKey(Schema.Boolean),
  /**
   * The next try of a start whose last reservation went unanswered (its caller gave up waiting): a peer this host found
   * silent and has not heard since passes at once, however long ago it was found so. A silent peer costs a start one
   * wait, not one each try, whatever a stalled loop does to the time between them.
   */
  retry: Schema.optionalKey(Schema.Boolean),
})
export type LaunchRequest = typeof LaunchRequest.Type
export { Hold } from "./hold.ts"

/** The keepWarm method's question: the session a keep-warm ping read the cache of, and what it cost (USD). */
export const KeepWarmSpent = Schema.Struct({ sessionID: Schema.String, cost: Schema.Number, login: Schema.optionalKey(Schema.String) })
export type KeepWarmSpent = typeof KeepWarmSpent.Type

/** The move method's question: the session, the provider and model of its next request, and the agent it runs under. */

export const MoveQuery = Schema.Struct({
  sessionID: Schema.String,
  providerID: Schema.String,
  model: Schema.String,
  agent: Schema.optionalKey(Schema.String),
})
export type MoveQuery = typeof MoveQuery.Type

/**
 * The move method's answer: `moving` when the request would leave the login its cache lives on (`from`) for `to`;
 * `fromServes` when `from` is not held, so it can still serve one request (a compaction on its warm cache).
 */
export const MoveAnswer = Schema.Union([
  Schema.Struct({ moving: Schema.Literal(false) }),
  Schema.Struct({ moving: Schema.Literal(true), from: Schema.String, to: Schema.String, fromServes: Schema.Boolean }),
])
export type MoveAnswer = typeof MoveAnswer.Type

/** The pool's own RPC: each pooled provider's accounts, holds and readings. No secrets. */
export const POOL_STATUS = {
  id: "dotfiles-opencode.pool",
  methods: {
    pace: {
      input: {
        type: "object",
        properties: { providerID: { type: "string" }, model: { type: "string" }, sessionID: { type: "string" }, dispatch: { type: "boolean" }, force: { type: "boolean" } },
        required: ["providerID"],
      },
      output: { type: "object" },
    },
    heldSend: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(HeldSendAnswer),
    },
    handoff: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string" }, sessionID: { type: "string" }, model: { type: "string" },
          kind: { type: "string" }, agent: { type: "string" }, candidate: { type: "string" },
          keepalive: { type: "boolean" }, stepID: { type: "string" },
        },
        required: ["providerID", "sessionID", "model", "kind", "agent", "candidate"],
      },
      output: { type: "object" },
    },
    status: { input: { type: "object" }, output: { type: "object" } },
    session: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, providerID: { type: "string" } },
        required: ["sessionID"],
      },
      output: { type: "object" },
    },
    alerts: { input: { type: "object" }, output: { type: "object" } },
    logins: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: { type: "object" },
    },
    started: { input: { type: "object", properties: { providerID: { type: "string" }, model: { type: "string" }, launchID: { type: "string" }, sessionID: { type: "string" } }, required: ["providerID"] }, output: { type: "object" } },
    reserveLaunch: { input: Schema.toStandardSchemaV1(LaunchRequest), output: { type: "object" } },
    bindLaunch: { input: { type: "object", properties: { launchID: { type: "string" }, sessionID: { type: "string" } }, required: ["launchID", "sessionID"] }, output: { type: "object" } },
    /**
     * An orchestrator's forced start ran as `sessionID` on `providerID` (model.ts `forceRun`); the answer names the pool it is
     * forced on. `force: false`: a new start of the session did not ask force, and its run is unforced.
     */
    forceRun: { input: { type: "object", properties: { providerID: { type: "string" }, sessionID: { type: "string" }, force: { type: "boolean" } }, required: ["providerID", "sessionID"] }, output: { type: "object" } },
    report: { input: { type: "object" }, output: { type: "object" } },
    fleet: { input: { type: "object" }, output: { type: "object" } },
    resets: { input: { type: "object" }, output: { type: "object" } },
    /** A peer asks for, or releases, an account's claim lease (lease.ts `LeaseMessage`); the answer is a `LeaseAnswer`. */
    lease: { input: { type: "object" }, output: { type: "object" } },
    /** The limit tally (limits.ts `Tally`) and its one line, `{ tally?, line? }`, and beside it where each window stands by the kept tokens (`worth`, `worthLine`). */
    limits: { input: { type: "object" }, output: { type: "object" } },
    /** Start, end, read or plan a push (push.ts `PushRequest`); the answer is a `PushAnswer`. A peer's `pool_push` forwards here over SSH. */
    push: { input: { type: "object" }, output: { type: "object" } },
    /** A keep-warm ping's cost (`KeepWarmSpent`): recorded on the session's login as a keep-warm step, never a turn's. */
    keepWarm: {
      input: Schema.toStandardSchemaV1(KeepWarmSpent),
      output: { type: "object" },
    },
    /** Whether a session's next request would leave the login its cache lives on (`MoveQuery`, `MoveAnswer`); asked, nothing taken. */
    move: {
      input: Schema.toStandardSchemaV1(MoveQuery),
      output: Schema.toStandardSchemaV1(MoveAnswer),
    },
    /** Each reporting provider's own method, under its id (provider/catalog.ts `REPORT_METHODS`): its question and answer pass through unread. */
    ...REPORT_METHODS,
  },
  events: {},
} as const

/**
 * The owner's own hand on the pool (cmd/pool/lift.ts), apart from the status protocol every plugin reads: no tool offers
 * or forwards it. `holds`: every live hold (`{ holds: HeldRow[] }`, model.ts). `lift`: a `LiftRequest`, answered
 * with a `LiftAnswer`.
 */
export const POOL_HAND = {
  id: "dotfiles-opencode.pool-hand",
  methods: {
    holds: { input: { type: "object" }, output: { type: "object" } },
    lift: { input: { type: "object", properties: { pool: { type: "string" }, account: { type: "string" }, model: { type: "string" } }, required: ["pool"] }, output: { type: "object" } },
    /** Give an instabox box the pool (cmd/pool/box-endpoint.ts): a grant of its providers, its forward, its token file and provider config. */
    boxOpen: { input: { type: "object", properties: { box: { type: "string" }, session: { type: "string" }, provider: { type: "string" }, providers: { type: "array", items: { type: "string" } } }, required: ["box", "session"] }, output: { type: "object" } },
    /** End a box's grant: its forward, its key in the box and at home, its token. */
    boxClose: { input: { type: "object", properties: { box: { type: "string" } }, required: ["box"] }, output: { type: "object" } },
    /** The grants held now. */
    boxList: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const

/** One account as the status method reports it. */
export const AccountStatus = Schema.Struct({
  credentialID: Schema.String,
  hold: Schema.optionalKey(Hold),
  /** The models the provider refused on this account alone, by model id, each until its hold ends; the account serves its other models. */
  modelHolds: Schema.optionalKey(Schema.Record(Schema.String, Hold)),
  reading: Schema.optionalKey(QuotaReading),
  measurement: Schema.optionalKey(Schema.Literals(["measured", "unmeasured"])),
  usageReadFailure: Schema.optionalKey(UsageReadFailure),
  /** USD recorded on it in the window. */
  load: Schema.Number,
  /** Sessions whose run or cache is on it now. */
  live: Schema.Number,
  noRoom: Schema.Boolean,
})
export type AccountStatus = typeof AccountStatus.Type

/** A store outside OpenCode whose logins join a pool: what it lists, and the labels it leaves alone. */
export const SourceStatus = Schema.Struct({
  kind: Schema.Literal("store"),
  dir: Schema.String,
  accounts: Schema.Array(Schema.String),
  skipped: Schema.Array(Schema.Struct({ label: Schema.String, reason: Schema.String })),
})
export type SourceStatus = typeof SourceStatus.Type

/** One pool in the status answer; `sources` only when the pool has any. */
export const PoolEntry = Schema.Struct({
  accounts: Schema.Array(AccountStatus),
  sources: Schema.optionalKey(Schema.Array(SourceStatus)),
  untrackedRoutes: Schema.optionalKey(Schema.Record(Schema.String, NoPoolLogin)),
})
export type PoolEntry = typeof PoolEntry.Type

/** The status method's answer: each pool by its integration id. */
export const PoolsStatus = Schema.Record(Schema.String, PoolEntry)
export type PoolsStatus = typeof PoolsStatus.Type

/**
 * The session method's question: which account `sessionID` is on, in the pool
 * of `providerID`, or, without one, in the pool its newest request went through.
 */
export const SessionQuery = Schema.Struct({
  sessionID: Schema.String,
  providerID: Schema.optionalKey(Schema.String),
})
export type SessionQuery = typeof SessionQuery.Type

/**
 * The account a session is on: `placed` when its newest primary request went
 * out on it, `next` when it has sent none yet and this is the pool's pick for
 * its first. `label` is the login's name as its store lists it (an OpenCode
 * login's label, a login store account's slot), never a token.
 */
export const SessionAccount = Schema.Struct({
  pool: Schema.String,
  credentialID: Schema.String,
  label: Schema.String,
  on: Schema.Literals(["placed", "next"]),
  hold: Schema.optionalKey(Hold),
  reading: Schema.optionalKey(QuotaReading),
})
export type SessionAccount = typeof SessionAccount.Type

/** The session method's answer: no `account` when the provider is not pooled or the pool has none to name. */
export const SessionAnswer = Schema.Struct({ account: Schema.optionalKey(SessionAccount) })
export type SessionAnswer = typeof SessionAnswer.Type

/** What the token endpoint said when it last failed a trade: its status, `server` and `retry-after`; none when it did not answer. */
export const RefreshCause = Schema.Struct({
  status: Schema.optionalKey(Schema.Number),
  server: Schema.optionalKey(Schema.String),
  retryAfter: Schema.optionalKey(Schema.String),
})
export type RefreshCause = typeof RefreshCause.Type

/**
 * A pooled login whose refresh token the token endpoint refused: it serves
 * nothing until its owner signs it in again, into `slot`, the file that
 * holds it. `since` is the first refusal (epoch ms).
 */
export const LostLogin = Schema.Struct({
  pool: Schema.String,
  credentialID: Schema.String,
  label: Schema.String,
  since: Schema.Number,
  slot: Schema.String,
})
export type LostLogin = typeof LostLogin.Type

/**
 * An outside store none of whose refreshes has gone through for a sustained
 * while: every trade since `since` failed as unavailable, the last at
 * `lastAt`, the endpoint's last word `cause`.
 */
export const RefreshOutage = Schema.Struct({
  pool: Schema.String,
  dir: Schema.String,
  since: Schema.Number,
  lastAt: Schema.Number,
  failures: Schema.Number,
  cause: Schema.optionalKey(RefreshCause),
})
export type RefreshOutage = typeof RefreshOutage.Type

/** The alerts method's answer: every pool's lost logins and refresh outages. No token. */
export const Alerts = Schema.Struct({
  lost: Schema.Array(LostLogin),
  outages: Schema.Array(RefreshOutage),
})
export type Alerts = typeof Alerts.Type

/** The logins method's question: the login each step of `sessionID` went out on. */
export const LoginsQuery = Schema.Struct({ sessionID: Schema.String })
export type LoginsQuery = typeof LoginsQuery.Type

/**
 * One priced step of a session: the assistant message it wrote and the login
 * (credential id, never a token) its request went out on, in the pool `pool`.
 */
export const StepLogin = Schema.Struct({
  pool: Schema.String,
  messageID: Schema.String,
  credentialID: Schema.String,
})
export type StepLogin = typeof StepLogin.Type

/**
 * The logins method's answer: each step of the session the pools recorded in
 * their window, oldest first. A step from before the pool named its message is
 * left out.
 */
export const SessionLogins = Schema.Struct({ steps: Schema.Array(StepLogin) })
export type SessionLogins = typeof SessionLogins.Type

/** The started method's question: a new agent was admitted on `providerID`. */
export const StartedQuery = Schema.Struct({
  providerID: Schema.String,
  model: Schema.optionalKey(Schema.String),
  launchID: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
})
export type StartedQuery = typeof StartedQuery.Type

/** A new agent admitted on `providerID` at `at` (epoch ms). */
export const Start = Schema.Struct({
  providerID: Schema.String, at: Schema.Number,
  id: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  /** The estimate frozen when this launch was admitted, as a share of one week. */
  cost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * The launching host does not pace this provider, so it set no price. A host that paces the provider counts the
   * launch at its own launch estimate for the model (launch-admission.md). A start with neither field comes from an
   * older host and counts at the reader's floor.
   */
  unpaced: Schema.optionalKey(Schema.Literal(true)),
})
export type Start = typeof Start.Type

/** A reading of one login of the pool `pool`, as the host that took it holds it. */
export const SharedReading = Schema.Struct({ pool: Schema.String, credentialID: Schema.String, reading: QuotaReading })
export type SharedReading = typeof SharedReading.Type

/**
 * The records each login's line is built from (resets.ts `pacePlans`), as one
 * host holds them: the claims it made, each with the readings around it (its
 * observation), and the requests it admitted on a claim's room. Fleet state:
 * every host builds every line from the fleet's merged records (fleet-plans.ts).
 */
export const PlanRecords = Schema.Struct({ claims: Schema.Array(Claim), spends: Schema.Array(Spend) })
export type PlanRecords = typeof PlanRecords.Type

/**
 * The report method's answer, what a peer host reads of this one: the agents
 * it admitted in the last few minutes (their spend may not show in a reading
 * yet), the provider of each of its sessions busy now (the agents running,
 * for the reset forecast; none from a host older than the field) and its
 * newest readings, at `at` on `host`. Never a token.
 */
export const Report = Schema.Struct({
  host: Schema.String,
  at: Schema.Number,
  starts: Schema.Array(Start),
  /** Positive capability witness: starts are durably reserved under fleet negotiation. */
  launchProtocol: Schema.optionalKey(Schema.Literal(1)),
  busy: Schema.optionalKey(Schema.Array(Schema.String)),
  readings: Schema.Array(SharedReading),
  /** The host's own line records (`PlanRecords`); none from a host older than the field, whose lines the fleet cannot share. */
  plans: Schema.optionalKey(PlanRecords),
  /** The tokens the host sent on each open row of the limit tally (limits.ts), from a host that keeps one. */
  limits: Schema.optionalKey(
    Schema.Struct({
      since: Schema.Number,
      rows: Schema.Array(
        Schema.Struct({ key: Schema.String, sums: Schema.Record(Schema.String, Schema.Struct({ w: Schema.Number, raw: Schema.Number })) }),
      ),
    }),
  ),
  /** The host's own tokens by kind (fleet.ts `bucketsOf`): per login and family, one spend per 5-minute bucket of the last day. None from a host older than the field: its span is blind (fleet.ts `blindOf`). */
  spends: Schema.optionalKey(Schema.Array(TokenSpend)),
  /** Each reporting provider's own record, under its id (provider/catalog.ts `REPORT_FIELDS`), carried opaquely: future fields never drop the peer's pool data, and none is a token or path. */
  ...REPORT_FIELDS,
})
export type Report = typeof Report.Type

/**
 * One peer host as the fleet method reports it: the host its last report came
 * from and when, the agents it admitted that still count, and, while it cannot
 * be read, since when and why.
 */
export const PeerStatus = Schema.Struct({
  name: Schema.String,
  host: Schema.optionalKey(Schema.String),
  seenAt: Schema.optionalKey(Schema.Number),
  starts: Schema.Number,
  missed: Schema.optionalKey(Schema.Struct({ since: Schema.Number, message: Schema.String })),
})
export type PeerStatus = typeof PeerStatus.Type

/** The fleet method's answer: this host, its own starts that still count, and each peer. */
export const FleetStatus = Schema.Struct({
  host: Schema.String,
  starts: Schema.Number,
  settleMinutes: Schema.Number,
  peers: Schema.Array(PeerStatus),
  /** Which line the pace is on (fleet-plans.ts `lineText`): shared with the peers, or the week's own while one cannot be read. None from an older host. */
  line: Schema.optionalKey(Schema.String),
})
export type FleetStatus = typeof FleetStatus.Type

/**
 * The resets method's answer: each hold's reset as it is worked, newest
 * first, and the claims made, newest first; each pool's use-or-lose forecast
 * (push.ts `forecastText`) when a reset would expire unused at the current
 * burn, and each push active on the host (push.ts `pushText`), as lines.
 */
export const ResetsStatus = Schema.Struct({
  resets: Schema.Array(Reset),
  claims: Schema.Array(Claim),
  forecast: Schema.optionalKey(Schema.Array(Schema.String)),
  pushes: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ResetsStatus = typeof ResetsStatus.Type

/** Where one account's window stands, as `Worth` answers it. */
export type Standing = Effect.Success<ReturnType<Worth["Service"]["standing"]>>

/** One account with kept tokens, and where it stands in each window of its provider's meter. */
export interface AccountStanding {
  readonly provider: string
  readonly account: string
  readonly windows: ReadonlyArray<{ readonly window: string; readonly standing: Standing }>
}

/** One window's standing: the estimate with its range in points, or the hold and why (its way out is `Held.way`). */
const standingText = (window: string, standing: Standing) =>
  Match.valueTags(standing, {
    Paced: ({ used, low, high }) => `${window} ${used.toFixed(1)}% (${low.toFixed(1)}–${high.toFixed(1)})`,
    Held: ({ why }) => `${window} held ${why}`,
  })

/**
 * The status's line of where each window stands by the kept tokens, beside
 * the tally's line: each account with kept tokens, by provider, each window
 * of its meter. Nothing decides by it yet.
 */
export const worthLine = (accounts: ReadonlyArray<AccountStanding>): string =>
  Option.match(Option.liftPredicate(accounts, Arr.isReadonlyArrayNonEmpty), {
    onNone: () => "worth: no spend kept yet",
    onSome: (some) => `worth: ${some.map((account) => `${account.provider} ${account.account} ${account.windows.map((each) => standingText(each.window, each.standing)).join(", ")}`).join("; ")}`,
  })
