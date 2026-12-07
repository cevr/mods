// Run from opencode/: bun scripts/verify-pool-pace.ts
// --replay-only compares saved everystate TLA+ snapshots to the current implementation.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Effect, FileSystem, Match, Option, Path, Schema, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decideClaim, type ClaimOption } from "../mods/pool/claim-rule.ts"
import { effectOf } from "../mods/pool/resets.ts"
import { dispatchPace, hasRoom, type PacePlan } from "../mods/pool/pace.ts"
import type { AccountStatus } from "../mods/pool/status.ts"
import { WEEK } from "../mods/pool/weekly-pace.ts"
import { plannedShare } from "../mods/pool/working-time.ts"

const MODEL = "mods/pool/DynamicPace.tla"
const MODEL_CFG = "mods/pool/DynamicPace.cfg"
const RESET_MODEL = "mods/pool/ResetPolicy.tla"
const RESET_CFG = "mods/pool/ResetPolicy.cfg"
const EVERYSTATE = "node_modules/everystate/bin/everystate.mjs"
const NOW = Date.parse("2026-11-25T19:00:00Z")

const Account = Schema.Struct({
  used: Schema.Number,
  left: Schema.Number,
  fresh: Schema.Boolean,
  held: Schema.Boolean,
  shortOpen: Schema.Boolean,
  modelOpen: Schema.Boolean,
  extra: Schema.Number,
  deadline: Schema.Number,
})
const PaceState = Schema.Struct({
  a: Account,
  b: Account,
  charged: Schema.Number,
  eligible: Schema.Array(Schema.Number),
})
const PaceSnapshotList = Schema.fromJsonString(Schema.Array(PaceState))

const ResetReading = Schema.Struct({
  kind: Schema.Literals(["full", "fable", "codex"]),
  week: Schema.Number,
  fable: Schema.Number,
  fableShared: Schema.Number,
  weekLeft: Schema.Number,
  expires: Schema.Number,
  credits: Schema.Number,
  running: Schema.Boolean,
  held: Schema.Boolean,
  other: Schema.Literals(["none", "room", "signin", "stale"]),
  pending: Schema.Boolean,
  spent: Schema.Number,
})
const ResetState = Schema.Struct({
  r: ResetReading,
  claim: Schema.Boolean,
  afterWeek: Schema.Number,
  afterFable: Schema.Number,
  afterLeft: Schema.Number,
})
const ResetSnapshotList = Schema.fromJsonString(Schema.Array(ResetState))

const Outcome = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    name: Schema.optionalKey(Schema.String),
    distinct: Schema.Number,
    depth: Schema.Number,
  }),
)

class VerificationFailed extends Schema.TaggedError<VerificationFailed>()("VerificationFailed", {
  message: Schema.String,
}) {}

const tlaBool = (cond: boolean): string => {
  if (cond) return "TRUE"
  return "FALSE"
}

const parseAtom = (raw: string): string | number | boolean => {
  if (raw === "TRUE") return true
  if (raw === "FALSE") return false
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1)
  return Number(raw)
}

const parseValue = (raw: string): Schema.Json => {
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const inner = raw.slice(1, -1).trim()
    if (inner === "") return []
    return inner.split(",").map((item) => parseAtom(item.trim()))
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const inner = raw.slice(1, -1).trim()
    return Object.fromEntries(
      inner.split(",").map((pair) => {
        const [k = "", v = ""] = pair.split("|->")
        return [k.trim(), parseAtom(v.trim())] as const
      }),
    )
  }
  return parseAtom(raw)
}

const parseTlaDump = (dumpText: string): ReadonlyArray<Schema.JsonObject> =>
  dumpText
    .split(/^State \d+:\n/m)
    .slice(1)
    .map((block): Schema.JsonObject =>
      Object.fromEntries(
        block
          .trim()
          .split(/^[/]\\ /m)
          .filter((entry) => entry.length > 0)
          .map((entry) => {
            const eq = entry.indexOf(" = ")
            return [entry.slice(0, eq).trim(), parseValue(entry.slice(eq + 3).trim())] as const
          }),
      ),
    )

const runEverystate = Effect.fn("PoolProof.runEverystate")(function* (
  evidence: string,
  name: string,
  tla: string,
  cfgText: string,
  expectInvariant: Option.Option<string>,
  dumpFile: Option.Option<string> = Option.none(),
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cfgPath = path.join(evidence, `${name}.cfg`)
  yield* fs.writeFileString(cfgPath, cfgText)
  const dumpArgs = Option.match(dumpFile, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (target) => ["-dump", target],
  })
  const handle = yield* spawner.spawn(
    ChildProcess.make("bun", [EVERYSTATE, "-json", ...dumpArgs, "-config", cfgPath, tla], {
      stdout: "pipe",
      stderr: "pipe",
      forceKillAfter: "5 seconds",
    }),
  )
  const [stdout, stderr, code] = yield* Effect.all(
    [
      Stream.mkString(handle.stdout.pipe(Stream.decodeText())),
      Stream.mkString(handle.stderr.pipe(Stream.decodeText())),
      handle.exitCode,
    ],
    { concurrency: 3 },
  )
  yield* fs.writeFileString(path.join(evidence, `${name}.log`), stdout + stderr)
  const last = Option.getOrElse(Arr.last(stdout.trim().split("\n")), () => "")
  const outcome = yield* Schema.decodeUnknownEffect(Outcome)(last).pipe(
    Effect.mapError(() => new VerificationFailed({ message: `${name}: unreadable everystate result (exit ${code})\n${stdout}${stderr}` })),
  )
  const reportedName = Option.getOrElse(Option.fromUndefinedOr(outcome.name), () => "")
  return yield* Option.match(expectInvariant, {
    onNone: () => {
      if (outcome.status === "ok" && code === 0)
        return Console.log(`${name}: passed (${outcome.distinct} states, depth ${outcome.depth})`)
      return Effect.fail(
        new VerificationFailed({ message: `${name}: expected ok, got ${outcome.status} (${reportedName})\n${stdout}${stderr}` }),
      )
    },
    onSome: (expected) => {
      if (outcome.status === "invariant" && outcome.name === expected)
        return Console.log(`${name}: counterexample found for ${expected} as required`)
      return Effect.fail(
        new VerificationFailed({
          message: `${name}: expected invariant ${expected} violation, got ${outcome.status} (${reportedName})\n${stdout}${stderr}`,
        }),
      )
    },
  })
})

const paceMutantCfg = (flag: "PooledDebt" | "AllOpen" | "FreeStarts" | "IgnoreLimits", invariant: string) =>
  [
    "CONSTANTS",
    "  MaxSteps = 0",
    `  PooledDebt = ${tlaBool(flag === "PooledDebt")}`,
    `  AllOpen = ${tlaBool(flag === "AllOpen")}`,
    `  FreeStarts = ${tlaBool(flag === "FreeStarts")}`,
    `  IgnoreLimits = ${tlaBool(flag === "IgnoreLimits")}`,
    "SPECIFICATION Spec",
    `INVARIANT ${invariant}`,
    "CHECK_DEADLOCK FALSE",
  ].join("\n")

const resetMutantCfg = (
  flag: "Early" | "WrongFable" | "FreeCodex" | "PeriodCap" | "RoomOnReading" | "RoomBlind",
  invariant: string,
) =>
  [
    "CONSTANTS",
    "  SeedLefts = {720}",
    "  SeedExpires = {50000}",
    "  MaxSteps = 0",
    `  Early = ${tlaBool(flag === "Early")}`,
    `  WrongFable = ${tlaBool(flag === "WrongFable")}`,
    `  FreeCodex = ${tlaBool(flag === "FreeCodex")}`,
    `  PeriodCap = ${tlaBool(flag === "PeriodCap")}`,
    `  RoomOnReading = ${tlaBool(flag === "RoomOnReading")}`,
    `  RoomBlind = ${tlaBool(flag === "RoomBlind")}`,
    "SPECIFICATION Spec",
    `INVARIANT ${invariant}`,
    "CHECK_DEADLOCK FALSE",
  ].join("\n")

/** Wall-clock resetAt in [NOW, NOW + WEEK] whose working-time plannedShare at NOW matches (168 - left) / 168. */
const resetAtForLeft = (left: number): number => {
  if (left <= 0) return NOW
  if (left >= 168) return NOW + WEEK
  const targetShare = (168 - left) / 168
  let lo = NOW
  let hi = NOW + WEEK
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (plannedShare(mid - WEEK, mid, NOW) > targetShare) lo = mid
    else hi = mid
  }
  return Math.round((lo + hi) / 2)
}

/** Wall-clock expiresAt after origin whose working-time plannedShare at NOW matches elapsed / deadline. */
const expiresAtFor = (resetAt: number, left: number, deadline: number): number => {
  const origin = resetAt - WEEK
  const elapsed = 168 - left
  if (elapsed >= deadline) return NOW
  if (elapsed <= 0) return origin + Math.round((deadline / 168) * WEEK)
  const targetShare = elapsed / deadline
  let lo = NOW
  let hi = resetAt
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (plannedShare(origin, mid, NOW) > targetShare) lo = mid
    else hi = mid
  }
  return Math.round((lo + hi) / 2)
}

const snapshotAccount = (credentialID: string, a: typeof Account.Type): AccountStatus => ({
  credentialID,
  live: 0,
  load: 0,
  noRoom: false,
  ...Option.match(
    Option.filter(Option.some({ kind: "rate-limit" as const, at: NOW, until: NOW + 3_600_000 }), () => a.held),
    { onNone: () => ({}), onSome: (hold) => ({ hold }) },
  ),
  reading: {
    at: NOW - Number(!a.fresh) * 31 * 60_000,
    windows: [
      { name: "7d", utilization: a.used / 16800, resetAt: resetAtForLeft(a.left) },
      { name: "5h", utilization: Number(!a.shortOpen) * 0.95, resetAt: NOW + 3_600_000 },
      { name: "7d:Fable", utilization: Number(!a.modelOpen), resetAt: NOW + 3_600_000 },
    ],
  },
})

const snapshotPlan = (a: typeof Account.Type): PacePlan => {
  const extra = a.extra / 100
  const deadline = a.deadline
  if (extra <= 0) return {}
  const resetAt = resetAtForLeft(a.left)
  const expiry = Option.filter(Option.some(expiresAtFor(resetAt, a.left, deadline)), () => deadline > 0)
  return { capacity: { extra, ...Option.match(expiry, { onNone: () => ({}), onSome: (expiresAt) => ({ expiresAt }) }) } }
}

const proveResets = Effect.fn("PoolProof.proveResets")(function* (evidence: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cfgText = yield* fs.readFileString(RESET_CFG)
  const dumpStem = path.join(evidence, "reset-states")
  yield* runEverystate(evidence, "reset-verify", RESET_MODEL, cfgText, Option.none(), Option.some(dumpStem))
  const dumpText = yield* fs.readFileString(`${dumpStem}.dump`)
  const parsed = parseTlaDump(dumpText).filter((row) => row["sampled"] === true)
  const encoded = yield* Schema.encodeEffect(ResetSnapshotList)(yield* Schema.decodeUnknownEffect(Schema.Array(ResetState))(parsed))
  yield* fs.writeFileString(path.join(evidence, "reset-snapshots.json"), encoded)

  const mutants = [
    ["early_claim", "Early", "NoForecastClaim"],
    ["wrong_fable", "WrongFable", "FableSubtractsOwn"],
    ["free_codex", "FreeCodex", "Cadence"],
    ["period_cap", "PeriodCap", "NoMissedReset"],
    ["room_on_reading", "RoomOnReading", "NoMissedReset"],
    ["room_blind", "RoomBlind", "NoForecastClaim"],
  ] as const
  for (const [name, flag, invariant] of mutants)
    yield* runEverystate(evidence, `reset-${name}`, RESET_MODEL, resetMutantCfg(flag, invariant), Option.some(invariant))
})

const prove = Effect.fn("PoolProof.prove")(function* (evidence: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cfgText = yield* fs.readFileString(MODEL_CFG)
  const dumpStem = path.join(evidence, "pace-states")
  yield* runEverystate(evidence, "verify", MODEL, cfgText, Option.none(), Option.some(dumpStem))
  const dumpText = yield* fs.readFileString(`${dumpStem}.dump`)
  const parsed = parseTlaDump(dumpText).filter((row) => row["sampled"] === true)
  const encoded = yield* Schema.encodeEffect(PaceSnapshotList)(yield* Schema.decodeUnknownEffect(Schema.Array(PaceState))(parsed))
  yield* fs.writeFileString(path.join(evidence, "pace-snapshots.json"), encoded)

  const mutants = [
    ["pooled_debt", "PooledDebt", "NoForeignDebt"],
    ["unpaced_placement", "AllOpen", "OwnCycle"],
    ["free_starts", "FreeStarts", "FleetCharged"],
    ["ignored_limits", "IgnoreLimits", "OwnCycle"],
  ] as const
  for (const [name, flag, invariant] of mutants)
    yield* runEverystate(evidence, name, MODEL, paceMutantCfg(flag, invariant), Option.some(invariant))

  yield* proveResets(evidence)
})

const replay = Effect.fn("PoolProof.replay")(function* (evidence: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const raw = yield* fs.readFileString(path.join(evidence, "pace-snapshots.json"))
  const states = yield* Schema.decodeUnknownEffect(PaceSnapshotList)(raw)
  let snapshots = 0
  let admitted = 0
  let held = 0
  for (const state of states) {
    const charged = state.charged
    const starts = Arr.filter([NOW - 1], () => charged > 0)
    const candidate = Math.floor(charged / 3)
    const earlier = Math.floor((charged - candidate) / 2)
    const charges = [
      { starts, cost: charged / 16800, settleMs: 600_000 },
      {
        starts: [NOW - 1, NOW - 2],
        costs: [earlier / 16800, (charged - candidate - earlier) / 16800],
        nextCost: candidate / 16800,
        cost: 0.005,
        settleMs: 600_000,
      },
    ]
    for (const inflight of charges) {
      const answer = dispatchPace(
        [snapshotAccount("0", state.a), snapshotAccount("1", state.b)],
        NOW,
        { "0": snapshotPlan(state.a), "1": snapshotPlan(state.b) },
        0.005,
        "claude-fable-5-2",
        { inflight },
      )
      const expected = state.eligible.map(String).toSorted()
      const actual = Match.value(answer).pipe(
        Match.when({ ok: true }, (ok) => [...Option.getOrElse(Option.fromUndefinedOr(ok.eligible), () => [])].toSorted()),
        Match.orElse((): string[] => []),
      )
      if (answer.ok !== (expected.length > 0) || actual.join(",") !== expected.join(","))
        return yield* new VerificationFailed({
          message: `snapshot ${snapshots}: TLA+ eligible [${expected}], TypeScript [${actual}], ok=${answer.ok}: ${answer.reason}`,
        })
      snapshots++
      if (answer.ok) admitted++
      else held++
    }
  }
  if (admitted === 0 || held === 0)
    return yield* new VerificationFailed({ message: "snapshot replay must exercise admissions and holds" })
  yield* Console.log(
    `TypeScript conformance: ${snapshots} snapshots (${admitted} admitted, ${held} held) match DynamicPace.tla; evidence: ${evidence}`,
  )
})

/**
 * The pool's other login as the model names it, as the pool would list it: with room by its reading (5h 10%, week 30%),
 * also refused a sign-in, or read 31 minutes ago. Whether it is room is the implementation's own predicate (`hasRoom`).
 */
const otherLogin = (other: typeof ResetReading.Type["other"]): ReadonlyArray<AccountStatus> => {
  const at = Match.value(other).pipe(
    Match.when("stale", () => NOW - 31 * 60_000),
    Match.orElse(() => NOW),
  )
  const login: AccountStatus = {
    credentialID: "b",
    live: 0,
    load: 0,
    noRoom: false,
    reading: {
      at,
      windows: [
        { name: "5h", utilization: 0.1, resetAt: NOW + 2 * 3_600_000 },
        { name: "7d", utilization: 0.3, resetAt: NOW + 4 * 24 * 3_600_000 },
      ],
    },
  }
  return Match.value(other).pipe(
    Match.when("none", (): ReadonlyArray<AccountStatus> => []),
    Match.when("signin", () => [{ ...login, hold: { kind: "signin" as const, until: NOW + 3_600_000, at: NOW - 60_000 } }]),
    Match.orElse(() => [login]),
  )
}

const resetOptions = (r: typeof ResetReading.Type): ReadonlyArray<ClaimOption> => {
  if (r.pending || r.credits <= 0) return []
  const common = {
    credentialID: "a",
    creditID: "credit",
    label: "A",
    long: true,
    resetAt: NOW + r.weekLeft * 60_000,
    burn: 0.001,
    expiresAt: Option.some(NOW + r.expires * 60_000),
    frees: r.kind !== "fable" || r.week - r.fableShared < 99,
    weekUsed: r.week / 100,
    weekResetAt: Option.some(NOW + r.weekLeft * 60_000),
    preservesWeekly: r.kind !== "codex",
  }
  if (r.kind !== "fable")
    return [{ ...common, window: "weekly", forecast: "7d", from: r.week / 100, restored: r.week / 100 }]
  return [
    { ...common, window: "Fable week", forecast: "7d:Fable", from: r.fable / 100, restored: r.fable / 100 },
    { ...common, window: "weekly", forecast: "7d", from: r.week / 100, restored: r.fableShared / 100 },
  ]
}

const fableMatches = (state: typeof ResetState.Type): boolean => {
  const r = state.r
  if (!state.claim || r.kind !== "fable") return true
  const resetAt = NOW + r.weekLeft * 60_000
  const account: AccountStatus = {
    credentialID: "a",
    live: 0,
    load: 0,
    noRoom: false,
    reading: {
      at: NOW,
      windows: [
        { name: "7d", utilization: r.week / 100, resetAt },
        { name: "7d:Fable", utilization: r.fable / 100, weeklyUsed: r.fableShared / 100, resetAt },
      ],
    },
  }
  const effects = effectOf("claude", account, {
    id: "f",
    kind: "fable",
    count: 1,
    usable: true,
    clears: ["seven_day_overage_included"],
    givesBack: true,
  })
  const week = Arr.findFirst(effects, (effect) => effect.window === "7d")
  const own = Arr.findFirst(effects, (effect) => effect.window === "7d:Fable")
  return (
    Option.exists(week, (effect) => Math.abs(effect.to - state.afterWeek / 100) < 1e-9 && effect.resetAt === resetAt) &&
    Option.exists(own, (effect) => effect.to === state.afterFable / 100)
  )
}

interface Exercised {
  readonly claim: boolean
  readonly vetoed: boolean
  readonly refused: boolean
}

const checkReset = Effect.fn("PoolProof.checkReset")(function* (where: string, state: typeof ResetState.Type) {
  const r = state.r
  const room = otherLogin(r.other).some((login) => hasRoom(login, NOW))
  if (room !== (r.other === "room"))
    return yield* new VerificationFailed({ message: `${where}: room mismatch: the other login ${r.other}, hasRoom ${room}` })
  const verdict = decideClaim(
    { now: NOW, held: Number(r.held), running: 3 * Number(r.running), hosts: 1, accounts: [], settling: false, pushed: false, room },
    resetOptions(r),
  )
  if ((verdict._tag === "Claim") !== state.claim)
    return yield* new VerificationFailed({
      message: `${where}: reset policy mismatch: ${r.kind} week=${r.week}, own=${r.fable}, running=${r.running}, held=${r.held}, other=${r.other}, got ${verdict._tag}`,
    })
  if (!fableMatches(state)) return yield* new VerificationFailed({ message: `${where}: Fable refund mismatch` })
  const ordinary = r.running && !r.held && r.expires > 1440
  const blind = decideClaim(
    { now: NOW, held: 0, running: 3, hosts: 1, accounts: [], settling: false, pushed: false, room: false },
    resetOptions(r),
  )
  return {
    claim: state.claim,
    vetoed: ordinary && r.other === "room" && blind._tag === "Claim",
    refused: ordinary && (r.other === "signin" || r.other === "stale") && state.claim,
  } satisfies Exercised
})

const replayResets = Effect.fn("PoolProof.replayResets")(function* (evidence: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const raw = yield* fs.readFileString(path.join(evidence, "reset-snapshots.json"))
  const states = yield* Schema.decodeUnknownEffect(ResetSnapshotList)(raw)
  const seen: Array<Exercised> = []
  for (const state of states) seen.push(yield* checkReset(`reset-snapshots at ${seen.length}`, state))
  const claims = seen.filter((each) => each.claim).length
  const vetoed = seen.filter((each) => each.vetoed).length
  const refused = seen.filter((each) => each.refused).length
  if (claims === 0 || claims === seen.length)
    return yield* new VerificationFailed({ message: "reset replay must exercise claims and waits" })
  if (vetoed === 0 || refused === 0)
    return yield* new VerificationFailed({
      message: `reset replay must exercise the room veto (${vetoed}) and a refused or stale login that is no room (${refused})`,
    })
  yield* Console.log(
    `Reset conformance: ${seen.length} snapshots (${claims} claims; ${vetoed} left for a login with room, ${refused} refilled beside a refused or stale login) match decideClaim, hasRoom and Fable effectOf`,
  )
})

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const evidence = path.resolve("out/pool-pace")
  yield* fs.makeDirectory(evidence, { recursive: true })
  if (args.includes("--reset-only")) {
    yield* proveResets(evidence)
    return yield* replayResets(evidence)
  }
  if (!args.includes("--replay-only")) yield* prove(evidence)
  yield* replay(evidence)
  yield* replayResets(evidence)
})

void Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
