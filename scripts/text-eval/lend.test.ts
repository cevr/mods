// The lent login's laws (lend.ts), on a fake login store in a scratch folder and a fixed clock: one login only; the
// refresh token is never written; a lease that would outlive the token's usable time is refused; a return leaves no
// file holding the token, after a run that crashed midway too; no message carries a token or a label; and a run with
// a real provider refuses to start without a lend, with the pool plugin, or with homes outside the out folder.
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Random, Result, Schema } from "effect"
import { it } from "effect-bun-test"
import { poolPlugin } from "../../testbeds/anthropic-auth.ts"
import { giveBack, holding, holds, lend, LEND_AGAIN, leaseDir, place, readLease, REFRESH_WINDOW_MS, rollOf } from "./lend.ts"
import type { Input } from "./spec.ts"
import { leaseRefusal } from "./steps.ts"

const NOW = Date.UTC(2026, 11, 5, 20)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const encoder = new TextEncoder()
/** A slot file as the store writes a sign-in (mods/pool/anthropic/store/store.ts). */
const encodeSlot = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("oauth"), access: Schema.String, refresh: Schema.String, expires: Schema.Number, metadata: Schema.Record(Schema.String, Schema.String), signedInAt: Schema.Number })))
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const hex = (count: number) => Effect.map(Effect.forEach(Array.from({ length: count }), () => Random.nextIntBetween(0, 16)), (digits) => digits.map((digit) => digit.toString(16)).join(""))
/** A fake token in the real one's alphabet, drawn at run time. */
const token = (kind: string) => Effect.map(hex(80), (body) => `sk-ant-${kind}01-${body}`)

interface Login {
  readonly label: string
  readonly access: string
  readonly refresh: string
}

/** A scratch folder with a fake store (its labels signed in, each token expiring `expiresIn` from NOW) and an out folder. */
const world = (labels: ReadonlyArray<string>, expiresIn: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "text-eval-lend-" }))
    const store = `${root}/store`
    yield* fs.makeDirectory(`${store}/.slots/anthropic`, { recursive: true })
    const logins = yield* Effect.forEach(labels, (label) =>
      Effect.gen(function* () {
        const login: Login = { label, access: yield* token("oat"), refresh: yield* token("ort") }
        yield* fs.writeFileString(
          `${store}/.slots/anthropic/${label}`,
          encodeSlot({ type: "oauth", access: login.access, refresh: login.refresh, expires: NOW + expiresIn, metadata: { owner: "store" }, signedInAt: NOW - HOUR }),
        )
        return login
      }),
    )
    const out = `${root}/out`
    yield* fs.makeDirectory(out)
    return { root, store, out, logins }
  })

/** A lend's or a return's failure message, or "" when it worked. */
const refusal = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) => Effect.map(Effect.result(effect), Result.match({ onSuccess: () => "", onFailure: (error) => error.message }))

/** Every file under `dir` holding `text`, by its digest. */
const filesHolding = (dir: string, text: string) => holding(dir, { token: sha(text), length: text.length, roll: rollOf(encoder.encode(text)) })
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

describe("lend", () => {
  it.effect("lends one login only: the same login again is a new lease, another is refused until the first is returned", () =>
    Effect.gen(function* () {
      const { store, out, logins } = yield* world(["alpha", "beta"], 8 * HOUR)
      const [alpha, beta] = logins
      expect(yield* refusal(lend(store, alpha?.label ?? "", out, 60, NOW))).toBe("")
      expect(yield* refusal(lend(store, alpha?.label ?? "", out, 90, NOW))).toBe("")
      expect(yield* refusal(lend(store, beta?.label ?? "", out, 60, NOW))).toContain("another login is lent to this out folder")
      yield* giveBack(out)
      expect(yield* refusal(lend(store, beta?.label ?? "", out, 60, NOW))).toBe("")
      expect(yield* refusal(lend(store, "alpha,beta", out, 60, NOW))).toContain("does not hold one slot label")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("keeps the access token and its expiry, never the refresh token, mode 600 in a folder of mode 700", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { root, store, out, logins } = yield* world(["alpha"], 8 * HOUR)
      const alpha = logins[0] ?? { label: "", access: "", refresh: "" }
      expect(yield* lend(store, alpha.label, out, 60, NOW)).toEqual({ expires: NOW + 8 * HOUR, until: NOW + HOUR })
      const placed = yield* place(out, NOW, 10 * MINUTE)
      expect(Option.map(placed, (lent) => [lent.access, lent.expires])).toEqual(Option.some([alpha.access, NOW + 8 * HOUR]))
      expect(decodeJson(yield* fs.readFileString(`${leaseDir(out)}/credential.json`))).toEqual({ access: alpha.access, expires: NOW + 8 * HOUR })
      expect(yield* filesHolding(out, alpha.refresh)).toEqual([])
      expect((yield* filesHolding(root, alpha.refresh)).map((file) => file.slice(root.length))).toEqual(["/store/.slots/anthropic/alpha"])
      const mode = (file: string) => Effect.map(fs.stat(file), (info) => info.mode & 0o777)
      expect(yield* mode(leaseDir(out))).toBe(0o700)
      expect(yield* mode(`${leaseDir(out)}/credential.json`)).toBe(0o600)
      expect(yield* mode(`${leaseDir(out)}/lease.json`)).toBe(0o600)
      expect(yield* fs.readFileString(`${leaseDir(out)}/lease.json`)).not.toContain(alpha.access)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("refuses a lease that would end inside the token's refresh window, by how many minutes, with no token in the words", () =>
    Effect.gen(function* () {
      const { store, out, logins } = yield* world(["alpha"], HOUR)
      const alpha = logins[0] ?? { label: "", access: "", refresh: "" }
      const usable = (HOUR - REFRESH_WINDOW_MS) / MINUTE
      const refused = yield* refusal(lend(store, alpha.label, out, usable + 5, NOW))
      expect(refused).toContain(`the token expires before the lease ends: its refresh window opens in ${usable} minutes, 5 minutes before the lease's end`)
      expect(refused).not.toContain(alpha.access)
      expect(refused).not.toContain(alpha.label)
      expect(Option.isNone(yield* readLease(out))).toBe(true)
      expect(yield* refusal(lend(store, alpha.label, out, usable, NOW))).toBe("")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("refuses a replicate the lease cannot cover: lend again; with nothing lent, a replicate gets nothing", () =>
    Effect.gen(function* () {
      const { store, out, logins } = yield* world(["alpha"], 8 * HOUR)
      const alpha = logins[0] ?? { label: "", access: "", refresh: "" }
      expect(Option.isNone(yield* place(out, NOW, 10 * MINUTE))).toBe(true)
      yield* lend(store, alpha.label, out, 60, NOW)
      const refused = yield* refusal(place(out, NOW + 55 * MINUTE, 10 * MINUTE))
      expect(refused).toContain(LEND_AGAIN)
      expect(refused).not.toContain(alpha.access)
      expect(Option.isSome(yield* place(out, NOW + 50 * MINUTE, 10 * MINUTE))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})

describe("return", () => {
  it.effect("removes every lent credential and proves it: no file under the out folder holds the token after", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { store, out, logins } = yield* world(["alpha"], 8 * HOUR)
      const alpha = logins[0] ?? { label: "", access: "", refresh: "" }
      yield* lend(store, alpha.label, out, 60, NOW)
      yield* fs.makeDirectory(`${out}/scratch/h1/home`, { recursive: true })
      yield* fs.writeFileString(`${out}/scratch/h1/home/opencode.db`, `SQLite format 3 {"access":"${alpha.access}"}`)
      yield* fs.writeFileString(`${out}/kept.txt`, "a file of the run's own")
      expect(yield* filesHolding(out, alpha.access)).toHaveLength(2)
      expect(yield* giveBack(out)).toEqual({ lent: true, removed: 2, left: 0 })
      expect(yield* filesHolding(out, alpha.access)).toEqual([])
      expect(yield* fs.exists(leaseDir(out))).toBe(false)
      expect(yield* fs.readFileString(`${out}/kept.txt`)).toBe("a file of the run's own")
      expect(yield* giveBack(out)).toEqual({ lent: false, removed: 0, left: 0 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("after a run that crashed midway, the token sits only under the out folder, and a return removes every copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { root, store, out, logins } = yield* world(["alpha"], 8 * HOUR)
      const alpha = logins[0] ?? { label: "", access: "", refresh: "" }
      yield* lend(store, alpha.label, out, 60, NOW)
      const homes = [`${out}/scratch/a1/home`, `${out}/scratch/b2/home`]
      // Each replicate's server got the token (place) and kept it in its database: inside a page of other bytes, in its
      // log; then the run died before its return.
      const placed = yield* Effect.forEach(homes, () => place(out, NOW + MINUTE, 10 * MINUTE))
      const access = Option.getOrElse(Option.map(Option.flatten(Option.fromUndefinedOr(placed[0])), (lent) => lent.access), () => "")
      yield* Effect.forEach(homes, (home) => fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true }), { discard: true })
      const page = new Uint8Array([0, 1, 2, ...encoder.encode(`{"type":"oauth","access":"${access}"}`), 255, 7])
      yield* fs.writeFile(`${homes[0]}/.local/share/opencode/opencode.db-wal`, page)
      yield* fs.writeFile(`${homes[1]}/.local/share/opencode/opencode.db`, page)
      yield* fs.writeFileString(`${homes[1]}/.local/share/opencode/log.txt`, `Bearer ${access}`)
      const holders = yield* filesHolding(root, alpha.access)
      expect(holders.filter((file) => !file.startsWith(`${out}/`)).map((file) => file.slice(root.length))).toEqual(["/store/.slots/anthropic/alpha"])
      expect(holders.filter((file) => file.startsWith(`${out}/`))).toHaveLength(4)
      expect(yield* giveBack(out)).toEqual({ lent: true, removed: 4, left: 0 })
      expect((yield* filesHolding(root, alpha.access)).map((file) => file.slice(root.length))).toEqual(["/store/.slots/anthropic/alpha"])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  test("the scan finds the token anywhere in a run of token bytes and nowhere else", () => {
    const secret = "sk-ant-oat01-" + "Ab9_".repeat(20)
    const lease = { token: sha(secret), length: secret.length, roll: rollOf(encoder.encode(secret)) }
    expect(holds(encoder.encode(secret), lease)).toBe(true)
    expect(holds(encoder.encode(`xx-${secret}-yy`), lease)).toBe(true)
    expect(holds(encoder.encode(`"${secret.slice(0, -1)}"`), lease)).toBe(false)
    expect(holds(encoder.encode(`${secret.slice(0, 40)} ${secret.slice(40)}`), lease)).toBe(false)
    expect(holds(new Uint8Array(0), lease)).toBe(false)
  })
})

describe("a run with a lent login", () => {
  const input = (upstream: string, plugins: Input["plugins"]): Input => ({
    repository: "/r",
    fork: "/f",
    model: "anthropic/claude-opus-4-5",
    relay: { provider: "anthropic", upstream },
    plugins,
    replicates: 1,
    out: "/o",
    tasks: [],
  })

  test("refuses a real provider with no lend, the pool plugin, and scratch homes outside the out folder", () => {
    const real = input("https://api.anthropic.com/v1", [])
    expect(Option.getOrUndefined(leaseRefusal(real, false, "/o", "/o/scratch"))).toContain("needs a lent login")
    expect(Option.isNone(leaseRefusal(real, true, "/o", "/o/scratch"))).toBe(true)
    expect(Option.isNone(leaseRefusal(input("http://127.0.0.1:9/v1", []), false, "/o", "/o/scratch"))).toBe(true)
    expect(Option.getOrUndefined(leaseRefusal(input("https://api.anthropic.com/v1", [poolPlugin]), true, "/o", "/o/scratch"))).toContain("without the pool plugin")
    expect(Option.getOrUndefined(leaseRefusal(real, true, "/o", "/tmp/scratch"))).toContain("must sit under the out folder")
    expect(Option.getOrUndefined(leaseRefusal({ ...real, relay: { provider: "openai", upstream: real.relay.upstream } }, true, "/o", "/o/scratch"))).toContain("serves anthropic")
  })
})
