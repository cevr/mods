// The blinding, as pure functions: a judge gets each replicate's patch and acceptance output under an id from a
// seeded shuffle, with everything that could name the condition taken out (index lines, hashes, branch and scratch
// names, commit headers, the hunks of the text under test, test times). The key that maps ids back is a separate
// value the caller writes where the judge never reads.
import { Array as Arr, Order } from "effect"
import type { Key, KeyEntry } from "./spec.ts"

/** One replicate as the blinding takes it. */
export interface Replicate {
  readonly task: string
  readonly condition: string
  readonly replicate: number
  /** Its folder under the run's output: the key's way back to it. */
  readonly run: string
  readonly patch: string
  readonly tests: string
  /** Words to take out of everything the judge sees: the scratch places, the refs, the condition's names. */
  readonly names: ReadonlyArray<string>
  /** The files whose hunks come out: the text under test. */
  readonly text: ReadonlyArray<string>
}

/** What the judge gets for one replicate. */
export interface Packet {
  readonly id: string
  readonly patch: string
  readonly tests: string
}

/** A 32-bit hash of a text (FNV-1a), the shuffle's seed. */
const hash = (text: string): number =>
  Arr.reduce(Array.from(text), 0x811c9dc5, (state, char) => Math.imul(state ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0)

/** A seeded generator (mulberry32): the same seed gives the same numbers on every host. */
const generator = (seed: string) => {
  const state = { value: hash(seed) }
  return (): number => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const mixed = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const more = (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)) ^ mixed
    return ((more ^ (more >>> 14)) >>> 0) / 4294967296
  }
}

/** Letters no hash or number holds, so an id never reads as one and no scrub takes it. */
const ID_LETTERS = "ghjkmnpqrstvwxyz"

/** `count` distinct ids and a shuffled order of `count` items, both from `seed` alone. */
export const shuffled = (seed: string, count: number) => {
  const next = generator(seed)
  const draws = Array.from({ length: count }, (_, index) => ({ index, draw: next() }))
  const order = Arr.sort(draws, Order.mapInput(Order.Number, (each: { readonly draw: number }) => each.draw)).map((each) => each.index)
  const word = () => Array.from({ length: 6 }, () => ID_LETTERS.charAt(Math.floor(next() * ID_LETTERS.length))).join("")
  const ids: Array<string> = []
  while (ids.length < count) {
    const id = word()
    if (!ids.includes(id)) ids.push(id)
  }
  return { order, ids }
}

/** A file section's path in a git patch. */
const sectionPath = (section: string): string => /^diff --git a\/(\S+) b\//.exec(section)?.[1] ?? ""

/** A patch less the sections of `text` files, with no index or commit-header lines. */
export const dropText = (patch: string, text: ReadonlyArray<string>): string =>
  patch
    .split(/(?=^diff --git )/m)
    .filter((section) => section.startsWith("diff --git ") && !text.includes(sectionPath(section)))
    .map((section) =>
      section
        .split("\n")
        .filter((line) => !/^(index [0-9a-f]+\.\.[0-9a-f]+|similarity index |dissimilarity index |From [0-9a-f]{7,} |From: |Date: |Subject: )/.test(line))
        .join("\n"),
    )
    .join("")

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A hex word that holds a digit and a letter, 7 to 64 long: a commit, a tree, a blob or a digest. */
const HASH = /\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g
/** OpenCode's session, message, part and shell ids. */
const IDS = /\b(?:ses|msg|prt|sh|tool|call)_[A-Za-z0-9]{8,}\b/g
/** Times a test runner prints: durations, clock times, dates. */
const TIMES = /\b\d{4}-\d\d-\d\dT[\d:.]+Z?|\b\d\d:\d\d:\d\d(?:\.\d+)?\b|\b\d+(?:\.\d+)?\s?(?:ms|µs|us|ns|s|sec|secs|seconds|m|min)\b/g

/** A text with the names, refs, hashes and ids taken out. */
export const scrub = (text: string, names: ReadonlyArray<string>): string =>
  Arr.reduce(
    Arr.sort(
      names.filter((name) => name.length >= 2),
      Order.mapInput(Order.Number, (name: string) => -name.length),
    ),
    text,
    (current, name) => current.replace(new RegExp(escape(name), "g"), "<name>"),
  )
    .replace(/\brefs\/(?:heads|remotes|tags)\/\S+/g, "<ref>")
    .replace(HASH, "<hash>")
    .replace(IDS, "<id>")

/** A test output with its times taken out, then scrubbed. */
export const untime = (text: string, names: ReadonlyArray<string>): string => scrub(text, names).replace(TIMES, "<t>")

/** The judge's packets and the key, from the replicates and the seed alone. */
export const blind = (replicates: ReadonlyArray<Replicate>, seed: string) => {
  const canonical = Arr.sort(
    replicates,
    Order.combineAll([Order.mapInput(Order.String, (each: Replicate) => each.task), Order.mapInput(Order.String, (each: Replicate) => each.condition), Order.mapInput(Order.Number, (each: Replicate) => each.replicate)]),
  )
  const { order, ids } = shuffled(seed, canonical.length)
  const picked = Arr.getSomes(order.map((at) => Arr.get(canonical, at)))
  const entries: ReadonlyArray<KeyEntry> = picked.map((each, index) => ({ id: ids[index] ?? "", task: each.task, condition: each.condition, replicate: each.replicate, run: each.run }))
  const packets = picked.map((each, index) => ({ id: ids[index] ?? "", patch: scrub(dropText(each.patch, each.text), each.names), tests: untime(each.tests, each.names) }))
  const key: Key = { seed, entries: Arr.sort(entries, Order.mapInput(Order.String, (entry: KeyEntry) => entry.id)) }
  return { packets: Arr.sort(packets, Order.mapInput(Order.String, (packet: Packet) => packet.id)), key }
}
