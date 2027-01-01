// OpenAI under the one pool law (pool-law.fixture.ts): two ChatGPT logins on the simulated world (sim/chatgpt.ts;
// nothing reaches chatgpt.com), over HTTP. A request names its login by its bearer token; one that carries none the
// pool signed goes out on the host's own active login, the first (the fork's ModelResolver: `connection.active`).
import { Array as Arr, Effect, Option } from "effect"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"
import { type Account, type Adapter, ANSWER, BODY_TEXT, DAY, type Received, refusalHeaders, refusing, type Room, type Setup, UNCLASSIFIED_TYPE, worldBench } from "./pool-law.fixture.ts"

const DIRECTORY = "/scratch/pool-law-openai"
const PROVIDER = "openai"
const MODEL = "gpt-6.2-fixture"
const OTHER_MODEL = "gpt-6.2-mini-fixture"
const NAMES: ReadonlyArray<Account> = ["a", "b"]
const LABELS: Readonly<Record<Account, string>> = { a: "owner-chatgpt-law-label-alpha-6d4f", b: "owner-chatgpt-law-label-beta-7e5a" }
const ACCOUNT_IDS: Readonly<Record<Account, string>> = { a: "law-chatgpt-account-a", b: "law-chatgpt-account-b" }
/** The host's own active login: the first. */
const ACTIVE: Account = "a"

const usageOf = (access: string, room: Room): ChatGPT.Account => ({
  access,
  fiveHour: room.short,
  weekly: 5,
  fiveHourResetAt: room.opensAt,
  weeklyResetAt: World.START + 3 * DAY,
  credits: [],
})

const SERVED = [
  `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
  `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${ANSWER}"}}`,
  `data: {"type":"message_stop"}`,
  "",
].join("\n\n")

const bearerOf = (request: Request): string =>
  Option.getOrElse(Option.fromNullishOr(request.headers.get("authorization")), () => "").replace(/^Bearer\s+/iu, "")

const bench = (seed: number, setup: Setup) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, NAMES)
    const tokens = (account: Account) => Arr.getUnsafe(Object.values(accounts), NAMES.indexOf(account))
    const login = (account: Account) => ({
      id: `cred_oai_${account}`, label: LABELS[account], ...tokens(account), expires: World.START + DAY, methodID: "chatgpt-browser", metadata: { accountID: ACCOUNT_IDS[account] },
    })
    const quota = ChatGPT.make()
    quota.accounts.set(ACCOUNT_IDS.a, usageOf(tokens("a").access, setup.a))
    for (const b of Option.toArray(setup.b)) quota.accounts.set(ACCOUNT_IDS.b, usageOf(tokens("b").access, b))
    const received: Array<Received> = []
    const current = { model: MODEL }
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
            const account = Option.getOrElse(Arr.findFirst(NAMES, (name) => tokens(name).access === bearerOf(request)), () => ACTIVE)
            const session = Option.match(Arr.last(world.requests()), { onNone: () => "", onSome: (asked) => asked.sessionID })
            received.push({ session, account, model: current.model, at: world.now() })
            const refusal = Option.filter(refusing(setup, Option.some(account), world.now()), () => current.model === MODEL)
            if (Option.isSome(refusal))
              return Response.json({ error: { type: refusal.value.type, code: "model_not_found", message: refusal.value.message } }, { status: refusal.value.status, headers: refusalHeaders(refusal.value, world.now()) })
            return new Response(SERVED)
          }),
      },
      integrations: { [PROVIDER]: [login("a"), ...Option.toArray(Option.map(setup.b, () => login("b")))] },
    })
    const network = Provider.make({ seed, accounts: {}, chatgpt: quota }, world.runtime)
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY,
      options: { providers: {}, paced: { [PROVIDER]: PROVIDER }, sweepMinutes: 0, resets: false, usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    return yield* worldBench({
      world,
      directory: DIRECTORY,
      providerID: PROVIDER,
      received: () => received,
      meter: (account, room) => Effect.sync(() => void quota.accounts.set(ACCOUNT_IDS[account], usageOf(tokens(account).access, room))),
      add: (room) =>
        Effect.sync(() => {
          quota.accounts.set(ACCOUNT_IDS.b, usageOf(tokens("b").access, room))
          world.signIn(PROVIDER, login("b"))
        }),
      connect: (room) => Effect.suspend(() => {
        quota.accounts.set(ACCOUNT_IDS.b, usageOf(tokens("b").access, room))
        return world.connect(PROVIDER, login("b"))
      }),
      refuseUsage: Option.some((account) => Effect.sync(() => void quota.accounts.delete(ACCOUNT_IDS[account]))),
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
  // Assumed, not observed (mods/pool/SPEC.md): no run recorded OpenAI refusing a model to one account.
  refusals: (account) => [{ account, status: 403, type: "invalid_request_error", message: `The model ${MODEL} does not exist or you do not have access to it.` }],
  unclassified: (account) => ({ account, status: 422, type: UNCLASSIFIED_TYPE, message: BODY_TEXT }),
  bench,
}
