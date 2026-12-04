// Worth's hold on the compiled scratch server, on a pooled OpenAI login read through the scenario's own fake ChatGPT
// usage endpoint (tests/fake-chatgpt.ts, behind a front that can answer 503): nothing reaches chatgpt.com, and the
// token is the test's own and appears in no log line. The pool's pace is asked through its RPC (`dotfiles-opencode.pool`
// `pace`): a quote (no model, no dispatch) as a caller's quote asks it, and a dispatch as a send's admission asks it.
// - a login never read (its endpoint down, nothing recorded of it) is HELD by Worth (`usage-unread`) with its way out;
// - a good read releases it;
// - its next reading has no fresh evidence (its week's reset already past), so the pace asks Worth; once its last usage
//   read FAILED, the pool keeps sending on the last reported limits (owner, q339), and no hold says reads are failing.
// (Worth paces a week whose reset is past, nothing spent since; it holds a stale login only past STALE_AFTER_MS, which
// a scenario cannot wait for: mods/pool/worth-pace.test.ts holds that case.)
import { Clock, Context, Effect, Option, Schema } from "effect"
import { HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { startFakeChatGPT, type FakeChatGPTAccount } from "../../tests/fake-chatgpt.ts"
import { until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, listener, portOf } from "../runner/server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const PACE = "/api/rpc/dotfiles-opencode.pool/pace"
const STATUS = "/api/rpc/dotfiles-opencode.pool/status"
/** The test's own token and ChatGPT account: they name nothing real. */
const ACCESS = "synthetic-chatgpt-access-5c1e"
const ACCOUNT = "fixture-worth"
/** Worth's hold, as the pace words it (mods/pool/pace.ts `worthHold`). */
const WORTH = "no account of the pool has usage it may be paced on: "
/** How long the ChatGPT meter keeps a reading before a quote reads again (mods/pool/chatgpt/usage.ts FRESH_MS), and a margin. */
const REREAD_MS = 62_000

/** The pace's answer, as much of it as the checks read. */
const Answer = Schema.fromJsonString(Schema.Struct({
  output: Schema.Struct({ ok: Schema.Boolean, measured: Schema.optional(Schema.Boolean), reason: Schema.optional(Schema.String), reasonCode: Schema.optional(Schema.String), eligible: Schema.optional(Schema.Array(Schema.String)) }),
}))
type Answer = typeof Answer.Type["output"]
const NONE: Answer = { ok: true, reason: "(no answer)" }
const describe = (answer: Answer) => `ok ${answer.ok}, ${answer.reasonCode ?? "-"}: ${(answer.reason ?? "").slice(0, 300)}`

export const worthHold: Scenario = {
  name: "worth-hold",
  covers: ["mods/pool/", "cmd/pool/", "tests/fake-chatgpt.ts"],
  always: false,
  server: true,
  limitMinutes: 5,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const chatgpt = yield* Effect.acquireRelease(Effect.sync(() => startFakeChatGPT()), (fake) => Effect.promise(() => fake.stop()))
    // The scenario's own front of the fake: down, it answers 503 (an unavailable usage endpoint); up, it forwards.
    const front = { down: true, reads: 0 }
    const client = yield* HttpClient.HttpClient
    const services = yield* listener.pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "the usage endpoint's front", reason: cause.message })))
    const forward = (request: HttpServerRequest.HttpServerRequest) =>
      client.get(`${chatgpt.url}${request.url}`, { headers: { authorization: request.headers.authorization ?? "", "chatgpt-account-id": request.headers["chatgpt-account-id"] ?? "" } }).pipe(
        Effect.flatMap((response) => Effect.map(response.text, (body) => HttpServerResponse.text(body, { status: response.status, contentType: "application/json" }))),
      )
    yield* HttpServer.serveEffect(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      front.reads += 1
      if (front.down) return HttpServerResponse.text("unavailable", { status: 503 })
      return yield* forward(request)
    }).pipe(Effect.orDie)).pipe(Effect.provideContext(services))
    const usageURL = `http://127.0.0.1:${portOf(Context.get(services, HttpServer.HttpServer))}/backend-api/wham/usage`
    const account = (at: number, weeklyResetAt = at + 4 * DAY): FakeChatGPTAccount => ({ access: ACCESS, fiveHour: 10, weekly: 10, fiveHourResetAt: at + 3 * HOUR, weeklyResetAt, credits: [] })
    const ask = (input: { readonly dispatch?: true }) => server.postAt(server.project, PACE, { input: { providerID: "openai", ...input } }).pipe(
      Effect.flatMap((text) => Schema.decodeUnknownEffect(Answer)(text)),
      Effect.map((answer) => answer.output),
      Effect.orElseSucceed(() => NONE),
    )
    const status = server.postAt(server.project, STATUS, { input: {} }).pipe(Effect.orElseSucceed(() => ""))
    yield* server.restart({ ...DEFAULT_KNOBS, chatgptUsage: usageURL })
    const began = yield* Clock.currentTimeMillis
    chatgpt.accounts.set(ACCOUNT, account(began))
    const created = yield* server.post("/api/credential", { integrationID: "openai", activate: true, value: { type: "oauth", methodID: "chatgpt-browser", access: ACCESS, refresh: "synthetic-refresh", expires: began + 30 * DAY, metadata: { accountID: ACCOUNT } } }).pipe(
      Effect.orElseSucceed(() => ""),
    )
    const login = Option.getOrElse(Option.fromNullishOr(/cred_[A-Za-z0-9]+/.exec(created)?.[0]), () => "")
    // Never read: the quote's read finds the endpoint down, and the pool keeps no reading and no failed read of it.
    const never = yield* ask({})
    const neverStatus = yield* status
    // A good read releases it.
    front.down = false
    const released = yield* ask({})
    const readStatus = yield* status
    // The week's reset is past at the next read: the reading is no evidence of room, and no read has failed since.
    yield* Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => chatgpt.accounts.set(ACCOUNT, account(now, now - 60_000))))
    const rereadAt = (yield* Clock.currentTimeMillis) + REREAD_MS
    yield* until(Clock.currentTimeMillis, (now) => now >= rereadAt, REREAD_MS + 1_000)
    const readsBefore = front.reads
    const heldStale = yield* ask({})
    const staleReads = front.reads - readsBefore
    // Its next read fails: a send's admission reads, the read fails, and the pool keeps sending on the last limits.
    front.down = true
    const failedReads = front.reads
    const sending = yield* ask({ dispatch: true })
    const failedRead = front.reads - failedReads
    const quoteAfter = yield* ask({})
    const failStatus = yield* status
    const logs = yield* server.logs
    const proxied = yield* server.proxied
    yield* server.restart(DEFAULT_KNOBS)
    const texts = [neverStatus, readStatus, failStatus, describe(never), describe(released), describe(heldStale), describe(sending), describe(quoteAfter)]
    return outcomeOf([
      [login !== "", `the synthetic ChatGPT login signs in to openai (${login || created.replaceAll(ACCESS, "<token>").slice(0, 200)})`],
      [!neverStatus.includes('"reading"') && !neverStatus.includes("usageReadFailure") && neverStatus.includes(login),
        "before a good read the pool keeps no reading and no failed read of the login: it was never read"],
      [!never.ok && never.reasonCode === "usage-unread" && (never.reason ?? "").startsWith(WORTH) && (never.reason ?? "").includes(`${login} 7d: its usage was never read`),
        `the login never read is HELD by Worth with its way out (${describe(never)})`],
      [released.ok && released.measured === true && readStatus.includes('"usage"'), `a good read releases it (${describe(released)})`],
      [staleReads > 0, `the quote a minute on reads the login again, its week's reset now past (${staleReads} read)`],
      [failedRead > 0 && sending.ok && (sending.eligible ?? []).includes(login) && failStatus.includes("usageReadFailure"),
        `once its last usage read failed (${failedRead} read), a send's admission keeps sending on the last limits (${describe(sending)})`],
      [quoteAfter.ok && texts.every((text) => !/reads are failing/iu.test(text)), `no hold says the reads are failing, and a quote sends too (${describe(quoteAfter)})`],
      [!logs.includes(ACCESS) && texts.every((text) => !text.includes(ACCESS)), "the token is in no log line and no answer"],
      [proxied.length === 0, `no request reached the refusing proxy (${proxied.length})`],
    ], [`note: the quote on the reading whose week reset, no read failed: ${describe(heldStale)}`, `note: status after the failed read: ${failStatus.replaceAll(ACCESS, "<token>").slice(0, 900)}`])
  }),
}
