// Per-seed schedule and observable-trace digest law.
//
// When active (via withSeedDigest or SIM_DIGEST=1), records every SimScheduler
// dispatch decision and timer fire in order, plus each world's observable
// trace (world.trace()), hashing both with SHA-256 so performance changes can
// prove they preserve every seed's exact interleaving and observable output.
import { Effect, Option } from "effect"
import { globalSlot } from "../tests/global-slot.ts"

/** Prefix of the per-seed digest line printed under SIM_DIGEST=1. */
export const DIGEST_LINE = "sim-digest"

/** Prefix of the per-seed TUI frame/text digest line printed under SIM_DIGEST=1. */
export const TUI_DIGEST_LINE = "sim-tui-digest"

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
const at = (values: ReadonlyArray<number> | Uint32Array | Uint8Array, index: number): number => {
  const value = values[index]
  if (value === void 0) return 0
  return value
}

/** Pure synchronous SHA-256 over UTF-8 text, 64 lowercase hex digits. */
export const sha256Hex = (text: string): string => {
  const bytes = new TextEncoder().encode(text)
  const length = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(length)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const bits = bytes.length * 8
  for (let index = 0; index < 8; index++) padded[length - 1 - index] = Math.floor(bits / 2 ** (8 * index)) & 0xff
  const hash = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  for (let block = 0; block < length; block += 64) {
    for (let t = 0; t < 16; t++)
      w[t] = (at(padded, block + 4 * t) << 24) | (at(padded, block + 4 * t + 1) << 16) | (at(padded, block + 4 * t + 2) << 8) | at(padded, block + 4 * t + 3)
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(at(w, t - 15), 7) ^ rotr(at(w, t - 15), 18) ^ (at(w, t - 15) >>> 3)
      const s1 = rotr(at(w, t - 2), 17) ^ rotr(at(w, t - 2), 19) ^ (at(w, t - 2) >>> 10)
      w[t] = (at(w, t - 16) + s0 + at(w, t - 7) + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = [at(hash, 0), at(hash, 1), at(hash, 2), at(hash, 3), at(hash, 4), at(hash, 5), at(hash, 6), at(hash, 7)]
    for (let t = 0; t < 64; t++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + at(K, t) + at(w, t)) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    const next = [a, b, c, d, e, f, g, h]
    for (let index = 0; index < 8; index++) hash[index] = (at(hash, index) + at(next, index)) >>> 0
  }
  return [...hash].map((word) => word.toString(16).padStart(8, "0")).join("")
}

export interface SeedDigest {
  readonly schedule: string
  readonly trace: string
}

export interface DigestCollector {
  readonly decisions: Array<string>
  readonly traces: Array<() => string>
  readonly finalize: () => SeedDigest
}

export const makeDigestCollector = (): DigestCollector => {
  const decisions: Array<string> = []
  const traces: Array<() => string> = []
  return {
    decisions,
    traces,
    finalize: () => ({
      schedule: sha256Hex(decisions.join("\n")),
      trace: sha256Hex(traces.map((read) => read()).join("\u0000")),
    }),
  }
}

const digestSlot = globalSlot<Array<DigestCollector>>(Symbol.for("dotfiles-opencode/sim/seed-digest"))

const stackOf = (): Array<DigestCollector> =>
  Option.getOrElse(digestSlot.get(), () => {
    const created: Array<DigestCollector> = []
    digestSlot.set(created)
    return created
  })

const current = (): Option.Option<DigestCollector> =>
  Option.flatMap(digestSlot.get(), (stack) => Option.fromUndefinedOr(stack.at(-1)))

/** Whether a schedule/trace digest collector is currently active. */
export const isDigestActive = (): boolean => Option.isSome(current())

/** Appends a scheduler decision line when a digest collector is active; no-op otherwise. */
export const recordScheduleDecision = (entry: string): void => {
  const active = current()
  if (Option.isSome(active)) active.value.decisions.push(entry)
}

/** Registers a world's trace reader with the active digest collector; no-op otherwise. */
export const registerWorldTrace = (read: () => string): void => {
  const active = current()
  if (Option.isSome(active)) active.value.traces.push(read)
}

/** Runs `effect` under `collector`, capturing every scheduler decision and world trace. */
export const withDigestCollector = <A, E, R>(collector: DigestCollector, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const stack = stackOf()
      stack.push(collector)
      return stack
    }),
    () => effect,
    (stack) =>
      Effect.sync(() => {
        stack.pop()
      }),
  )

/** Runs `effect` and returns its value together with the finalized schedule and trace digests. */
export const captureSeedDigest = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<{ readonly value: A; readonly digest: SeedDigest }, E, R> =>
  Effect.suspend(() => {
    const collector = makeDigestCollector()
    return withDigestCollector(collector, effect).pipe(Effect.map((value) => ({ value, digest: collector.finalize() })))
  })
