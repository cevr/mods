// OpenCode Go under the one pool law (pool-law.fixture.ts): two API keys on the simulated world (sim/go.ts; nothing
// reaches opencode.ai), each key its own account with its own rolling, weekly and monthly meter.
import { Array as Arr, Effect, Option } from "effect"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"
import { type Account, type Adapter, ANSWER, BODY_TEXT, DAY, type Received, refusalHeaders, refusing, type Refusal, type Room, type Setup, UNCLASSIFIED_TYPE, worldBench } from "./pool-law.fixture.ts"

const DIRECTORY = "/scratch/pool-law-go"
const PROVIDER = "opencode-go"
const MODEL = "deepseek-v4.1-flash"
const OTHER_MODEL = "kimi-k3"
const KEYS: Readonly<Record<Account, string>> = { a: "sim-go-law-key-alpha-1111", b: "sim-go-law-key-beta-2222" }
const LABELS: Readonly<Record<Account, string>> = { a: "owner-go-law-label-alpha-9e1a", b: "owner-go-law-label-beta-8d2b" }
/** The one real sighting's words (a key whose organisation lacked the Global region); its status and body shape were not recorded. */
const SIGHTED = "model is hosted outside Europe and the United States. Select Global"

const bearerOf = (request: Request): string =>
  Option.getOrElse(Option.fromNullishOr(request.headers.get("authorization")), () => "").replace(/^Bearer\s+/iu, "")

const meters = (room: Room): Go.Account => ({
  rolling: Go.meter(room.short, room.opensAt),
  weekly: Go.meter(5, World.START + 4 * DAY),
  monthly: Option.match(room.month, { onNone: () => Go.meter(2, World.START + 25 * DAY), onSome: (month) => Go.meter(month.used, month.resetAt) }),
})

const login = (account: Account) => ({ id: `cred_go_${account}`, label: LABELS[account], access: KEYS[account], refresh: "", expires: World.START + 30 * DAY, method: "key" as const })

const SERVED = [
  `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
  `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${ANSWER}"}}`,
  `data: {"type":"message_stop"}`,
  "",
].join("\n\n")

const bench = (seed: number, setup: Setup) =>
  Effect.gen(function* () {
    const backend = Go.make()
    backend.accounts.set(KEYS.a, meters(setup.a))
    for (const b of Option.toArray(setup.b)) backend.accounts.set(KEYS.b, meters(b))
    const received: Array<Received> = []
    const current = { model: MODEL }
    const accountOf = (key: string): Option.Option<Account> => Option.fromUndefinedOr((["a", "b"] as const).find((account) => KEYS[account] === key))
    const world = World.make({
      seed,
      model: { providerID: PROVIDER, id: MODEL },
      latency: [1, 10],
      script: () => World.say(ANSWER),
      provider: {
        id: PROVIDER,
        baseURL: "http://127.0.0.1:11",
        handle: (request) =>
          Effect.sync(() => {
            const account = accountOf(bearerOf(request))
            const session = Option.match(Arr.last(world.requests()), { onNone: () => "", onSome: (asked) => asked.sessionID })
            for (const known of Option.toArray(account)) received.push({ session, account: known, model: current.model, at: world.now() })
            const refusal = Option.filter(refusing(setup, account, world.now()), () => current.model === MODEL)
            if (Option.isSome(refusal))
              return Response.json({ type: "error", error: { type: refusal.value.type, message: refusal.value.message } }, { status: refusal.value.status, headers: refusalHeaders(refusal.value, world.now()) })
            return new Response(SERVED)
          }),
      },
      integrations: { [PROVIDER]: [login("a"), ...Option.toArray(Option.map(setup.b, () => login("b")))] },
    })
    const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
    yield* world.load(Plugins.anthropicAuth(network), { directory: DIRECTORY })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY,
      options: { providers: {}, paced: { [PROVIDER]: PROVIDER }, sweepMinutes: 0, resets: false, usageURLs: { [PROVIDER]: Go.USAGE_URL }, limitsFile: "/nonexistent/sim/limits.json" },
    })
    return yield* worldBench({
      world,
      directory: DIRECTORY,
      providerID: PROVIDER,
      received: () => received,
      meter: (account, room) => Effect.sync(() => void backend.accounts.set(KEYS[account], meters(room))),
      add: (room) =>
        Effect.sync(() => {
          backend.accounts.set(KEYS.b, meters(room))
          world.signIn(PROVIDER, login("b"))
        }),
      connect: (room) => Effect.suspend(() => {
        backend.accounts.set(KEYS.b, meters(room))
        return world.connect(PROVIDER, login("b"))
      }),
      refuseUsage: Option.some((account) => Effect.sync(() => void backend.accounts.delete(KEYS[account]))),
      secrets: [...Object.values(KEYS), ...Object.values(LABELS)],
      starting: (model) => void (current.model = model),
    })
  })

const refusal = (account: Account, status: number): Refusal => ({ account, status, type: "permission_error", message: SIGHTED })

export const adapter: Adapter = {
  name: PROVIDER,
  epoch: World.START,
  model: MODEL,
  otherModel: OTHER_MODEL,
  month: true,
  // The sighting recorded no status: the law holds for both.
  refusals: (account) => [refusal(account, 403), refusal(account, 400)],
  unclassified: (account) => ({ account, status: 422, type: UNCLASSIFIED_TYPE, message: BODY_TEXT }),
  bench,
}