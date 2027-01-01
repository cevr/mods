// Anthropic under the one pool law (pool-law.fixture.ts): two Claude logins on the simulated world's Anthropic
// (sim/provider.ts; nothing reaches api.anthropic.com), placed by the pool and sent by the auth plugin.
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"
import { type Account, type Adapter, ANSWER, BODY_TEXT, DAY, HOUR, type Received, refusalHeaders, refusing, type Room, type Setup, UNCLASSIFIED_TYPE, worldBench } from "./pool-law.fixture.ts"

const DIRECTORY = "/scratch/pool-law-anthropic"
const PROVIDER = "anthropic"
const MODEL = "claude-opus-5-5"
const OTHER_MODEL = "claude-haiku-4-5"
const NAMES: ReadonlyArray<Account> = ["a", "b"]
const LABELS: Readonly<Record<Account, string>> = { a: "owner-claude-law-label-alpha-4b2d", b: "owner-claude-law-label-beta-5c3e" }

const quotaOf = (room: Room): Provider.Quota => ({
  fiveHour: { utilization: room.short / 100, resetAt: room.opensAt },
  sevenDay: { utilization: 0.05, resetAt: World.START + 3.5 * DAY },
})

const bench = (seed: number, setup: Setup) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, NAMES)
    const tokens = (account: Account) => Arr.getUnsafe(Object.values(accounts), NAMES.indexOf(account))
    const login = (account: Account) => ({ id: `cred_${account}`, label: LABELS[account], ...tokens(account), expires: World.START + 8 * HOUR })
    const rooms = new Map<Account, Room>([["a", setup.a], ...Option.toArray(Option.map(setup.b, (b) => ["b", b] as const))])
    const usageRefused = new Set<string>()
    const received: Array<Received> = []
    const current = { model: MODEL }
    const world = World.make({
      seed,
      model: { providerID: PROVIDER, id: MODEL },
      script: () => World.say(""),
      // As a world made with `anthropic` routes it (sim/world.ts), with the law's refusals answered in front of the fake.
      provider: {
        id: PROVIDER,
        baseURL: "https://api.anthropic.com/v1",
        handle: (request) =>
          Effect.suspend(() => {
            const account = Arr.findFirst(NAMES, (name) => name === served.loginFor(request))
            const session = Option.match(Arr.last(world.requests()), { onNone: () => "", onSome: (asked) => asked.sessionID })
            for (const known of Option.toArray(account)) received.push({ session, account: known, model: current.model, at: world.now() })
            const refusal = Option.filter(refusing(setup, account, world.now()), () => current.model === MODEL)
            if (Option.isSome(refusal))
              return Effect.succeed(Response.json({ type: "error", error: { type: refusal.value.type, message: refusal.value.message } }, { status: refusal.value.status, headers: refusalHeaders(refusal.value, world.now()) }))
            return served.handle(request)
          }),
      },
      integrations: { [PROVIDER]: [login("a"), ...Option.toArray(Option.map(setup.b, () => login("b")))] },
    })
    const served = Provider.make(
      {
        seed,
        accounts,
        script: () => ({ kind: "ok", text: ANSWER }),
        usageUnauthorized: (name) => usageRefused.has(name),
        quota: (name) => quotaOf(Option.getOrElse(Option.flatMap(Arr.findFirst(NAMES, (each) => each === name), (account) => Option.fromUndefinedOr(rooms.get(account))), () => setup.a)),
      },
      world.runtime,
    )
    yield* world.load(Plugins.anthropicAuth(served), { directory: DIRECTORY })
    yield* world.load(Plugins.pool(), { directory: DIRECTORY, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } })
    return yield* worldBench({
      world,
      directory: DIRECTORY,
      providerID: PROVIDER,
      received: () => received,
      meter: (account, room) => Effect.sync(() => void rooms.set(account, room)),
      add: (room) =>
        Effect.sync(() => {
          rooms.set("b", room)
          world.signIn(PROVIDER, login("b"))
        }),
      connect: (room) => Effect.suspend(() => {
        rooms.set("b", room)
        return world.connect(PROVIDER, login("b"))
      }),
      refuseUsage: Option.some((account) => Effect.sync(() => void usageRefused.add(account))),
      secrets: [...NAMES.flatMap((account) => [tokens(account).access, tokens(account).refresh]), ...Object.values(LABELS)],
      starting: (model) => void (current.model = model),
    })
  })

export const adapter: Adapter = {
  name: PROVIDER,
  epoch: World.START,
  model: MODEL,
  otherModel: OTHER_MODEL,
  month: false,
  // Assumed, not observed (mods/pool/SPEC.md): no run recorded Anthropic refusing a model to one account.
  refusals: (account) => [{ account, status: 403, type: "permission_error", message: `This account may not use ${MODEL}.` }],
  unclassified: (account) => ({ account, status: 422, type: UNCLASSIFIED_TYPE, message: BODY_TEXT }),
  bench,
}
