// The lent login (the owner's answer to q347, 2026-12-05): ONE Claude login of the pool's login store lent to the
// eval's scratch homes for a lease, and given back after. What is lent is the login's access token and its expiry,
// never its refresh token: the pool stays the only process that refreshes the login (a refresh spends the refresh
// token, so a copy that refreshed would sign the pool's login out), and a scratch server holding an empty refresh
// token cannot refresh at all (the auth plugin never sends an empty one). A lease ends before the pool's refresh
// window opens (`REFRESH_AHEAD_MS` plus the label's jitter, mods/pool/anthropic/store/store.ts), so a replicate never
// holds a token the pool may have rotated; past its end a replicate is refused with "lend again", never refreshed.
//
//   TEXT_EVAL_LOGIN=<label> bun scripts/text-eval/main.ts lend --store <pool store> --out <run's out> --minutes <n>
//   bun scripts/text-eval/main.ts return --out <run's out>
//
// Every copy lives under the run's out folder: `<out>/lease/credential.json` (the token, mode 600, folder 700),
// `<out>/lease/lease.json` (its digests, length, expiry and the lease's end: no token) and each replicate's scratch home
// (under the out folder), whose server the runner hands the token to through its own API (`POST /api/credential`, as
// the Anthropic auth plugin's `claude-max` sign-in, refresh token empty), so it sits in that home's `opencode.db`. Not as
// the fork's legacy `auth.json`: its import names the sign-in method `oauth`, which the auth plugin does not claim, and
// the fork then sends the token itself, without Claude Code's identity. `return` scans every file under the folder for
// the token by its digest, removes each that holds it, and scans again: it answers counts only. Nothing here prints a
// token, a label or a digest.
import { Array as Arr, Data, Effect, FileSystem, Option, Path, Schema } from "effect"
import { sha256Hex } from "../../mods/anthropic-auth/sha256.ts"
import { decodeStoredOAuth, REFRESH_AHEAD_MS, REFRESH_JITTER_MS } from "../../mods/pool/anthropic/store/store.ts"

/** The variable that names the login to lend: read, never echoed. */
export const LOGIN_ENV = "TEXT_EVAL_LOGIN"
/** The provider the lent login serves. */
export const LENT_PROVIDER = "anthropic"
/** How long before a token expires the pool may refresh it: a lease ends before then. */
export const REFRESH_WINDOW_MS = REFRESH_AHEAD_MS + REFRESH_JITTER_MS
/** What a refusal past the lease says. */
export const LEND_AGAIN = "the lent login's lease ended: lend again"

const MINUTE_MS = 60_000
/** A slot label, as the store names one. */
const SLOT = /^[a-z0-9_-]{1,32}$/
/** The bytes a token is made of: `return` reads every run of them as a place the token may sit. */
const TOKEN = /^[A-Za-z0-9._~+/=-]+$/

/** A lend or a return refused or failed, in words that hold no token. */
export class LendFailed extends Data.TaggedError("LendFailed")<{ readonly message: string }> {}

/** What the lease keeps beside the token: the login's and the token's digests (the token's a SHA-256 and a 31-bit rolling hash, for the scan), the token's length, its expiry and the lease's end (epoch ms). */
export const Lease = Schema.Struct({ login: Schema.String, token: Schema.String, length: Schema.Int, roll: Schema.Int, expires: Schema.Int, until: Schema.Int })
export type Lease = typeof Lease.Type
const Lent = Schema.Struct({ access: Schema.String, expires: Schema.Int })
const LeaseJson = Schema.fromJsonString(Lease)
const LentJson = Schema.fromJsonString(Lent)

export const leaseDir = (out: string) => `${out}/lease`
const leaseFile = (out: string) => `${leaseDir(out)}/lease.json`
const credentialFile = (out: string) => `${leaseDir(out)}/credential.json`

const refuse = (message: string) => new LendFailed({ message })
const minutes = (ms: number) => Math.ceil(ms / MINUTE_MS)

/** Whether `file` sits under `root` (both absolute, resolved). */
export const isUnder = (root: string, file: string): boolean => {
  const rest = file.slice(root.length)
  return file.startsWith(root) && rest.startsWith("/") && !rest.split("/").includes("..")
}

/** A folder the lease writes: made when missing, mode 700 either way. */
const privateDir = Effect.fn("textEval.lend.privateDir")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
  yield* fs.chmod(dir, 0o700)
})

/** A file only its owner reads (600), in folders only its owner opens (700) from `root` down. */
const privateFile = Effect.fn("textEval.lend.privateFile")(function* (root: string, file: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = Arr.scan(path.relative(root, path.dirname(file)).split("/").filter((part) => part !== ""), root, (at, part) => `${at}/${part}`)
  yield* Effect.forEach(dirs, privateDir, { discard: true })
  yield* Effect.when(fs.chmod(file, 0o600), fs.exists(file))
  yield* fs.writeFileString(file, text, { mode: 0o600 })
  yield* fs.chmod(file, 0o600)
})

/** The lease the run's out folder holds, if any. */
export const readLease = Effect.fn("textEval.lend.readLease")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(leaseFile(out)).pipe(Effect.option)
  return yield* Option.match(text, {
    onNone: () => Effect.succeedNone,
    onSome: (json) => Effect.map(Schema.decodeUnknownEffect(LeaseJson)(json).pipe(Effect.mapError(() => refuse(`${leaseFile(out)} is not a lease`))), Option.some),
  })
})

/** What a lend did: the token's expiry and the lease's end (epoch ms). */
export interface Lent {
  readonly expires: number
  readonly until: number
}

/**
 * Lends the login `label` names in the store at `store` to the run's out folder for `leaseMinutes` from `now`. Refuses another login than the one lent there already, a label that
 * names no OAuth sign-in, and a lease that would end inside the token's refresh window.
 */
export const lend = Effect.fn("textEval.lend")(function* (store: string, label: string, outFolder: string, leaseMinutes: number, now: number) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* Effect.filterOrFail(Effect.succeed(label), (name) => SLOT.test(name), () => refuse(`${LOGIN_ENV} does not hold one slot label`))
  yield* Effect.filterOrFail(Effect.succeed(leaseMinutes), (count) => Number.isInteger(count) && count > 0, () => refuse("the lease must be a whole number of minutes above 0"))
  const text = yield* fs.readFileString(`${path.resolve(store)}/.slots/${LENT_PROVIDER}/${label}`).pipe(Effect.mapError(() => refuse(`the store holds no login under the label ${LOGIN_ENV} names`)))
  const login = yield* Effect.fromOption(Option.fromUndefinedOr(decodeStoredOAuth(text))).pipe(Effect.mapError(() => refuse(`the login ${LOGIN_ENV} names is not an OAuth sign-in`)))
  yield* Effect.filterOrFail(Effect.succeed(login.access), (access) => TOKEN.test(access), () => refuse("the login's token holds bytes return cannot scan for: nothing lent"))
  const until = now + leaseMinutes * MINUTE_MS
  const usable = login.expires - REFRESH_WINDOW_MS
  yield* Effect.filterOrFail(
    Effect.succeed(until),
    (end) => end <= usable,
    () => refuse(`the token expires before the lease ends: its refresh window opens in ${Math.max(0, Math.floor((usable - now) / MINUTE_MS))} minutes, ${minutes(until - usable)} minutes before the lease's end; lend for less, or after the pool refreshes the login`),
  )
  yield* fs.makeDirectory(outFolder, { recursive: true })
  const out = yield* fs.realPath(outFolder)
  const lease: Lease = { login: sha256Hex(`login:${label}`), token: sha256Hex(login.access), length: login.access.length, roll: rollOf(new TextEncoder().encode(login.access)), expires: login.expires, until }
  const held = yield* readLease(out)
  yield* Effect.filterOrFail(Effect.succeed(held), (was) => Option.match(was, { onNone: () => true, onSome: (one) => one.login === lease.login }), () => refuse("another login is lent to this out folder: return it first (one login only)"))
  const lent = { access: login.access, expires: login.expires }
  yield* privateDir(leaseDir(out))
  yield* privateFile(out, credentialFile(out), `${Schema.encodeSync(LentJson)(lent)}\n`)
  yield* privateFile(out, leaseFile(out), `${Schema.encodeSync(LeaseJson)(lease)}\n`)
  return { expires: login.expires, until }
})

/** The lent token, for a replicate's server, and its lease. */
export interface Placed {
  readonly lease: Lease
  readonly access: string
  readonly expires: number
}

/**
 * The lent token for a replicate that may run `wallMs` from `now`; none when nothing is lent. A lease that ends before
 * the replicate could is refused: lend again.
 */
export const place = Effect.fn("textEval.lend.place")(function* (outFolder: string, now: number, wallMs: number) {
  const fs = yield* FileSystem.FileSystem
  // The run holds the out folder unlisted (run.ts `unlisted`), where a real path cannot be read: it passes the real one.
  const out = (yield* Path.Path).resolve(outFolder)
  const held = yield* readLease(out)
  return yield* Option.match(held, {
    onNone: () => Effect.succeedNone,
    onSome: (lease) =>
      Effect.gen(function* () {
        yield* Effect.filterOrFail(Effect.succeed(lease.until), (end) => now + wallMs <= end, (end) => refuse(`${LEND_AGAIN} (it ends in ${Math.max(0, Math.floor((end - now) / MINUTE_MS))} minutes, a replicate may take ${minutes(wallMs)})`))
        const lent = yield* fs.readFileString(credentialFile(out)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(LentJson)), Effect.mapError(() => refuse(`the lease has no credential: ${LEND_AGAIN}`)))
        return Option.some<Placed>({ lease, access: lent.access, expires: lent.expires })
      }),
  })
})

/** A token byte, by its value. */
const TOKEN_BYTES = Arr.makeBy(256, (byte) => TOKEN.test(String.fromCharCode(byte)))
const ROLL_BASE = 257
const ROLL_MOD = 2_147_483_647

/** A window's rolling hash (Rabin-Karp): the scan's cheap first look, a full digest confirming each hit. */
export const rollOf = (bytes: Uint8Array): number => bytes.reduce((hash, byte) => (hash * ROLL_BASE + byte) % ROLL_MOD, 0)

/** Whether `bytes` hold the token the lease names: every window of its length in a run of token bytes, compared by digest. */
export const holds = (bytes: Uint8Array, lease: Pick<Lease, "token" | "length" | "roll">): boolean => {
  const size = lease.length
  const top = Array.from({ length: Math.max(0, size - 1) }).reduce((power: number) => (power * ROLL_BASE) % ROLL_MOD, 1)
  let run = 0
  let hash = 0
  for (const [at, byte] of bytes.entries()) {
    if (TOKEN_BYTES[byte] !== true) {
      run = 0
      hash = 0
      continue
    }
    run += 1
    if (run > size) hash = (hash - (((bytes[at - size] ?? 0) * top) % ROLL_MOD) + ROLL_MOD) % ROLL_MOD
    hash = (hash * ROLL_BASE + byte) % ROLL_MOD
    if (run >= size && hash === lease.roll && sha256Hex(bytes.subarray(at + 1 - size, at + 1)) === lease.token) return true
  }
  return false
}

/** Every file under `out` that holds the lease's token, absolute. */
export const holding = Effect.fn("textEval.lend.holding")(function* (out: string, lease: Pick<Lease, "token" | "length" | "roll">) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(out, { recursive: true })
  const files = yield* Effect.filter(names, (name) => Effect.map(fs.stat(`${out}/${name}`).pipe(Effect.option), (info) => Option.exists(info, (stat) => stat.type === "File")), { concurrency: 8 })
  return yield* Effect.filter(files.map((name) => `${out}/${name}`), (file) => Effect.map(fs.readFile(file).pipe(Effect.option), (bytes) => Option.exists(bytes, (data) => holds(data, lease))), { concurrency: 4 })
})

/** What a return did: the files it removed, and how many still hold the token after (0, or the return failed). */
export interface Returned {
  readonly lent: boolean
  readonly removed: number
  readonly left: number
}

/** Removes every lent credential under the run's out folder (the lease's, each scratch home's database, any file holding the token), then proves it by a scan. */
export const giveBack = Effect.fn("textEval.lend.giveBack")(function* (outFolder: string) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(outFolder)
  const out = yield* Effect.map(Effect.when(fs.realPath(outFolder), Effect.succeed(exists)), (found) => Option.getOrElse(found, () => outFolder))
  const held = yield* Effect.map(Effect.when(readLease(out), Effect.succeed(exists)), Option.flatten)
  return yield* Option.match(held, {
    onNone: () => Effect.succeed<Returned>({ lent: false, removed: 0, left: 0 }),
    onSome: (lease) =>
      Effect.gen(function* () {
        const found = yield* holding(out, lease)
        yield* Effect.forEach(found, (file) => fs.remove(file, { force: true }), { discard: true })
        yield* fs.remove(leaseDir(out), { recursive: true, force: true })
        const left = yield* holding(out, lease)
        return yield* Effect.filterOrFail(Effect.succeed<Returned>({ lent: true, removed: found.length, left: left.length }), (done) => done.left === 0, (done) => refuse(`${done.left} files under the out folder still hold the lent token`))
      }),
  })
})
