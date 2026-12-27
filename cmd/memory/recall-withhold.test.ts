// Law (A) of recall: search and read decide by one rule what a turn withholds. Sessions are generated with tool
// calls and shell turns of the withheld classes (a .env read, an auth-store read, an auth or pool tool) and of plain
// ones, every part holding words of its own. A stand-in for the fork's version-2 index finds a word anywhere in a
// turn, withheld output included, and snippets the turn's whole text, as the fork does. Then, for every scope (the
// caller's family with full, or a session read without it) and for plain and FTS5 queries: no word found only inside
// withheld output is in any search answer, and a search finds a part's word exactly when a read shows it.
import { describe } from "bun:test"
import { Array as Arr, Boolean as Bool, Effect, Match, Option, Predicate } from "effect"
import { expect, it } from "effect-bun-test"
import * as Recall from "@dotfiles/opencode-memory/recall"
import * as Pages from "@dotfiles/opencode-memory/recall-pages"
import * as Visible from "@dotfiles/opencode-memory/recall-visible"
import * as Matcher from "@dotfiles/opencode-memory/sqlite/match"

const random = (seed: number) => {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
  return { next, int: (n: number) => Math.floor(next() * n) }
}
type Random = ReturnType<typeof random>

// Letters no English ending strips (no vowel, no s, d, g, t): no two words share a stem.
const LETTERS = "bcfhjkmpqvwxz"
const HOST = "mac"

/** A part of a turn: its words, and whether a read withholds it. */
interface Part {
  readonly words: ReadonlyArray<string>
  readonly withheld: boolean
}

interface Generated {
  readonly sessionID: string
  readonly messages: ReadonlyArray<{ readonly full: Recall.ForkMessage; readonly summary: Recall.ForkMessage; readonly parts: ReadonlyArray<Part> }>
}

const fresh = (r: Random, used: Set<string>): string => {
  const word = Array.from({ length: 9 }, () => LETTERS.charAt(r.int(LETTERS.length))).join("")
  if (used.has(word)) return fresh(r, used)
  used.add(word)
  return word
}

const some = (r: Random, used: Set<string>) => Array.from({ length: 2 + r.int(4) }, () => fresh(r, used))

/** The withheld kinds of call (name and input), then the plain ones. */
const WITHHELD_CALLS: ReadonlyArray<{ readonly name: string; readonly input: string }> = [
  { name: "shell", input: '{"command":"cat .env"}' },
  { name: "shell", input: '{"command":"cat config/.env.local"}' },
  { name: "read", input: '{"filePath":"/home/x/.local/share/opencode/auth.json"}' },
  { name: "pool_status", input: "{}" },
  { name: "anthropic-auth_login", input: "{}" },
]

const call = (r: Random, used: Set<string>, withheld: boolean) => {
  const output = some(r, used)
  if (withheld) {
    const kind = WITHHELD_CALLS[r.int(WITHHELD_CALLS.length)] ?? { name: "pool_status", input: "{}" }
    const detail: Recall.ForkCall = { name: kind.name, status: "completed", input: kind.input, output: output.join(" ") }
    const parts: ReadonlyArray<Part> = [{ words: output, withheld: true }]
    return { detail, parts }
  }
  const input = some(r, used)
  const detail: Recall.ForkCall = { name: "kernel", status: "completed", input: input.join(" "), output: output.join(" ") }
  const parts: ReadonlyArray<Part> = [{ words: input, withheld: false }, { words: output, withheld: false }]
  return { detail, parts }
}

/** One generated turn: an assistant turn of text and calls, or a shell turn, as the fork reads it with and without full. */
const turn = (r: Random, used: Set<string>, messageID: string) => {
  if (r.next() < 0.3) {
    const withheld = r.next() < 0.5
    const output = some(r, used)
    const text = `$ ${Bool.match(withheld, { onTrue: () => "cat .env", onFalse: () => "ls -la" })}\n${output.join(" ")}`
    const message: Recall.ForkMessage = { messageID, type: "shell", time: "t", text }
    return { full: message, summary: message, parts: [{ words: output, withheld }] }
  }
  const said = some(r, used)
  const calls = Array.from({ length: 1 + r.int(3) }, () => call(r, used, r.next() < 0.5))
  return {
    full: { messageID, type: "assistant", time: "t", text: said.join(" "), calls: calls.map((each) => each.detail) },
    summary: { messageID, type: "assistant", time: "t", text: said.join(" "), calls: calls.map((each) => `${each.detail.name}(${each.detail.input ?? ""})`) },
    parts: [{ words: said, withheld: false }, ...calls.flatMap((each) => each.parts)],
  }
}

const sessions = (r: Random): ReadonlyArray<Generated> => {
  const used = new Set<string>()
  return Array.from({ length: 2 + r.int(2) }, (_, s) => ({
    sessionID: `ses_${s}`,
    messages: Array.from({ length: 2 + r.int(3) }, (_, m) => turn(r, used, `msg_${s}_${m}`)),
  }))
}

/** All of a fork turn's text, as the version-2 index holds it: text, every call's input and output, shell output. */
const indexed = (message: Recall.ForkMessage): string =>
  [
    Option.getOrElse(Option.fromUndefinedOr(message.text), () => ""),
    ...Option.getOrElse(Option.fromUndefinedOr(message.calls), () => []).flatMap((each) =>
      Match.value(each).pipe(
        Match.when(Predicate.isString, (summary) => [summary]),
        Match.orElse((detail) => [detail.name, ...[detail.input, detail.output].filter(Predicate.isString)]),
      ),
    ),
  ].join("\n")

/** The stand-in fork search: every turn whose indexed text holds a word of the query, the fork's snippet of it. */
const forkSearch = (all: ReadonlyArray<Generated>, words: ReadonlyArray<string>): Recall.ForkSearch => ({
  results: all.flatMap((session) => {
    const matches = session.messages
      .filter((message) => words.some((word) => indexed(message.full).includes(word)))
      .slice(0, 3)
      .map((message) => ({ messageID: message.full.messageID, type: message.full.type, time: "t", snippet: indexed(message.full).slice(0, 240) }))
    return Arr.filter([{ sessionID: session.sessionID, title: "t", directory: "/w", created: "c", updated: "u", matches }], () => matches.length > 0)
  }),
})

/** The stand-in of a fork that matches every word: its hits are the turns whose indexed text holds them all. */
const forkSearchEvery = (all: ReadonlyArray<Generated>, words: ReadonlyArray<string>): Recall.ForkSearch => {
  const holding = all.map((session) => ({ ...session, messages: session.messages.filter((message) => words.every((word) => indexed(message.full).includes(word))) }))
  return { ...forkSearch(holding, words), matching: "every" }
}

/** A search as the wrapper answers it, each session read with `full` or not as `fullOf` says. */
const search = (matcher: Pages.Matcher, all: ReadonlyArray<Generated>, query: string, words: ReadonlyArray<string>, fullOf: (sessionID: string) => boolean, fork = forkSearch) =>
  Effect.gen(function* () {
    const host: Pages.Host<never> = {
      search: (input) => Effect.sync(() => fork(all.filter((session) => Option.match(Option.fromUndefinedOr(input.sessionID), { onNone: () => true, onSome: (id) => session.sessionID === id })), words)),
      read: (sessionID, messageID) =>
        Effect.sync(() =>
          Option.map(
            Arr.findFirst(all.find((session) => session.sessionID === sessionID)?.messages ?? [], (message) => message.full.messageID === messageID),
            (message) => Visible.turn(Bool.match(fullOf(sessionID), { onTrue: () => message.full, onFalse: () => message.summary }), fullOf(sessionID)),
          ),
        ),
      keep: () => Effect.succeed(() => true),
    }
    return yield* Pages.search(host, matcher, { host: HOST, plan: Recall.Plan.All(), input: { query }, query, from: 0, size: 20 })
  })

/** What a read of one turn shows, with `full` or not. */
const readOf = (session: Generated, index: number, full: boolean): string =>
  Option.match(Arr.get(session.messages, index), {
    onNone: () => "",
    onSome: (message) =>
      Recall.readJson(
        Recall.readView(
          { session: { sessionID: session.sessionID, title: "t", directory: "/w", created: "c", updated: "u" }, messages: [Bool.match(full, { onTrue: () => message.full, onFalse: () => message.summary })] },
          { host: HOST, own: true, direction: "around", note: Option.none() },
        ),
      ),
  })

describe("law (A): search withholds what read withholds", () => {
  it.effect("no word found only in withheld output is in any search answer, for every scope, full on and off, plain and FTS5 queries", () =>
    Effect.gen(function* () {
      const matcher = yield* Matcher.make
      let probes = 0
      for (let seed = 1; seed <= 60; seed++) {
        const r = random(seed)
        const all = sessions(r)
        const family = new Set(all.filter(() => r.next() < 0.5).map((session) => session.sessionID))
        const parts = all.flatMap((session) => session.messages.flatMap((message) => message.parts))
        const hidden = parts.filter((part) => part.withheld).flatMap((part) => part.words)
        const shown = parts.filter((part) => !part.withheld).flatMap((part) => part.words)
        for (const fullOf of [() => true, () => false, (id: string) => family.has(id)]) {
          for (const secret of hidden.filter((_, at) => at % 3 === 0)) {
            const plain = shown[r.int(shown.length)] ?? "none"
            const queries: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
              [secret, [secret]],
              [`${plain} ${secret}`, [plain, secret]],
              [`${plain} AND ${secret}`, [plain, secret]],
              [`${plain} NOT ${secret}`, [plain]],
              [`"${secret}"`, [secret]],
              [`${secret.slice(0, 5)}*`, [secret.slice(0, 5)]],
            ]
            for (const [query, words] of queries) {
              const answer = Recall.searchJson(yield* search(matcher, all, query, words, fullOf))
              for (const word of hidden) expect(answer.includes(word), `seed ${seed}: "${query}" shows withheld ${word}: ${answer}`).toBe(false)
              probes++
            }
          }
        }
      }
      expect(probes).toBeGreaterThan(2000)
    }).pipe(Effect.scoped),
  )

  it.effect("on a fork that matches every word, a turn whose other word is withheld is no hit, and one that shows both is", () =>
    Effect.gen(function* () {
      const matcher = yield* Matcher.make
      let kept = 0
      let dropped = 0
      for (let seed = 1; seed <= 20; seed++) {
        const all = sessions(random(seed))
        for (const session of all)
          for (const [index, message] of session.messages.entries()) {
            const words = message.parts.flatMap((part) => part.words)
            for (const full of [true, false]) {
              const read = readOf(session, index, full)
              for (const [left, right] of words.flatMap((word, at) => [at, at + 1, at + 5].map((other) => [word, words[other % words.length] ?? word] as const))) {
                const answer = yield* search(matcher, all, `${left} ${right}`, [left, right], () => full, forkSearchEvery)
                const shows = read.includes(left) && read.includes(right)
                expect((answer.results ?? []).length > 0, `seed ${seed}: "${left} ${right}" in ${message.full.messageID}, full ${full}`).toBe(shows)
                kept += Number(shows)
                dropped += Number(!shows)
              }
            }
          }
      }
      expect(kept).toBeGreaterThan(500)
      expect(dropped).toBeGreaterThan(500)
    }).pipe(Effect.scoped),
  )

  it.effect("a search finds a part's word exactly when a read of its turn shows it, part by part, full on and off", () =>
    Effect.gen(function* () {
      const matcher = yield* Matcher.make
      let found = 0
      let missed = 0
      for (let seed = 1; seed <= 80; seed++) {
        const r = random(seed)
        const all = sessions(r)
        for (const full of [true, false]) {
          for (const session of all) {
            for (const [index, message] of session.messages.entries()) {
              const read = readOf(session, index, full)
              for (const word of message.parts.flatMap((part) => part.words)) {
                const answer = yield* search(matcher, all, word, [word], () => full)
                const hit = (answer.results ?? []).some((result) => result.matches.some((each) => each.messageID === message.full.messageID && each.snippet.includes(word)))
                expect(hit, `seed ${seed}: ${word} in ${message.full.messageID}, full ${full}`).toBe(read.includes(word))
                found += Number(hit)
                missed += Number(!hit)
              }
            }
          }
        }
      }
      // Both sides were reached: words a read shows and words it withholds or summarises.
      expect(found).toBeGreaterThan(500)
      expect(missed).toBeGreaterThan(500)
    }).pipe(Effect.scoped),
  )
})
