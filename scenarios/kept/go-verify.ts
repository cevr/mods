// verify-1203p: OpenCode Go as a paced pool, on the compiled scratch server, against a fake Go backend this file serves
// on its own loopback port (usage endpoint and the Flash model): nothing reaches opencode.ai. The key is this file's own
// string and must appear in no log line and no status text.
// go-meters: three windows and their resets in pool_push and orchestrate status; one usage read per 60 s; 30 Flash
//   starts at once cost one read and all 30 turns reach the model.
// go-hold-reopen: 30 starts at a rate-limited rolling window are held (none an error, no model turn); at the reopening
//   each runs once, admitted at least 500 ms apart.
// go-model-429: the Flash model answers 429 after a tool call; the turn is held and resumed, the child hands back.
// go-meter-unreadable: usage 500, a hanging read and junk JSON: the start is not failed; what status says.
// go-pace: weekly 60% early in its week holds by the even line; month ahead of its line holds though the week is not;
//   pool_push status says the pool has no resets and a push lifts only the weekly line.
// go-others-restart: an anthropic start runs while Go is limited; three SIGTERM stops within 10 s, one with 5 Go
//   starts held; after the restart each held start runs exactly once when the window reopens.
import { Effect, Option } from "effect"
import { chatResponse } from "../../sim/verify-model.ts"
import { USAGE_PATH } from "../../tests/fake-go.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH, type Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

export const KEY = "vfy1203p-go-key-q8m2x"
const HOUR = 3_600_000
const DAY = 24 * HOUR
type Meter = { status: "ok" | "rate-limited"; percent: number; resetsAt: number }
const m = (percent: number, resetsAt: number): Meter => ({ status: percent >= 100 ? "rate-limited" : "ok", percent, resetsAt })
interface Turn { readonly at: number; readonly tag: string; readonly tools: boolean; readonly status: number }

/** The fake Go backend: usage at USAGE_PATH, the model at /v1/chat/completions. */
const fakeGo = () => {
  const st = {
    mode: "ok" as "ok" | "500" | "hang" | "junk",
    account: { rolling: m(10, Date.now() + 3 * HOUR), weekly: m(10, Date.now() + 4 * DAY), monthly: m(5, Date.now() + 20 * DAY) },
    reads: [] as Array<number>,
    unauth: 0,
    turns: [] as Array<Turn>,
    fail429: new Set<string>(),
    failed429: new Set<string>(),
  }
  const iso = (x: Meter) => ({ status: x.status, percent: Math.round(x.percent), resetsAt: new Date(x.resetsAt).toISOString() })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === USAGE_PATH) {
        if (request.headers.get("authorization") !== `Bearer ${KEY}`) { st.unauth += 1; return Response.json({ error: { type: "AuthError" } }, { status: 401 }) }
        st.reads.push(Date.now())
        if (st.mode === "500") return new Response("internal error", { status: 500 })
        if (st.mode === "junk") return new Response("{\"usage\": [not json", { status: 200, headers: { "content-type": "application/json" } })
        if (st.mode === "hang") { await Bun.sleep(100_000); return new Response("late", { status: 504 }) }
        return Response.json({ usage: { rolling: iso(st.account.rolling), weekly: iso(st.account.weekly), monthly: iso(st.account.monthly) } })
      }
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = await request.text()
      const tag = /GOT[A-Z]*_?[0-9]+/.exec(body)?.[0] ?? ""
      const tools = /"tools":\[\{/.test(body)
      const afterTool = /"role":"tool"/.test(body)
      if (tag && tools && afterTool && st.fail429.has(tag) && !st.failed429.has(tag)) {
        st.failed429.add(tag)
        st.turns.push({ at: Date.now(), tag, tools, status: 429 })
        return Response.json({ error: { message: "Rate limit exceeded", type: "rate_limit_error", code: "rate_limited" } }, { status: 429, headers: { "retry-after": "5" } })
      }
      st.turns.push({ at: Date.now(), tag, tools, status: 200 })
      return new Response(chatResponse(body, `go${st.turns.length}`).join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { st, server, port: server.port, usage: `http://127.0.0.1:${server.port}${USAGE_PATH}` }
}
type Fake = ReturnType<typeof fakeGo>

/** Starts the fake, points the project's opencode-go provider at it, restarts the server pacing Go on it, signs the key in. */
const setup = (server: Server, fake: Fake) =>
  Effect.gen(function* () {
    const file = `${server.project}/opencode.json`
    const original = yield* Effect.promise(() => Bun.file(file).text())
    const config = JSON.parse(original)
    config.providers["opencode-go"].settings.baseURL = `http://127.0.0.1:${fake.port}/v1`
    yield* Effect.promise(() => Bun.write(file, JSON.stringify(config) + "\n"))
    yield* server.restart({ ...DEFAULT_KNOBS, goUsage: fake.usage })
    const signed = yield* server.post("/api/credential", { integrationID: "opencode-go", activate: true, value: { type: "key", key: KEY } }).pipe(
      Effect.map(() => "ok"),
      Effect.catch((failure) => Effect.succeed(`ERR ${failure.reason}`)),
    )
    return { signed, restore: Effect.promise(() => Bun.write(file, original)).pipe(Effect.andThen(server.restart(DEFAULT_KNOBS))) }
  })

const withFake = <A, E, R>(f: (fake: Fake) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(Effect.sync(fakeGo), f, (fake) => Effect.sync(() => fake.server.stop(true)))

/** Starts one Flash subagent per tag at once; each: tag, child, phase, reason. */
const starts = (server: Server, parent: string, tags: ReadonlyArray<string>, mark: string, ms = 120_000) =>
  Effect.map(
    cell(server, parent, printed(mark, `Promise.all(${quote([...tags])}.map((t) => tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go " + t + " (lane: ${server.project})", prompt: "verify: say " + t + "_RAN" }).then((h) => [t, h.sessionID, h.observation?.phase?._tag ?? "none", (h.observation?.phase?.reason ?? "").replace(/\\s+/g, "_")].join(" "), (e) => [t, "ERR", String(e?.message ?? e).replace(/\\s+/g, "_")].join(" ")))).then((all) => all.join(" ||| "))`), mark, ms),
    (said) => Option.getOrElse(said, () => "").split(" ||| ").filter((row) => row !== "").map((row) => row.split(" ")),
  )

/** The children's phases now: child, state, phase, reason. */
const phases = (server: Server, parent: string, ids: ReadonlyArray<string>, mark: string) =>
  Effect.map(
    cell(server, parent, printed(mark, `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.refresh()).then((h) => [id, h.state, h.observation?.phase?._tag ?? "none", (h.observation?.phase?.reason ?? "").replace(/\\s+/g, "_")].join(" "), (e) => id + " ERR " + String(e?.message ?? e)))).then((all) => all.join(" ||| "))`), mark),
    (said) => Option.getOrElse(said, () => ""),
  )

const statusText = (server: Server, parent: string, mark: string, tool: "pool_push" | "orchestrate") =>
  Effect.map(
    cell(server, parent, printed(mark, `tools.${tool}({ action: "status" }).then((r) => typeof r === "string" ? r : JSON.stringify(r))`), mark),
    (said) => Option.getOrElse(said, () => "(no answer)"),
  )

const firstTurns = (fake: Fake, tags: ReadonlyArray<string>) => tags.map((tag) => fake.st.turns.filter((t) => t.tag === tag && t.tools && t.status === 200 && t.at > 0))
const allReported = (server: Server, parent: string, ids: ReadonlyArray<string>, ms: number) =>
  until(context(server, parent), (text) => ids.every((id) => reportsOf(text, id) > 0), ms)
const tagsOf = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${String(i + 1).padStart(2, "0")}`)
const noKey = (logs: string, texts: ReadonlyArray<string>) => [!logs.includes(KEY) && texts.every((t) => !t.includes(KEY)), "the key is in no log line and no status text"] as const
const sec = (ms: number) => (ms / 1000).toFixed(1) + "s"

export const goMeters: Scenario = {
  name: "go-meters", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 8,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = Date.now()
    fake.st.account = { rolling: m(20, now + 3 * HOUR), weekly: m(10, now + 4 * DAY), monthly: m(5, now + 20 * DAY) }
    const { signed, restore } = yield* setup(server, fake)
    const parent = yield* session(server)
    const one = yield* starts(server, parent, ["GOTM_00"], "GM0")
    const oneRan = yield* allReported(server, parent, [one[0]?.[1] ?? ""], 90_000)
    const firstRead = fake.st.reads[0] ?? 0
    const reportedAt = Date.now()
    yield* Effect.sleep(5_000)
    const readsAfterOne = fake.st.reads.length
    const s1At = Date.now()
    const push1 = yield* statusText(server, parent, "GMP1", "pool_push")
    const orch1 = yield* statusText(server, parent, "GMO1", "orchestrate")
    const readsAfterStatus1 = fake.st.reads.length
    const push2 = yield* statusText(server, parent, "GMP2", "pool_push")
    const orch2 = yield* statusText(server, parent, "GMO2", "orchestrate")
    const readsAfterStatus2 = fake.st.reads.length
    const within60 = Date.now() - firstRead < 60_000
    const timeline = fake.st.reads.map((at) => sec(at - firstRead)).join(",") + ` (child reported at ${sec(reportedAt - firstRead)}, status 1 asked at ${sec(s1At - firstRead)})`
    // Let the reading go stale, then 30 starts at once.
    const last = fake.st.reads.at(-1) ?? Date.now()
    yield* Effect.sleep(Math.max(0, last + 62_000 - Date.now()))
    const tags = tagsOf("GOTM", 30)
    const before = fake.st.reads.length
    const burstAt = Date.now()
    const rows = yield* starts(server, parent, tags, "GM30")
    const ids = rows.map((r) => r[1] ?? "")
    const ran = yield* allReported(server, parent, ids, 150_000)
    const burstReads = fake.st.reads.filter((at) => at >= burstAt && at < burstAt + 60_000).length
    const turns = firstTurns(fake, tags)
    const logs = yield* server.logs
    yield* restore
    const hasWindows = (t: string) => /opencode-go/i.test(t) && /5h/.test(t) && /7d/.test(t) && /1mo/.test(t)
    return outcomeOf([
      [signed === "ok", `the fake key signs in (${signed.slice(0, 160)})`],
      [oneRan.held, "one Flash start runs and hands back"],
      [hasWindows(push1), `pool_push status shows opencode-go with 5h, 7d and 1mo`],
      [hasWindows(orch1), `orchestrate status shows opencode-go with 5h, 7d and 1mo`],
      [/reset/i.test(push1) && /reset/i.test(orch1), "both name reset times"],
      [within60 && readsAfterStatus2 === readsAfterStatus1, `a second status read within 60 s makes no usage request (reads at s since the first: ${timeline}; reads: after the start ${readsAfterOne}, after status 1 ${readsAfterStatus1}, after status 2 ${readsAfterStatus2}; within 60 s: ${within60})`],
      [ids.length === 30 && ids.every((id) => id.startsWith("ses_")), `30 Flash starts at once answer with sessions (${rows.filter((r) => !(r[1] ?? "").startsWith("ses_")).map((r) => r.join(" ")).join("; ").slice(0, 300) || "all"})`],
      [burstReads === 1, `the 30 starts cost one usage read in their first 60 s (${burstReads}; total reads ${fake.st.reads.length - before} since the burst)`],
      [ran.held && turns.every((t) => t.length >= 1), `all 30 turns reach the fake model and hand back (${turns.filter((t) => t.length >= 1).length}/30 reached, all reported: ${ran.held})`],
      [fake.st.unauth === 0, `no usage read without the key (${fake.st.unauth})`],
      noKey(logs, [push1, orch1, push2, orch2]),
    ], [`note: pool_push status: ${plain(push1).slice(0, 2500)}`, `note: orchestrate status: ${plain(orch1).slice(0, 2500)}`])
  })),
}

export const goHoldReopen: Scenario = {
  name: "go-hold-reopen", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 8,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = Date.now()
    const reopenAt = now + 50_000
    const later = { weekly: m(10, now + 4 * DAY), monthly: m(5, now + 20 * DAY) }
    fake.st.account = { rolling: { status: "rate-limited", percent: 100, resetsAt: reopenAt }, ...later }
    const { signed, restore } = yield* setup(server, fake)
    const parent = yield* session(server)
    const tags = tagsOf("GOTH", 30)
    const rows = yield* starts(server, parent, tags, "GH30")
    const ids = rows.map((r) => r[1] ?? "")
    const during = yield* phases(server, parent, ids, "GHP")
    yield* Effect.sleep(Math.max(0, reopenAt - 2_000 - Date.now()))
    const early = fake.st.turns.filter((t) => t.tag.startsWith("GOTH")).length
    const ctxEarly = plain(yield* context(server, parent))
    yield* Effect.sleep(Math.max(0, reopenAt - Date.now()))
    fake.st.account = { rolling: m(1, reopenAt + 5 * HOUR), ...later }
    const ran = yield* allReported(server, parent, ids, 180_000)
    const firsts = tags.map((tag) => fake.st.turns.filter((t) => t.tag === tag && t.tools && t.status === 200))
    // A child's first tool-offering turn is when it was admitted; a child's later turns follow its own tool calls.
    const admitted = firsts.map((t) => t[0]?.at ?? 0).filter((at) => at > 0).sort((a, b) => a - b)
    const gaps = admitted.slice(1).map((at, i) => at - (admitted[i] ?? at))
    const logs = yield* server.logs
    const ctx = plain(yield* context(server, parent))
    const counts = ids.map((id) => reportsOf(ctx, id))
    yield* restore
    return outcomeOf([
      [signed === "ok", `the fake key signs in (${signed.slice(0, 160)})`],
      [rows.length === 30 && rows.every((r) => (r[1] ?? "").startsWith("ses_") && r[2] !== "ERR"), `30 starts answer, none an error (${[...new Set(rows.map((r) => r[2] + " " + (r[3] ?? "").slice(0, 80)))].join("; ")})`],
      [rows.every((r) => /Latched|Held/.test(r[2] ?? "")), `every start is held (phases: ${[...new Set(rows.map((r) => r[2]))].join(",")})`],
      [!/\bfailed\b|\berror\b/i.test(during.replace(/Latched|Held|_/g, " ").replace(/usage-limit/g, "")) , `while held no child is failed (${during.slice(0, 300)})`],
      [early === 0, `no model request before the reopening (${early})`],
      [!/Error:|\berror\b.*GOTH/i.test(ctxEarly), "no error reaches the parent session while held"],
      [ran.held, "every held start runs after the reopening without anyone asking again and hands back"],
      [firsts.every((t) => t.length === 1), `each child is admitted exactly once (first turns per child: ${firsts.map((t) => t.length).join(",")})`],
      [counts.every((c) => c === 1), `each child hands back exactly once (${counts.join(",")})`],
      [gaps.length === 29 && gaps.every((g) => g >= 500), `admissions at least 500 ms apart (gaps ms: ${gaps.join(",")}; first admission ${admitted[0] ? sec(admitted[0] - reopenAt) : "-"} after the reopening, last ${admitted.at(-1) ? sec((admitted.at(-1) ?? 0) - reopenAt) : "-"})`],
      noKey(logs, []),
    ], [`note: phases while held: ${during.slice(0, 800)}`, `note: usage reads ${fake.st.reads.length}`])
  })),
}

export const goModel429: Scenario = {
  name: "go-model-429", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 6,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const { signed, restore } = yield* setup(server, fake)
    const parent = yield* session(server)
    const tag = "GOTQ_01"
    fake.st.fail429.add(tag)
    const code = 'console.log("Q" + "429_TOOL_OK")'
    const said = Option.getOrElse(yield* cell(server, parent, printed("GQ", `tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go 429 (lane: ${server.project})", prompt: ${quote(`verify: call kernel ${JSON.stringify({ code })}\nverify: say ${tag}_RAN`)} }).then((h) => h.sessionID + " " + (h.observation?.phase?._tag ?? "none"))`), "GQ"), () => "")
    const child = /ses_[A-Za-z0-9]+/.exec(said)?.[0] ?? ""
    const hit = yield* until(Effect.sync(() => fake.st.failed429.has(tag)), (x) => x, 90_000)
    const hitAt = fake.st.turns.find((t) => t.status === 429)?.at ?? 0
    const midPhase = yield* phases(server, parent, [child], "GQP")
    const ran = yield* allReported(server, parent, [child], 180_000)
    const after = fake.st.turns.filter((t) => t.tag === tag && t.status === 200 && t.at > hitAt)
    const childCtx = plain(yield* context(server, child))
    const logs = yield* server.logs
    yield* restore
    return outcomeOf([
      [signed === "ok", "the fake key signs in"],
      [child !== "", `the start answers with a session (${said.slice(0, 200)})`],
      [hit.held, "the model answered 429 after the child's tool call (mid-turn)"],
      [!/\bfailed\b/i.test(midPhase.split(" ").slice(1, 3).join(" ")), `after the 429 the child is not failed (${midPhase.slice(0, 300)})`],
      [ran.held && plain(childCtx).includes(`${tag}_RAN`), `the turn resumes and the child hands back (${after.length} model turns after the 429, first ${after[0] ? sec(after[0].at - hitAt) : "-"} after it)`],
      noKey(logs, []),
    ], [`note: phase after the 429: ${midPhase.slice(0, 400)}`])
  })),
}

export const goMeterUnreadable: Scenario = {
  name: "go-meter-unreadable", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 12,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    let restoreAll: Effect.Effect<void, import("../runner/scenario.ts").ScenarioFailed> = Effect.void
    const modes = (process.env.VERIFY_GO_MODES ?? "500,hang,junk").split(",") as Array<"500" | "hang" | "junk">
    for (const mode of modes) {
      fake.st.mode = mode
      const { signed, restore } = yield* setup(server, fake)
      restoreAll = restore
      const parent = yield* session(server)
      const tag = `GOTU${mode.toUpperCase().replace(/[^A-Z]/g, "")}_01`.replace("500", "")
      const t = mode === "500" ? "GOTUF_01" : tag
      const readsBefore = fake.st.reads.length
      const startAt = Date.now()
      const rows = yield* starts(server, parent, [t], `GU${mode.length}${mode[0]}`, 200_000)
      const startMs = Date.now() - startAt
      // A start the cell's waiting bound cut answers the tool's own value (JSON), not the mapped row.
      const id = /ses_[A-Za-z0-9]+/.exec(rows.flat().join(" "))?.[0] ?? ""
      notes.push(`note: usage ${mode}: the start call answered after ${sec(startMs)}: ${rows.flat().join(" ").slice(0, 300)}`)
      yield* Effect.sleep(20_000)
      const phase = yield* phases(server, parent, [id], `GUP${mode[0]}`)
      const reached = fake.st.turns.some((x) => x.tag === t)
      const reported = reportsOf(plain(yield* context(server, parent)), id) > 0
      const push = yield* statusText(server, parent, `GUS${mode[0]}`, "pool_push")
      const orch = yield* statusText(server, parent, `GUO${mode[0]}`, "orchestrate")
      fake.st.mode = "ok"
      const later = yield* allReported(server, parent, [id], 150_000)
      checks.push([signed === "ok" && id.startsWith("ses_") && !/ ERR /.test(" " + rows.flat().join(" ") + " "), `usage ${mode}: the start answers a session, not an error (${(rows[0] ?? []).join(" ").slice(0, 240)})`])
      checks.push([!/ failed /i.test(" " + phase + " "), `usage ${mode}: after 20 s the start is not failed (${phase.slice(0, 240)})`])
      checks.push([later.held, `usage ${mode}: the child hands back (once the meter reads again, if it was held)`])
      checks.push([/opencode-go/i.test(push + orch) && /(cannot|can't|could not|not) (be )?read|unread|unknown|failed/i.test(push + orch), `usage ${mode}: status says the Go meter cannot be read`])
      checks.push(noKey(yield* server.logs, [push, orch]))
      notes.push(`note: usage ${mode}: ${reached || reported ? "LET THROUGH" : "HELD"} in the first 20 s (model reached ${reached}, reported ${reported}); usage reads ${fake.st.reads.length - readsBefore}; phase ${phase.slice(0, 200)}`)
      notes.push(`note: usage ${mode}: pool_push status: ${plain(push).slice(0, 1500)}`)
      notes.push(`note: usage ${mode}: orchestrate status (Go lines): ${plain(orch).split("\n").filter((l) => /go|1mo|5h/i.test(l)).join(" / ").slice(0, 1200)}`)
    }
    yield* restoreAll
    return outcomeOf(checks, notes)
  })),
}

export const goPace: Scenario = {
  name: "go-pace", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 10,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    let restoreAll: Effect.Effect<void, import("../runner/scenario.ts").ScenarioFailed> = Effect.void
    const now = Date.now()
    const cases = [
      { name: "week", tag: "GOTW_01", account: { rolling: m(5, now + 4 * HOUR), weekly: m(60, now + 6.5 * DAY), monthly: m(10, now + 25 * DAY) } },
      { name: "month", tag: "GOTN_01", account: { rolling: m(5, now + 4 * HOUR), weekly: m(5, now + 1.5 * DAY), monthly: m(60, now + 27 * DAY) } },
    ]
    for (const c of cases) {
      fake.st.account = c.account
      const { restore } = yield* setup(server, fake)
      restoreAll = restore
      const parent = yield* session(server)
      const rows = yield* starts(server, parent, [c.tag], `GPS${c.name[0]}`)
      const id = rows[0]?.[1] ?? ""
      yield* Effect.sleep(15_000)
      const phase = yield* phases(server, parent, [id], `GPP${c.name[0]}`)
      const reached = fake.st.turns.some((x) => x.tag === c.tag)
      const push = yield* statusText(server, parent, `GPT${c.name[0]}`, "pool_push")
      checks.push([/Latched|Held/.test(rows[0]?.[2] ?? "") && !reached, `${c.name} ahead of its line (rolling open): the start is held, no model turn (${(rows[0] ?? []).join(" ").slice(0, 300)}; reached ${reached})`])
      checks.push([!/ failed /i.test(" " + phase + " "), `${c.name}: the held start is not failed (${phase.slice(0, 200)})`])
      if (c.name === "week") {
        checks.push([/no resets/i.test(push) && /weekly/i.test(push) && /only/i.test(push), `pool_push status says opencode-go has no resets and a push lifts only the weekly line`])
        notes.push(`note: pool_push status: ${plain(push).slice(0, 2500)}`)
      }
      // Lift the meters: the held start then runs (no child left behind).
      fake.st.account = { rolling: m(5, now + 4 * HOUR), weekly: m(5, now + 1.5 * DAY), monthly: m(5, now + 27 * DAY) }
      const ran = yield* allReported(server, parent, [id], 200_000)
      notes.push(`note: ${c.name}: after lifting the meters the child ${ran.held ? "ran and handed back" : "did not hand back within 200 s"}`)
      checks.push(noKey(yield* server.logs, [push]))
    }
    yield* restoreAll
    return outcomeOf(checks, notes)
  })),
}

/** SIGTERM to the server alone; how long it took to exit. */
const termStop = (server: Server) => Effect.gen(function* () {
  const at = Date.now()
  const ok = yield* server.kill("TERM").pipe(Effect.map(() => true), Effect.catch(() => Effect.succeed(false)))
  return { ok, ms: Date.now() - at }
})

export const goOthersRestart: Scenario = {
  name: "go-others-restart", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 10,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = Date.now()
    const later = { weekly: m(10, now + 4 * DAY), monthly: m(5, now + 20 * DAY) }
    fake.st.account = { rolling: { status: "rate-limited", percent: 100, resetsAt: now + 20 * 60_000 }, ...later }
    const { signed, restore } = yield* setup(server, fake)
    const knobs = yield* server.knobs
    const stops: Array<{ ok: boolean; ms: number; held: boolean }> = []
    for (const _ of [1, 2]) { stops.push({ ...(yield* termStop(server)), held: false }); yield* server.restart(knobs) }
    const parent = yield* session(server)
    const anth = Option.getOrElse(yield* cell(server, parent, printed("GOA", `tools.subagent({ agent: "worker", model: "anthropic/claude-opus-sim", description: "anthropic while go limited (lane: ${server.project})", prompt: "verify: say ANTH_GO_RAN" }).then((h) => h.sessionID + " " + (h.observation?.phase?._tag ?? "none"))`), "GOA"), () => "")
    const anthID = /ses_[A-Za-z0-9]+/.exec(anth)?.[0] ?? ""
    const anthRan = yield* allReported(server, parent, [anthID], 90_000)
    const tags = tagsOf("GOTR", 5)
    // The window reopens 70 s from now, after the restart below: the latches' own time.
    const reopenAt = Date.now() + 70_000
    fake.st.account = { rolling: { status: "rate-limited", percent: 100, resetsAt: reopenAt }, ...later }
    const rows = yield* starts(server, parent, tags, "GOR5")
    const ids = rows.map((r) => r[1] ?? "")
    yield* Effect.sleep(3_000)
    stops.push({ ...(yield* termStop(server)), held: true })
    yield* server.restart(knobs)
    yield* Effect.sleep(20_000)
    const afterRestart = yield* phases(server, parent, ids, "GORP")
    const earlyTurns = fake.st.turns.filter((t) => t.tag.startsWith("GOTR")).length
    yield* Effect.sleep(Math.max(0, reopenAt - Date.now()))
    fake.st.account = { rolling: m(1, Date.now() + 5 * HOUR), ...later }
    const ran = yield* allReported(server, parent, ids, 240_000)
    const ctx = plain(yield* context(server, parent))
    const counts = ids.map((id) => reportsOf(ctx, id))
    const firsts = tags.map((tag) => fake.st.turns.filter((t) => t.tag === tag && t.tools && t.status === 200).length)
    const logs = yield* server.logs
    yield* restore
    return outcomeOf([
      [signed === "ok", "the fake key signs in"],
      [anthRan.held, `an anthropic start runs and hands back while Go is limited (${anth.slice(0, 160)})`],
      [rows.length === 5 && rows.every((r) => /Latched|Held/.test(r[2] ?? "")), `5 Go starts are held (${rows.map((r) => r[2]).join(",")})`],
      [stops.every((s) => s.ok && s.ms <= 10_000), `3 SIGTERM stops end within 10 s (${stops.map((s) => `${sec(s.ms)}${s.held ? " with 5 Go starts held" : ""}`).join(", ")})`],
      [earlyTurns === 0 && !/ failed /.test(" " + afterRestart + " "), `after the restart the 5 are still held, none failed, none ran early (${earlyTurns} turns; ${afterRestart.slice(0, 400)})`],
      [ran.held && counts.every((c) => c === 1), `after the reopening each of the 5 hands back exactly once (${counts.join(",")})`],
      [firsts.every((c) => c === 1), `each of the 5 was admitted exactly once (${firsts.join(",")})`],
      noKey(logs, []),
    ])
  })),
}

/** pool_push over opencode-go: a plan, a push started, its status, and its end; each says the pool has no resets and a push lifts only the weekly line. */
export const goPush: Scenario = {
  name: "go-push", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 5,
  run: withFake((fake) => Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = Date.now()
    fake.st.account = { rolling: m(5, now + 4 * HOUR), weekly: m(60, now + 6.5 * DAY), monthly: m(10, now + 25 * DAY) }
    const { restore } = yield* setup(server, fake)
    const parent = yield* session(server)
    yield* starts(server, parent, ["GOTP_01"], "GPP0")
    const ask = (mark: string, input: Record<string, unknown>) => Effect.map(cell(server, parent, printed(mark, `tools.pool_push(${quote(input as never)}).then((r) => typeof r === "string" ? r : JSON.stringify(r))`), mark), (said) => Option.getOrElse(said, () => "(no answer)"))
    const plan = yield* ask("GPPL", { action: "plan", units: 2 })
    const started = yield* ask("GPST", { action: "start", goal: "verify go push", hours: 1 })
    const status = yield* ask("GPSS", { action: "status" })
    const goOnly = yield* ask("GPRS", { action: "start", goal: "verify go resets", hours: 1, resets: 2, kinds: ["weekly"], accounts: ["opencode-go"] })
    const ended = yield* ask("GPEN", { action: "end" })
    const says = (t: string) => /opencode-go/.test(t) && /no resets/i.test(t) && /only its weekly/i.test(t)
    const logs = yield* server.logs
    yield* restore
    return outcomeOf([
      [says(plan), "pool_push plan names opencode-go: no resets, a push lifts only its weekly line"],
      [says(started) || says(status), "a started push (its answer or status) says the same for opencode-go"],
      [says(status), "pool_push status during the push says it for opencode-go"],
      noKey(logs, [plan, started, status, goOnly, ended]),
    ], [`note: plan: ${plain(plan).slice(0, 1500)}`, `note: start: ${plain(started).slice(0, 1500)}`, `note: status: ${plain(status).slice(0, 1500)}`, `note: resets asked on opencode-go only: ${plain(goOnly).slice(0, 800)}`, `note: end: ${plain(ended).slice(0, 300)}`])
  })),
}

export const GO_VERIFY: ReadonlyArray<Scenario> = [goPush, goMeters, goHoldReopen, goModel429, goMeterUnreadable, goPace, goOthersRestart]
